import createMemoryFs from './fake-fs';
import { FakeIndexedDB } from './fake-idb';
import { formatShardName } from '@/codec';
import ObsidianBackupAdapter from '@/obsidian-backup';
import HistorySyncCoordinator from '@/sync-engine';
import { DEFAULT_SETTINGS } from '@/validation';
import { historyFilterWrapper } from '@/wrapper';
import { prefixWrapper } from '@hesprs/sync-engine-sdk';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { expect, test } from 'bun:test';
import { openMemoryDB } from 'uni-kv';
import type { CoordinatorContext, HistoryIndexedDB, HistoryMetaStoreSchema } from '@/sync-engine';
import type { HistorySettings } from '@/types';
import type { Binary, Fs, IndexedDBStore, WrappedFs } from '@hesprs/sync-engine-sdk';
import type { App } from 'obsidian';

const { bytes, file, folder } = testKit;

function createMockIndexedDB(name: string): HistoryIndexedDB {
	const mem = openMemoryDB<HistoryMetaStoreSchema>(name);
	const stores = new Map<string, unknown>();
	return {
		getStore: (storeName: string) => {
			const cached = stores.get(storeName);
			if (cached) return cached;
			const raw = mem.getStore(storeName as never);
			const batch: IndexedDBStore<unknown>['batch'] = (ops) =>
				Promise.resolve(
					ops.flatMap((op) => {
						if (op.type === 'get') return [{ key: op.key, value: raw.get(op.key) }];
						if (op.type === 'set') raw.set(op.key, op.value as never);
						else raw.delete(op.key);
						return [];
					}),
				);
			const wrapped = Object.assign(raw, { batch });
			stores.set(storeName, wrapped);
			return wrapped;
		},
	} as unknown as HistoryIndexedDB;
}

/** Minimal XOR wrapper simulating Sync Engine's Encryption wrapper below `historyFilterWrapper`. */
function xorWrapper(original: Fs, mask = 0x5a): WrappedFs {
	const xor = (data: Binary) => data.map((b) => b ^ mask);
	return new Proxy(original as WrappedFs, {
		get(target, prop) {
			if (prop === 'original') return original;
			if (prop === 'read')
				return async (key: string, stat: Parameters<Fs['read']>[1]) =>
					xor(await original.read(key, stat));
			if (prop === 'write')
				return async (
					key: string,
					value: Parameters<Fs['write']>[1],
					stat: Parameters<Fs['write']>[2],
				) => original.write(key, xor(await value), stat);
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === 'function' ? (value.bind(target) as unknown) : value;
		},
		has(target, prop) {
			return prop === 'original' || Reflect.has(target, prop);
		},
	});
}

function createDevice({
	asymmetricStorage = false,
	deviceLabel,
	localIntervalMinutes = 5,
	localKeepDays = 30,
	remoteFs,
	settingsOverrides = {},
}: {
	asymmetricStorage?: boolean;
	deviceLabel: string;
	localIntervalMinutes?: number;
	localKeepDays?: number;
	remoteFs: Fs;
	settingsOverrides?: Partial<HistorySettings>;
}) {
	const fakeIdb = new FakeIndexedDB();
	const appId = `app-${deviceLabel}`;
	const settings: HistorySettings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
	const obsidianOptions = { intervalMinutes: localIntervalMinutes, keepDays: localKeepDays };
	const tsCache: Record<string, number> = {};
	const app = {
		appId,
		internalPlugins: {
			getPluginById: (id: string) =>
				id === 'file-recovery'
					? { enabled: true, instance: { options: obsidianOptions, tsCache } }
					: undefined,
		},
	} as unknown as App;

	const logs: Array<string> = [];
	const errors: Array<Error> = [];
	const indexedDB = createMockIndexedDB(`se-idb-${deviceLabel}-${crypto.randomUUID()}`);

	const ctx: CoordinatorContext = {
		createRemoteFs: () =>
			historyFilterWrapper(remoteFs, () =>
				settings.enabled ? settings.remoteDir : undefined,
			),
		dispatch: ((event: string, payload: unknown) => {
			if (event === 'logGeneral') logs.push(String(payload));
			if (event === 'errorGeneral' && payload instanceof Error) errors.push(payload);
		}) as CoordinatorContext['dispatch'],
		getNamespace: () => `local-ns-${deviceLabel}`,
		indexedDB,
		isDisposed: () => false,
		isSyncing: () => false,
		settings: { asymmetricStorage },
	};

	const adapter = new ObsidianBackupAdapter(app, fakeIdb.factory);
	const coordinator = new HistorySyncCoordinator(ctx, adapter, () => settings);

	return {
		adapter,
		appId,
		coordinator,
		ctx,
		errors,
		fakeIdb,
		indexedDB,
		logs,
		obsidianOptions,
		settings,
		tsCache,
	};
}

