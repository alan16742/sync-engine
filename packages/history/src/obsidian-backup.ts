import { mergePathRecords } from '@/merge';
import { DEFAULT_LOCAL_INTERVAL_MINUTES, DEFAULT_LOCAL_KEEP_DAYS } from '@/validation';
import { isObject } from '@repo/shared/validation';
import type { BackupRecord, ScannedAnchor, StoredBackupEntry } from '@/types';
import type { App } from 'obsidian';

const BACKUP_STORE_NAME = 'backups';
const BACKUP_DB_VERSION = 1;

export type FileRecoveryOptions = { intervalMinutes?: number; keepDays?: number };

export type FileRecoveryInstance = {
	openModal?: (path?: string) => void;
	options?: FileRecoveryOptions;
	tsCache?: Record<string, number>;
};

export type InternalPluginEntry = { enabled?: boolean; instance?: FileRecoveryInstance };

export type FileRecoveryStatus = {
	available: boolean;
	enabled: boolean;
	intervalMinutes: number;
	keepDays: number;
	reason?: string;
};

export type LocalScanResult = {
	entries: Array<StoredBackupEntry>;
	maxLocalPk: number;
	nextAnchor?: ScannedAnchor;
	resetDetected: boolean;
};

export type ApplyIncomingResult = { changedPaths: number; insertedRecords: number };

function reqPromise<T>(
	request: IDBRequest<T>,
	fallbackMsg = 'IndexedDB request failed.',
): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener('success', () => resolve(request.result));
		request.addEventListener('error', () => reject(request.error ?? new Error(fallbackMsg)));
	});
}

function txDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.addEventListener('complete', () => resolve());
		tx.addEventListener('error', () =>
			reject(tx.error ?? new Error('IndexedDB transaction failed unexpectedly.')),
		);
		tx.addEventListener('abort', () =>
			reject(tx.error ?? new Error('IndexedDB transaction aborted unexpectedly.')),
		);
	});
}

function parseStoredRecord(raw: unknown): BackupRecord | undefined {
	if (!isObject(raw)) return;
	const { data, path, ts } = raw;
	if (typeof path !== 'string' || !path || typeof data !== 'string') return;
	if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) return;
	return { data, path: path.normalize('NFC'), ts };
}

function zipEntries(keys: Array<IDBValidKey>, values: Array<unknown>): Array<StoredBackupEntry> {
	const entries: Array<StoredBackupEntry> = [];
	for (let i = 0; i < keys.length; i++) {
		const pk = keys[i];
		const record = parseStoredRecord(values[i]);
		if (typeof pk === 'number' && record) entries.push({ pk, record });
	}
	return entries;
}

/**
 * Adapter encapsulating all interactions with Obsidian's internal File Recovery plugin and its
 * `<appId>-backup` IndexedDB database, including runtime schema capability checks.
 */
export default class ObsidianBackupAdapter {
	constructor(
		private readonly app: App,
		private readonly idb: IDBFactory | undefined = typeof indexedDB === 'undefined'
			? undefined
			: indexedDB,
	) {}

	private getPluginEntry(): InternalPluginEntry | undefined {
		const raw: unknown = this.app.internalPlugins?.getPluginById?.('file-recovery');
		return isObject(raw) ? raw : undefined;
	}

	private getAppId(): string | undefined {
		const id = (this.app as { appId?: unknown }).appId;
		return typeof id === 'string' && id.length > 0 ? id : undefined;
	}

	getStatus(): FileRecoveryStatus {
		const entry = this.getPluginEntry();
		const options = entry?.instance?.options;
		const keepDays =
			typeof options?.keepDays === 'number' &&
			Number.isInteger(options.keepDays) &&
			options.keepDays >= 1
				? options.keepDays
				: DEFAULT_LOCAL_KEEP_DAYS;
		const intervalMinutes =
			typeof options?.intervalMinutes === 'number' &&
			Number.isFinite(options.intervalMinutes) &&
			options.intervalMinutes >= 0
				? options.intervalMinutes
				: DEFAULT_LOCAL_INTERVAL_MINUTES;
		const enabled = Boolean(entry?.enabled);

		const reason =
			!this.idb || typeof this.idb.open !== 'function'
				? 'IndexedDB is unavailable in this environment.'
				: this.getAppId()
					? !enabled || !entry?.instance
						? 'Obsidian core plugin "File recovery" is disabled.'
						: undefined
					: 'Obsidian vault appId is unavailable.';
		return reason
			? {
					available: false,
					enabled: Boolean(entry?.instance && enabled),
					intervalMinutes,
					keepDays,
					reason,
				}
			: { available: true, enabled: true, intervalMinutes, keepDays };
	}

	openModal(path?: string): boolean {
		const entry = this.getPluginEntry();
		const open = entry?.instance?.openModal;
		if (!entry?.enabled || typeof open !== 'function') return false;
		open.call(entry.instance, path ?? '');
		return true;
	}

