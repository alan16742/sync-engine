import { mergePathRecords, planShardUploads } from '@/merge';
import { expect, test } from 'bun:test';
import type { BackupRecord } from '@/types';

test('mergePathRecords uses append fast path when incoming records are strictly newer', () => {
	const local: Array<BackupRecord> = [
		{ data: 'v1', path: 'a.md', ts: 100 },
		{ data: 'v2', path: 'a.md', ts: 200 },
	];
	const incoming: Array<BackupRecord> = [{ data: 'v3', path: 'a.md', ts: 300 }];

	const result = mergePathRecords({ cutoffMs: 0, incoming, local });
	expect(result.action).toBe('append');
	expect(result.records).toEqual([{ data: 'v3', path: 'a.md', ts: 300 }]);
	expect(result.latestTs).toBe(300);
});

test('mergePathRecords drops trailing echo snapshot on fast path as noop', () => {
	const local: Array<BackupRecord> = [{ data: 'v1', path: 'a.md', ts: 100 }];
	const incoming: Array<BackupRecord> = [{ data: 'v1', path: 'a.md', ts: 105 }];

	const result = mergePathRecords({ cutoffMs: 0, incoming, local });
	expect(result.action).toBe('noop');
	expect(result.latestTs).toBe(100);
});

test('mergePathRecords collapses cross-device echoes while preserving genuine A -> B -> A revert', () => {
	const local: Array<BackupRecord> = [
		{ data: 'A', path: 'a.md', ts: 105 }, // Device B echo of Device A's ts=100
		{ data: 'B', path: 'a.md', ts: 200 },
		{ data: 'A', path: 'a.md', ts: 300 }, // Genuine revert back to A
	];
	const incoming: Array<BackupRecord> = [
		{ data: 'A', path: 'a.md', ts: 100 }, // Original Device A snapshot
		{ data: 'B', path: 'a.md', ts: 205 }, // Echo of B
	];

	const result = mergePathRecords({ cutoffMs: 0, incoming, local });
	expect(result.action).toBe('rewrite');
	expect(result.records).toEqual([
		{ data: 'A', path: 'a.md', ts: 100 },
		{ data: 'B', path: 'a.md', ts: 200 },
		{ data: 'A', path: 'a.md', ts: 300 },
	]);
});

test('mergePathRecords sorts identically timestamped distinct records deterministically', () => {
	const incoming: Array<BackupRecord> = [
		{ data: 'zeta', path: 'a.md', ts: 500 },
		{ data: 'alpha', path: 'a.md', ts: 500 },
	];

	const result = mergePathRecords({ cutoffMs: 0, incoming, local: [] });
	expect(result.action).toBe('append');
	expect(result.records).toEqual([
		{ data: 'alpha', path: 'a.md', ts: 500 },
		{ data: 'zeta', path: 'a.md', ts: 500 },
	]);
});

test('mergePathRecords filters out expired snapshots below cutoffMs', () => {
	const local: Array<BackupRecord> = [
		{ data: 'old', path: 'a.md', ts: 50 },
		{ data: 'fresh', path: 'a.md', ts: 200 },
	];

	const result = mergePathRecords({ cutoffMs: 100, incoming: [], local });
	expect(result.action).toBe('rewrite');
	expect(result.records).toEqual([{ data: 'fresh', path: 'a.md', ts: 200 }]);
});

test('planShardUploads appends to open shard and rolls to seq + 1 when exceeding limits', () => {
	const openShard = {
		budgetBytes: 10_000,
		day: '2026-12-11',
		filename: '2026-12-11-dev1-0.json.gz',
		rawBytes: 80,
		records: [{ data: 'r0', path: 'a.md', ts: 100 }],
		remoteUid: 'uid-0',
		seq: 0,
	};
	const newRecords: Array<BackupRecord> = [
		{ data: 'r1', path: 'a.md', ts: 200 },
		{ data: 'r2', path: 'a.md', ts: 300 },
		{ data: 'r3', path: 'a.md', ts: 400 },
	];

	const { nextOpenShard, uploads } = planShardUploads({
		day: '2026-12-11',
		deviceId: 'dev1',
		maxBytes: 10_000,
		maxRecords: 2,
		maxRemoteSeq: 0,
		newRecords,
		openShard,
	});

	expect(uploads.length).toBe(2);
	expect(uploads[0].seq).toBe(0);
	expect(uploads[0].records.map((r) => r.data)).toEqual(['r0', 'r1']);
	expect(uploads[1].seq).toBe(1);
	expect(uploads[1].records.map((r) => r.data)).toEqual(['r2', 'r3']);
	expect(nextOpenShard).toBeUndefined();
});

test('planShardUploads places oversized base record in its own shard and packs subsequent deltas together', () => {
	const base = `${'A'.repeat(1000)}\n${'B'.repeat(1000)}`;
	const edit1 = `${'A'.repeat(1000)}\n${'B'.repeat(999)}C`;
	const edit2 = `${'A'.repeat(999)}Z\n${'B'.repeat(999)}C`;
	const { nextOpenShard, uploads } = planShardUploads({
		day: '2026-12-11',
		deviceId: 'dev1',
		maxBytes: 500,
		maxRecords: 10,
		maxRemoteSeq: -1,
		newRecords: [
			{ data: 'small', path: 'a.md', ts: 100 },
			{ data: base, path: 'big.md', ts: 200 },
			{ data: edit1, path: 'big.md', ts: 300 },
			{ data: edit2, path: 'big.md', ts: 400 },
		],
	});

	// Small record flushes into seq 0; oversized base + 2 compact deltas stay together in seq 1!
	expect(uploads.length).toBe(2);
	expect(uploads[0].records.map((r) => r.data)).toEqual(['small']);
	expect(uploads[1].records.map((r) => r.data)).toEqual([base, edit1, edit2]);
	expect(nextOpenShard?.seq).toBe(1);
});