test('stores shards under remote vault prefix, isolates from vault list, syncs across devices, suppresses echoes, and rebuilds', async () => {
	const rawCloud = createMemoryFs('s3~http://127.0.0.1:24951~vault~key');
	await rawCloud.mkdir('1/', folder('1/'));
	const vaultRemoteFs = prefixWrapper(rawCloud, '1/');

	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({ deviceLabel: 'vault-1', remoteFs: vaultRemoteFs });
	const devB = createDevice({ deviceLabel: 'vault-2', remoteFs: vaultRemoteFs });
	const devC = createDevice({ deviceLabel: 'vault-3', remoteFs: vaultRemoteFs });

	devA.fakeIdb.seed(`${devA.appId}-backup`, [
		{ data: 'v1', path: 'notes/doc.md', ts: now - 60_000 },
		{ data: 'v2', path: 'notes/doc.md', ts: now - 30_000 },
	]);
	const resA1 = await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(resA1.uploadedRecords).toBe(2);
	expect(resA1.uploadedShards).toBe(1);

	// Shards live under remote vault prefix `1/.sync-engine-history/` and are hidden from normal vault sync list().
	const filteredFs = devA.ctx.createRemoteFs() as Fs;
	expect(await filteredFs.list('/', () => 'advance')).toEqual([]);
	expect((await rawCloud.list('1/.sync-engine-history/', () => 'include')).length).toBe(1);

	devB.fakeIdb.seed(`${devB.appId}-backup`, [
		{ data: 'v2', path: 'notes/doc.md', ts: now - 25_000 },
		{ data: 'v3', path: 'notes/doc.md', ts: now - 10_000 },
	]);
	const resB1 = await devB.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(resB1.downloadedShards).toBe(1);
	expect(resB1.uploadedRecords).toBe(1);
	expect(resB1.uploadedShards).toBe(1);

	const entriesB = devB.fakeIdb.getAllEntries(`${devB.appId}-backup`).map((e) => e.record);
	expect(entriesB).toEqual([
		{ data: 'v1', path: 'notes/doc.md', ts: now - 60_000 },
		{ data: 'v2', path: 'notes/doc.md', ts: now - 30_000 },
		{ data: 'v3', path: 'notes/doc.md', ts: now - 10_000 },
	]);

	const resA2 = await devA.coordinator.sync({
		force: true,
		mode: 'incremental',
		nowMs: now + 5000,
	});
	expect(resA2.downloadedShards).toBe(1);
	expect(resA2.uploadedRecords).toBe(0);
	expect(devA.fakeIdb.getAllEntries(`${devA.appId}-backup`).map((e) => e.record)).toEqual(
		entriesB,
	);

	const resC = await devC.coordinator.sync({ force: true, mode: 'rebuild', nowMs: now + 10_000 });
	expect(resC.downloadedShards).toBe(2);
	expect(resC.uploadedRecords).toBe(0);
	expect(devC.fakeIdb.getAllEntries(`${devC.appId}-backup`).map((e) => e.record)).toEqual(
		entriesB,
	);
});

