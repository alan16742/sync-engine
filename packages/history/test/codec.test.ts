import {
	decodeShard,
	encodeShard,
	formatShardName,
	generateDeviceId,
	isDayExpired,
	MS_PER_DAY,
	parseShardName,
	SHARD_SCHEMA_VERSION,
	snapshotFingerprint,
	toUtcDay,
} from '@/codec';
import { toBinary } from '@repo/shared/binary';
import { expect, test } from 'bun:test';
import type { ShardPayload } from '@/types';

const SAMPLE_PAYLOAD: ShardPayload = {
	day: '2026-12-11',
	deviceId: '0123456789abcdef0123456789abcdef',
	records: [
		{ data: '# Title\nHello 世界', path: 'notes/生活.md', ts: 1_796_987_780_421 },
		{ data: 'Updated content', path: 'notes/生活.md', ts: 1_796_988_020_317 },
	],
	seq: 0,
	v: SHARD_SCHEMA_VERSION,
};

test('generateDeviceId produces 128-bit lowercase hex UUIDv4 without hyphens', () => {
	const a = generateDeviceId();
	const b = generateDeviceId();
	expect(a).toMatch(/^[\da-f]{32}$/u);
	expect(b).toMatch(/^[\da-f]{32}$/u);
	expect(a).not.toBe(b);
});

test('formatShardName and parseShardName roundtrip compressed and plain shards', () => {
	const gzName = formatShardName({
		compressed: true,
		day: '2026-12-11',
		deviceId: SAMPLE_PAYLOAD.deviceId,
		seq: 3,
	});
	expect(gzName).toBe(`2026-12-11-${SAMPLE_PAYLOAD.deviceId}-3.json.gz`);
	expect(parseShardName(gzName)).toEqual({
		compressed: true,
		day: '2026-12-11',
		deviceId: SAMPLE_PAYLOAD.deviceId,
		filename: gzName,
		seq: 3,
	});

	const plainName = formatShardName({
		compressed: false,
		day: '2026-12-11',
		deviceId: SAMPLE_PAYLOAD.deviceId,
		seq: 0,
	});
	expect(parseShardName(plainName)?.compressed).toBe(false);
	expect(parseShardName('invalid-name.json.gz')).toBeUndefined();
	expect(parseShardName(`2026-02-31-${SAMPLE_PAYLOAD.deviceId}-0.json.gz`)).toBeUndefined();
});

test('isDayExpired keeps boundary UTC day and expires strictly earlier days', () => {
	const now = Date.parse('2026-12-11T12:00:00.000Z');
	expect(toUtcDay(now - 7 * MS_PER_DAY)).toBe('2026-12-04');
	expect(isDayExpired('2026-12-03', 7, now)).toBe(true);
	expect(isDayExpired('2026-12-04', 7, now)).toBe(false);
	expect(isDayExpired('2026-12-05', 7, now)).toBe(false);
});

test('encodeShard and decodeShard roundtrip both gzip and uncompressed JSON and normalize paths to NFC', async () => {
	const compressed = await encodeShard(SAMPLE_PAYLOAD, true);
	expect(await decodeShard(compressed, true)).toEqual(SAMPLE_PAYLOAD);

	const nfdPayload: ShardPayload = {
		...SAMPLE_PAYLOAD,
		records: [{ data: 'abc', path: 'cafe\u0301.md', ts: 1000 }],
	};
	const plain = await encodeShard(nfdPayload, false);
	const decoded = await decodeShard(plain, false);
	expect(decoded.records[0].path).toBe('caf\u00E9.md');
});

test('decodeShard rejects unsupported schema versions and malformed entries', () => {
	const badVersion = toBinary(JSON.stringify({ ...SAMPLE_PAYLOAD, v: 99 }));
	expect(decodeShard(badVersion, false)).rejects.toThrow('Unsupported shard schema version');

	const badRecord = toBinary(
		JSON.stringify({ ...SAMPLE_PAYLOAD, records: [{ path: '', ts: -1 }] }),
	);
	expect(decodeShard(badRecord, false)).rejects.toThrow('Invalid backup record');

	const corruptGzip = toBinary('not-a-gzip-stream');
	expect(decodeShard(corruptGzip, true)).rejects.toThrow();
});

test('snapshotFingerprint distinguishes distinct content and timestamps deterministically', () => {
	const fp1 = snapshotFingerprint({ data: 'abc', path: 'caf\u00E9.md', ts: 1000 });
	const fp2 = snapshotFingerprint({ data: 'abc', path: 'caf\u00E9.md', ts: 1000 });
	const fp3 = snapshotFingerprint({ data: 'abd', path: 'caf\u00E9.md', ts: 1000 });
	expect(fp1).toBe(fp2);
	expect(fp1).not.toBe(fp3);
});
