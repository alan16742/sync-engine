import { FakeIndexedDB } from './fake-idb';
import ObsidianBackupAdapter from '@/obsidian-backup';
import { expect, test } from 'bun:test';
import type { BackupRecord } from '@/types';
import type { App } from 'obsidian';

function createMockApp({
	appId = 'vault-1234',
	enabled = true,
	intervalMinutes = 5,
	keepDays = 7,
}: { appId?: string; enabled?: boolean; intervalMinutes?: number; keepDays?: number } = {}) {
	const options = { intervalMinutes, keepDays };
	const tsCache: Record<string, number> = {};
	let lastOpenedPath: string | undefined;

	const app = {
		appId,
		internalPlugins: {
			getPluginById: (id: string) =>
				id === 'file-recovery'
					? {
							enabled,
							instance: {
								openModal: (path?: string) => {
									lastOpenedPath = path;
								},
								options,
								tsCache,
							},
						}
					: undefined,
		},
	} as unknown as App;

	return { app, getLastOpenedPath: () => lastOpenedPath, options, tsCache };
}

test('adapter reports unavailable when File recovery plugin is disabled or schema is incompatible', () => {
	const fakeIdb = new FakeIndexedDB();
	const disabled = createMockApp({ enabled: false });
	const disabledAdapter = new ObsidianBackupAdapter(disabled.app, fakeIdb.factory);
	expect(disabledAdapter.getStatus().available).toBe(false);

	const badSchema = createMockApp({ appId: 'bad-vault' });
	fakeIdb.seedIncompatibleSchema('bad-vault-backup', { autoIncrement: true, indexes: ['path'] });
	const badAdapter = new ObsidianBackupAdapter(badSchema.app, fakeIdb.factory);
	expect(badAdapter.scanNewRecords({ cutoffMs: 0, lastScannedPk: 0 })).rejects.toThrow(
		'Incompatible File Recovery database schema',
	);
});

test('getStatus reads Obsidian File recovery keepDays and intervalMinutes strictly read-only', () => {
	const fakeIdb = new FakeIndexedDB();
	const mock = createMockApp({ intervalMinutes: 10, keepDays: 14 });
	const adapter = new ObsidianBackupAdapter(mock.app, fakeIdb.factory);

	expect(adapter.getStatus()).toEqual({
		available: true,
		enabled: true,
		intervalMinutes: 10,
		keepDays: 14,
	});
	expect(mock.options).toEqual({ intervalMinutes: 10, keepDays: 14 });
});

test('applyIncomingByPath updates only affected paths, preserves pk ordering, and clamps future tsCache', async () => {
	const fakeIdb = new FakeIndexedDB();
	const mock = createMockApp({ appId: 'v1' });
	const adapter = new ObsidianBackupAdapter(mock.app, fakeIdb.factory);

	// Seed untouched file and target file.
	const [untouchedPk] = fakeIdb.seed('v1-backup', [
		{ data: 'stay', path: 'other.md', ts: 1000 },
		{ data: 'v2', path: 'note.md', ts: 2000 },
	]);

	// Insert an older remote snapshot AND a future-clock remote snapshot for note.md.
	const incoming = new Map<string, Array<BackupRecord>>([
		[
			'note.md',
			[
				{ data: 'v1', path: 'note.md', ts: 1500 },
				{ data: 'v3-future', path: 'note.md', ts: 99_000 },
			],
		],
	]);

	const res = await adapter.applyIncomingByPath({
		cutoffMs: 0,
		incomingByPath: incoming,
		nowMs: 5000,
	});
	expect(res.changedPaths).toBe(1);

	const all = fakeIdb.getAllEntries('v1-backup');
	// Untouched file kept its exact original primary key (no global clear!).
	const untouched = all.find((e) => e.record.path === 'other.md');
	expect(untouched?.pk).toBe(untouchedPk);

	// Target file records are ordered strictly by ts ascending AND primary key ascending.
	const noteEntries = all.filter((e) => e.record.path === 'note.md');
	expect(noteEntries.map((e) => e.record.ts)).toEqual([1500, 2000, 99_000]);
	expect(noteEntries[0].pk < noteEntries[1].pk && noteEntries[1].pk < noteEntries[2].pk).toBe(
		true,
	);

	// TsCache clamped to nowMs (5000) rather than future remote timestamp (99_000).
	expect(mock.tsCache['note.md']).toBe(5000);
});

test('scanNewRecords scans incrementally and detects database recreation via anchor mismatch', async () => {
	const fakeIdb = new FakeIndexedDB();
	const mock = createMockApp({ appId: 'v2' });
	const adapter = new ObsidianBackupAdapter(mock.app, fakeIdb.factory);

	fakeIdb.seed('v2-backup', [
		{ data: 'a1', path: 'a.md', ts: 1000 },
		{ data: 'a2', path: 'a.md', ts: 2000 },
	]);

	const scan1 = await adapter.scanNewRecords({ cutoffMs: 0, lastScannedPk: 0 });
	expect(scan1.entries.length).toBe(2);
	expect(scan1.maxLocalPk).toBe(2);
	expect(scan1.nextAnchor).toEqual({ path: 'a.md', pk: 2, ts: 2000 });

	// Incremental scan with no new records reads 0 entries.
	const scan2 = await adapter.scanNewRecords({
		cutoffMs: 0,
		lastScannedAnchor: scan1.nextAnchor,
		lastScannedPk: scan1.maxLocalPk,
	});
	expect(scan2.entries.length).toBe(0);
	expect(scan2.resetDetected).toBe(false);

	// Simulate DB recreation where new DB has MORE rows than old maxLocalPk (3 > 2).
	fakeIdb.resetDatabase('v2-backup');
	fakeIdb.seed('v2-backup', [
		{ data: 'brand-new-1', path: 'b.md', ts: 3000 },
		{ data: 'brand-new-2', path: 'b.md', ts: 4000 },
		{ data: 'brand-new-3', path: 'b.md', ts: 5000 },
	]);

	const scan3 = await adapter.scanNewRecords({
		cutoffMs: 0,
		lastScannedAnchor: scan1.nextAnchor,
		lastScannedPk: scan1.maxLocalPk,
	});
	expect(scan3.resetDetected).toBe(true);
	expect(scan3.entries.length).toBe(3);
	expect(scan3.entries.map((e) => e.record.data)).toEqual([
		'brand-new-1',
		'brand-new-2',
		'brand-new-3',
	]);
});
