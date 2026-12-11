import type { BackupRecord } from '@/types';

type KeyRangeLike = { lower?: unknown; lowerOpen?: boolean; upper?: unknown; upperOpen?: boolean };

type FakeStoreState = {
	autoIncrement: boolean;
	indexes: Map<string, string>;
	nextPk: number;
	rows: Map<number, BackupRecord>;
};

type FakeDbState = { stores: Map<string, FakeStoreState>; version: number };

function matchesRange(value: unknown, query?: unknown): boolean {
	if (query === undefined) return true;
	if (typeof query !== 'object' || query === null) return value === query;
	const { lower, lowerOpen, upper, upperOpen } = query as KeyRangeLike;
	if (lower !== undefined) {
		if (lowerOpen && !((value as number | string) > (lower as number | string))) return false;
		if (!lowerOpen && !((value as number | string) >= (lower as number | string))) return false;
	}
	if (upper !== undefined) {
		if (upperOpen && !((value as number | string) < (upper as number | string))) return false;
		if (!upperOpen && !((value as number | string) <= (upper as number | string))) return false;
	}
	return true;
}

export function ensureKeyRangePolyfill(): void {
	if (globalThis.IDBKeyRange !== undefined) return;
	(globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = {
		lowerBound: (lower: unknown, lowerOpen = false): KeyRangeLike => ({ lower, lowerOpen }),
		only: (value: unknown): KeyRangeLike => ({
			lower: value,
			lowerOpen: false,
			upper: value,
			upperOpen: false,
		}),
	};
}

function cloneRecord(record: BackupRecord): BackupRecord {
	return { data: record.data, path: record.path, ts: record.ts };
}

function makeRequest<T>(executor: () => T): IDBRequest<T> {
	const req: EventTarget & { error: unknown; result: T | undefined } = Object.assign(
		new EventTarget(),
		{ error: undefined, result: undefined },
	);
	queueMicrotask(() => {
		try {
			req.result = executor();
			req.dispatchEvent(new Event('success'));
		} catch (error) {
			req.error = error;
			req.dispatchEvent(new Event('error'));
		}
	});
	return req as unknown as IDBRequest<T>;
}

function createFakeStoreHandle(
	state: FakeStoreState,
	scheduleComplete: () => void,
): IDBObjectStore {
	const sortedEntries = () => [...state.rows.entries()].sort(([a], [b]) => a - b);

	const run = <T>(fn: () => T) => {
		scheduleComplete();
		return makeRequest(fn);
	};

	const index = (name: string) => {
		const keyPath = state.indexes.get(name);
		if (!keyPath) throw new Error(`Index "${name}" not found.`);
		const filterByIndex = (query?: unknown) =>
			sortedEntries().filter(([, value]) =>
				matchesRange(value[keyPath as keyof BackupRecord], query),
			);
		return {
			getAll: (query?: unknown) =>
				run(() => filterByIndex(query).map(([, value]) => cloneRecord(value))),
			getAllKeys: (query?: unknown) => run(() => filterByIndex(query).map(([pk]) => pk)),
		};
	};

	return {
		add: (value: BackupRecord) =>
			run(() => {
				const pk = state.nextPk++;
				state.rows.set(pk, { ...value });
				return pk;
			}),
		autoIncrement: state.autoIncrement,
		createIndex: (name: string, keyPath: string) => {
			state.indexes.set(name, keyPath);
			return {} as IDBIndex;
		},
		delete: (pk: number) =>
			run(() => {
				state.rows.delete(pk);
			}),
		get: (pk: number) =>
			run(() => {
				const found = state.rows.get(pk);
				return found ? { ...found } : undefined;
			}),
		getAll: (query?: unknown) =>
			run(() =>
				sortedEntries()
					.filter(([pk]) => matchesRange(pk, query))
					.map(([, value]) => cloneRecord(value)),
			),
		getAllKeys: (query?: unknown) =>
			run(() =>
				sortedEntries()
					.filter(([pk]) => matchesRange(pk, query))
					.map(([pk]) => pk),
			),
		index,
		indexNames: { contains: (name: string) => state.indexes.has(name) },
		openCursor: (range?: unknown, direction: IDBCursorDirection = 'next') =>
			run(() => {
				const items = sortedEntries().filter(([pk]) => matchesRange(pk, range));
				const picked = direction === 'prev' ? items.at(-1) : items[0];
				if (!picked) return;
				return { key: picked[0], primaryKey: picked[0], value: { ...picked[1] } };
			}),
	} as unknown as IDBObjectStore;
}

function createDbHandle(dbState: FakeDbState): IDBDatabase {
	return {
		close: () => {},
		createObjectStore: (storeName: string, options?: IDBObjectStoreParameters) => {
			const storeState: FakeStoreState = {
				autoIncrement: Boolean(options?.autoIncrement),
				indexes: new Map(),
				nextPk: 1,
				rows: new Map(),
			};
			dbState.stores.set(storeName, storeState);
			return createFakeStoreHandle(storeState, () => {});
		},
		objectStoreNames: { contains: (storeName: string) => dbState.stores.has(storeName) },
		transaction: () => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const tx = Object.assign(new EventTarget(), {
				error: undefined,
				objectStore: (requested: string) => {
					const storeState = dbState.stores.get(requested);
					if (!storeState) throw new Error(`Object store "${requested}" not found.`);
					return createFakeStoreHandle(storeState, scheduleComplete);
				},
			});
			const scheduleComplete = () => {
				if (timer !== undefined) clearTimeout(timer);
				timer = setTimeout(() => tx.dispatchEvent(new Event('complete')), 0);
			};
			scheduleComplete();
			return tx as unknown as IDBTransaction;
		},
	} as unknown as IDBDatabase;
}

