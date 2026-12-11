import { decodeShard, encodeShard } from '@/codec';
import { decodeShardRecords, encodeShardRecords } from '@/delta';
import { planShardUploads } from '@/merge';
import { expect, test } from 'bun:test';
import type { BackupRecord, ShardPayload } from '@/types';

test('encodes single-region edits as single-hunk splice deltas and decodes losslessly', () => {
	const v1 = `${'第一章 甄士隐梦幻识通灵 贾雨村风尘怀闺秀\n'.repeat(200)}正文结尾。`;
	const v2 = `${v1.slice(0, 500)}【新增批注】${v1.slice(500)}`;
	const v3 = `${v2.slice(0, 500)}${v2.slice(506)}`;
	const records: Array<BackupRecord> = [
		{ data: v1, path: 'novel.md', ts: 1000 },
		{ data: v2, path: 'novel.md', ts: 2000 },
		{ data: v3, path: 'novel.md', ts: 3000 },
	];

	const encoded = encodeShardRecords(records);
	expect('data' in encoded[0]).toBe(true);
	expect('d' in encoded[1] && encoded[1].d.length === 1).toBe(true);
	expect('d' in encoded[2] && encoded[2].d.length === 1).toBe(true);
	expect(decodeShardRecords(encoded)).toEqual(records);
});

test('encodes multi-region edits thousands of lines apart via shared ONP hunks', () => {
	const lines = Array.from(
		{ length: 2000 },
		(_, i) => `第 ${i + 1} 段：荣国府日常叙事内容样本文本。`,
	);
	const v1 = lines.join('\n');

	const lines2 = [...lines];
	lines2[10] = '第 11 段：此处修改了开头的一句话。';
	lines2[1980] = '第 1981 段：此处同时修改了末尾的一句话。';
	lines2.splice(1000, 0, '插入的新段落：位于整本书正中间。');
	const v2 = lines2.join('\n');

	const records: Array<BackupRecord> = [
		{ data: v1, path: 'novel.md', ts: 1000 },
		{ data: v2, path: 'novel.md', ts: 2000 },
	];

	const encoded = encodeShardRecords(records);
	expect('data' in encoded[0]).toBe(true);
	expect('d' in encoded[1] && encoded[1].d.length === 3).toBe(true);
	expect(JSON.stringify(encoded[1]).length).toBeLessThan(500);
	expect(decodeShardRecords(encoded)).toEqual(records);
});

test('falls back to full record when document is completely rewritten', () => {
	const records: Array<BackupRecord> = [
		{ data: 'alpha '.repeat(20), path: 'note.md', ts: 1000 },
		{ data: 'omega '.repeat(20), path: 'note.md', ts: 2000 },
	];

	const encoded = encodeShardRecords(records);
	expect('data' in encoded[0]).toBe(true);
	expect('data' in encoded[1]).toBe(true);
	expect(decodeShardRecords(encoded)).toEqual(records);
});

test('rejects delta without prior base and rejects checksum mismatch', () => {
	expect(() =>
		decodeShardRecords([{ chk: '00000000', d: [[0, 0, 'x']], path: 'missing.md', ts: 100 }]),
	).toThrow('has no preceding base record');

	const base = 'hello world '.repeat(50);
	const edited = `${base.slice(0, 20)}X${base.slice(21)}`;
	const encoded = encodeShardRecords([
		{ data: base, path: 'a.md', ts: 100 },
		{ data: edited, path: 'a.md', ts: 200 },
	]);
	const corrupted = [encoded[0], { ...encoded[1], chk: 'deadbeef' }];
	expect(() => decodeShardRecords(corrupted)).toThrow('Checksum mismatch');
});

test('Dream of the Red Chamber scale (~2.3 MiB, 100 edits) packs into 1 compact shard and replays losslessly', async () => {
	const paragraphs = Array.from(
		{ length: 2400 },
		(_, i) =>
			`第${Math.floor(i / 20) + 1}回第${(i % 20) + 1}段：${'当日地陷东南，这东南一隅有处曰姑苏，有城曰阊门者，最是红尘中一二等富贵风流之地。'.repeat(
				7,
			)}【编号${i}】`,
	);
	const versions: Array<BackupRecord> = [];
	const current = [...paragraphs];
	const baseTs = Date.parse('2026-12-11T00:00:00.000Z');
	versions.push({ data: current.join('\n'), path: '红楼梦.md', ts: baseTs });

	expect(new TextEncoder().encode(versions[0].data).byteLength).toBeGreaterThan(2 * 1024 * 1024);

	for (let step = 1; step < 100; step++) {
		if (step % 3 === 0) {
			const head = (step * 7) % 400;
			const tail = 2000 + ((step * 11) % 390);
			current[head] = `${current[head]}（第${step}次校对前段）`;
			current[tail] = `${current[tail]}（第${step}次校对后段）`;
		} else {
			const idx = (step * 23) % current.length;
			current[idx] = `${current[idx]}【修订${step}】`;
		}
		versions.push({ data: current.join('\n'), path: '红楼梦.md', ts: baseTs + step * 300_000 });
	}

	const plan = planShardUploads({
		day: '2026-12-11',
		deviceId: 'a'.repeat(32),
		maxRemoteSeq: -1,
		newRecords: versions,
	});
	expect(plan.uploads.length).toBe(1);
	expect(plan.uploads[0].records.length).toBe(100);

	const payload: ShardPayload = {
		day: '2026-12-11',
		deviceId: 'a'.repeat(32),
		records: plan.uploads[0].records,
		seq: 0,
		v: 1,
	};
	const gzipBytes = await encodeShard(payload, true);
	expect(gzipBytes.byteLength).toBeLessThan(256 * 1024);
	expect((await decodeShard(gzipBytes, true)).records).toEqual(versions);
});