test('transparently inherits remoteFs wrappers (e.g. Encryption) below historyFilterWrapper', async () => {
	const rawCloud = createMemoryFs('s3~enc-test');
	await rawCloud.mkdir('vault/', folder('vault/'));
	const encryptedRemoteFs = xorWrapper(prefixWrapper(rawCloud, 'vault/'));
	const now = Date.parse('2026-12-11T12:00:00.000Z');

	const devA = createDevice({ deviceLabel: 'enc-A', remoteFs: encryptedRemoteFs });
	const devB = createDevice({ deviceLabel: 'enc-B', remoteFs: encryptedRemoteFs });

	devA.fakeIdb.seed(`${devA.appId}-backup`, [
		{ data: 'top secret content', path: 'secret.md', ts: now - 5000 },
	]);
	const up = await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(up.uploadedShards).toBe(1);

	// Underlying cloud bytes are transformed by the wrapper (not raw gzip header 0x1f 0x8b).
	const remoteFiles = await rawCloud.list('vault/.sync-engine-history/', () => 'include');
	expect(remoteFiles.length).toBe(1);
	const rawBytes = await rawCloud.read(remoteFiles[0].key, remoteFiles[0] as never);
	expect(rawBytes[0]).toBe(0x1f ^ 0x5a);
	expect(rawBytes[1]).toBe(0x8b ^ 0x5a);

	const down = await devB.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(down.downloadedShards).toBe(1);
	expect(down.corruptedShards).toBe(0);
	expect(devB.fakeIdb.getAllEntries(`${devB.appId}-backup`).map((e) => e.record.data)).toEqual([
		'top secret content',
	]);
});

test('supports asymmetricStorage flat-root listing without failing on subdirectory list', async () => {
	const rawCloud = createMemoryFs('s3~asym');
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({
		asymmetricStorage: true,
		deviceLabel: 'asym-A',
		remoteFs: rawCloud,
	});
	const devB = createDevice({
		asymmetricStorage: true,
		deviceLabel: 'asym-B',
		remoteFs: rawCloud,
	});

	devA.fakeIdb.seed(`${devA.appId}-backup`, [{ data: 'flat-ok', path: 'a.md', ts: now - 1000 }]);
	expect((await devA.coordinator.sync({ force: true, nowMs: now })).uploadedShards).toBe(1);

	const resB = await devB.coordinator.sync({ force: true, nowMs: now });
	expect(resB.downloadedShards).toBe(1);
	expect(devB.fakeIdb.getAllEntries(`${devB.appId}-backup`).map((e) => e.record.data)).toEqual([
		'flat-ok',
	]);
});

test('rotates deviceId instead of overwriting when remote openShard uid changed externally', async () => {
	const rawCloud = createMemoryFs();
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({ deviceLabel: 'A-conflict', remoteFs: rawCloud });

	devA.fakeIdb.seed(`${devA.appId}-backup`, [{ data: 'v1', path: 'a.md', ts: now - 10_000 }]);
	await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });

	const metaStore = devA.indexedDB.getStore('history-meta');
	const originalDeviceId = (await metaStore.get('local-ns-A-conflict'))?.deviceId ?? '';
	const originalShardName = formatShardName({
		compressed: true,
		day: '2026-12-11',
		deviceId: originalDeviceId,
		seq: 0,
	});
	const originalKey = `.sync-engine-history/${originalShardName}`;

	await rawCloud.write(originalKey, bytes('externally-changed'), file(originalKey, { size: 18 }));

	devA.fakeIdb.seed(`${devA.appId}-backup`, [{ data: 'v2', path: 'a.md', ts: now }]);
	await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now + 1000 });

	expect((await metaStore.get('local-ns-A-conflict'))?.deviceId).not.toBe(originalDeviceId);
	const listed = await rawCloud.list('.sync-engine-history/', () => 'include');
	expect(listed.length).toBe(2);
	expect(listed.some((s) => s.key === originalKey)).toBe(true);
});

test('prunes strictly expired days, preserves boundary day, and isolates corrupted shards', async () => {
	const rawCloud = createMemoryFs();
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({
		deviceLabel: 'A-prune',
		localKeepDays: 7,
		remoteFs: rawCloud,
		settingsOverrides: { cloudRetentionDays: 7 },
	});

	await rawCloud.mkdir('.sync-engine-history/', folder('.sync-engine-history/'));
	const expiredKey = '.sync-engine-history/2026-12-03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-0.json';
	await rawCloud.write(expiredKey, bytes('{}'), file(expiredKey, { size: 2 }));

	const boundaryKey = '.sync-engine-history/2026-12-04-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-0.json';
	const boundaryBody = JSON.stringify({
		day: '2026-12-04',
		deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
		records: [
			{ data: 'too-old', path: 'b.md', ts: Date.parse('2026-12-04T10:00:00.000Z') },
			{ data: 'still-valid', path: 'b.md', ts: Date.parse('2026-12-04T14:00:00.000Z') },
		],
		seq: 0,
		v: 1,
	});
	await rawCloud.write(
		boundaryKey,
		bytes(boundaryBody),
		file(boundaryKey, { size: boundaryBody.length }),
	);

	const corruptKey = '.sync-engine-history/2026-12-11-cccccccccccccccccccccccccccccccc-0.json.gz';
	await rawCloud.write(corruptKey, bytes('corrupted-gzip'), file(corruptKey, { size: 14 }));

	const summary = await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(summary.prunedShards).toBe(1);
	expect(summary.corruptedShards).toBe(1);
	expect(summary.downloadedShards).toBe(1);

	expect(await rawCloud.exists(expiredKey)).toBe(false);
	expect(await rawCloud.exists(boundaryKey)).toBe(true);
	expect(devA.fakeIdb.getAllEntries(`${devA.appId}-backup`).map((e) => e.record.data)).toEqual([
		'still-valid',
	]);
});