/** Lightweight in-memory IndexedDB factory for testing `<appId>-backup` without external deps. */
export class FakeIndexedDB {
	private readonly databases = new Map<string, FakeDbState>();

	constructor() {
		ensureKeyRangePolyfill();
	}

	readonly factory: IDBFactory = {
		open: (name: string, version = 1) => {
			const req: EventTarget & { error: unknown; result: IDBDatabase | undefined } =
				Object.assign(new EventTarget(), { error: undefined, result: undefined });
			queueMicrotask(() => {
				let dbState = this.databases.get(name);
				const needsUpgrade = !dbState || dbState.version < version;
				if (!dbState) {
					dbState = { stores: new Map(), version: 0 };
					this.databases.set(name, dbState);
				}
				req.result = createDbHandle(dbState);
				if (needsUpgrade) {
					dbState.version = version;
					req.dispatchEvent(new Event('upgradeneeded'));
				}
				req.dispatchEvent(new Event('success'));
			});
			return req as unknown as IDBOpenDBRequest;
		},
	} as unknown as IDBFactory;

	seed(dbName: string, records: Array<BackupRecord>): Array<number> {
		let dbState = this.databases.get(dbName);
		if (!dbState) {
			dbState = { stores: new Map(), version: 1 };
			this.databases.set(dbName, dbState);
		}
		let store = dbState.stores.get('backups');
		if (!store) {
			store = {
				autoIncrement: true,
				indexes: new Map([
					['path', 'path'],
					['ts', 'ts'],
				]),
				nextPk: 1,
				rows: new Map(),
			};
			dbState.stores.set('backups', store);
		}
		return records.map((record) => {
			const pk = store.nextPk++;
			store.rows.set(pk, { ...record });
			return pk;
		});
	}

	seedIncompatibleSchema(
		dbName: string,
		options: { autoIncrement?: boolean; indexes?: Array<string> },
	): void {
		this.databases.set(dbName, {
			stores: new Map([
				[
					'backups',
					{
						autoIncrement: options.autoIncrement ?? true,
						indexes: new Map((options.indexes ?? []).map((name) => [name, name])),
						nextPk: 1,
						rows: new Map(),
					},
				],
			]),
			version: 1,
		});
	}

	getAllEntries(dbName: string): Array<{ pk: number; record: BackupRecord }> {
		const store = this.databases.get(dbName)?.stores.get('backups');
		if (!store) return [];
		return [...store.rows.entries()]
			.sort(([a], [b]) => a - b)
			.map(([pk, record]) => ({ pk, record: { ...record } }));
	}

	resetDatabase(dbName: string): void {
		this.databases.delete(dbName);
	}
}