	private async withBackupStore<T>(
		mode: IDBTransactionMode,
		fn: (store: IDBObjectStore) => Promise<T>,
	): Promise<T> {
		const status = this.getStatus();
		const appId = this.getAppId();
		const { idb } = this;
		if (!status.available || !appId || !idb)
			throw new Error(status.reason ?? 'Obsidian File Recovery database is unavailable.');
		const dbName = `${appId}-backup`;
		const openReq = idb.open(dbName, BACKUP_DB_VERSION);
		openReq.addEventListener('upgradeneeded', () => {
			const database = openReq.result;
			if (!database.objectStoreNames.contains(BACKUP_STORE_NAME)) {
				const store = database.createObjectStore(BACKUP_STORE_NAME, {
					autoIncrement: true,
				});
				store.createIndex('path', 'path');
				store.createIndex('ts', 'ts');
			}
		});
		const db = await reqPromise(openReq, `Failed to open "${dbName}" IndexedDB.`);
		try {
			if (!db.objectStoreNames.contains(BACKUP_STORE_NAME))
				throw new Error('Incompatible File Recovery database: missing "backups" store.');
			const tx = db.transaction(BACKUP_STORE_NAME, mode);
			const store = tx.objectStore(BACKUP_STORE_NAME);
			if (
				!store.autoIncrement ||
				!store.indexNames.contains('path') ||
				!store.indexNames.contains('ts')
			)
				throw new Error(
					'Incompatible File Recovery database schema: expected path/ts indexes.',
				);
			const result = await fn(store);
			await txDone(tx);
			return result;
		} finally {
			db.close();
		}
	}

	scanNewRecords({
		cutoffMs,
		lastScannedAnchor,
		lastScannedPk,
	}: {
		cutoffMs: number;
		lastScannedAnchor?: ScannedAnchor;
		lastScannedPk: number;
	}): Promise<LocalScanResult> {
		return this.withBackupStore('readonly', async (store) => {
			const cursor = await reqPromise(
				store.openCursor(undefined, 'prev'),
				'Failed to seek latest backup record.',
			);
			const latestRecord = cursor ? parseStoredRecord(cursor.value) : undefined;
			const latest =
				cursor && typeof cursor.primaryKey === 'number' && latestRecord
					? { pk: cursor.primaryKey, record: latestRecord }
					: undefined;
			if (!latest) return { entries: [], maxLocalPk: 0, resetDetected: lastScannedPk > 0 };

			let effectiveLastPk = lastScannedPk;
			let resetDetected = false;
			if (latest.pk < lastScannedPk) {
				effectiveLastPk = 0;
				resetDetected = true;
			} else if (lastScannedAnchor && lastScannedAnchor.pk > 0) {
				const anchorRecord = parseStoredRecord(
					await reqPromise(store.get(lastScannedAnchor.pk)),
				);
				if (
					anchorRecord &&
					(anchorRecord.path !== lastScannedAnchor.path ||
						anchorRecord.ts !== lastScannedAnchor.ts)
				) {
					effectiveLastPk = 0;
					resetDetected = true;
				}
			}

			const range =
				effectiveLastPk > 0 ? IDBKeyRange.lowerBound(effectiveLastPk, true) : undefined;
			const [keys, values] = await Promise.all([
				reqPromise(store.getAllKeys(range), 'Failed to scan local backup keys.'),
				reqPromise(store.getAll(range), 'Failed to scan local backup records.'),
			]);
			const entries = zipEntries(keys, values);
			const anchorSource = entries.at(-1) ?? latest;
			return {
				entries: entries.filter(({ record }) => record.ts > cutoffMs),
				maxLocalPk: latest.pk,
				nextAnchor: {
					path: anchorSource.record.path,
					pk: anchorSource.pk,
					ts: anchorSource.record.ts,
				},
				resetDetected,
			};
		});
	}

	async applyIncomingByPath({
		cutoffMs,
		incomingByPath,
		nowMs = Date.now(),
	}: {
		cutoffMs: number;
		incomingByPath: Map<string, Array<BackupRecord>>;
		nowMs?: number;
	}): Promise<ApplyIncomingResult> {
		if (incomingByPath.size === 0) return { changedPaths: 0, insertedRecords: 0 };
		const tsUpdates = new Map<string, number | undefined>();
		let changedPaths = 0;
		let insertedRecords = 0;

		await this.withBackupStore('readwrite', async (store) => {
			const pathIndex = store.index('path');
			for (const [path, incoming] of incomingByPath) {
				const [keys, values] = await Promise.all([
					reqPromise(pathIndex.getAllKeys(path), `Failed to read keys for "${path}".`),
					reqPromise(pathIndex.getAll(path), `Failed to read entries for "${path}".`),
				]);
				const existing = zipEntries(keys, values);
				const merged = mergePathRecords({
					cutoffMs,
					incoming,
					local: existing.map(({ record }) => record),
				});
				if (merged.action === 'noop') continue;

				if (merged.action === 'rewrite') for (const { pk } of existing) store.delete(pk);
				for (const record of merged.records) store.add(record);
				changedPaths++;
				insertedRecords += merged.records.length;
				tsUpdates.set(path, merged.latestTs);
			}
		});

		const tsCache = this.getPluginEntry()?.instance?.tsCache;
		if (tsCache)
			for (const [path, latestTs] of tsUpdates)
				if (latestTs === undefined) delete tsCache[path];
				else tsCache[path] = Math.min(latestTs, nowMs);

		return { changedPaths, insertedRecords };
	}
}