test('decouples cloudRetentionDays from Obsidian local keepDays and downloads archived shards on demand when local keepDays increases', async () => {
	const rawCloud = createMemoryFs('s3~decoupled-retention');
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({
		deviceLabel: 'A-decoupled',
		localKeepDays: 7,
		remoteFs: rawCloud,
		settingsOverrides: { cloudRetentionDays: 365 },
	});
	await rawCloud.mkdir('.sync-engine-history/', folder('.sync-engine-history/'));

	const oldShardKey = '.sync-engine-history/2026-11-11-dddddddddddddddddddddddddddddddd-0.json';
	const oldBody = JSON.stringify({
		day: '2026-11-11',
		deviceId: 'dddddddddddddddddddddddddddddddd',
		records: [
			{ data: 'archive-30d', path: 'book.md', ts: Date.parse('2026-11-11T12:00:00.000Z') },
		],
		seq: 0,
		v: 1,
	});
	await rawCloud.write(oldShardKey, bytes(oldBody), file(oldShardKey, { size: oldBody.length }));

	const recentShardKey =
		'.sync-engine-history/2026-12-10-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-0.json';
	const recentBody = JSON.stringify({
		day: '2026-12-10',
		deviceId: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
		records: [
			{ data: 'recent-1d', path: 'book.md', ts: Date.parse('2026-12-10T12:00:00.000Z') },
		],
		seq: 0,
		v: 1,
	});
	await rawCloud.write(
		recentShardKey,
		bytes(recentBody),
		file(recentShardKey, { size: recentBody.length }),
	);

	const first = await devA.coordinator.sync({ force: true, mode: 'incremental', nowMs: now });
	expect(first.prunedShards).toBe(0);
	expect(first.downloadedShards).toBe(1);
	expect(await rawCloud.exists(oldShardKey)).toBe(true);
	expect(devA.fakeIdb.getAllEntries(`${devA.appId}-backup`).map((e) => e.record.data)).toEqual([
		'recent-1d',
	]);

	devA.obsidianOptions.keepDays = 60;
	const second = await devA.coordinator.sync({
		force: true,
		mode: 'incremental',
		nowMs: now + 1000,
	});
	expect(second.downloadedShards).toBe(1);
	expect(devA.fakeIdb.getAllEntries(`${devA.appId}-backup`).map((e) => e.record.data)).toEqual([
		'archive-30d',
		'recent-1d',
	]);
});

test('respects Obsidian intervalMinutes throttle and clearCloudHistory leaves local backups intact', async () => {
	const rawCloud = createMemoryFs();
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	const devA = createDevice({
		deviceLabel: 'A-throttle',
		localIntervalMinutes: 5,
		remoteFs: rawCloud,
	});

	devA.fakeIdb.seed(`${devA.appId}-backup`, [{ data: 'v1', path: 'a.md', ts: now }]);
	const first = await devA.coordinator.sync({ force: false, mode: 'incremental', nowMs: now });
	expect(first.uploadedRecords).toBe(1);

	const throttled = await devA.coordinator.sync({
		force: false,
		mode: 'incremental',
		nowMs: now + 60_000,
	});
	expect(throttled.skippedReason).toContain('throttle');

	const allowed = await devA.coordinator.sync({
		force: false,
		mode: 'incremental',
		nowMs: now + 5 * 60_000,
	});
	expect(allowed.skippedReason).toBeUndefined();

	const deleted = await devA.coordinator.clearCloudHistory();
	expect(deleted).toBe(1);
	expect(devA.fakeIdb.getAllEntries(`${devA.appId}-backup`).length).toBe(1);
});
