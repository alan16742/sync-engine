import { decodeShardRecords, encodeShardRecords } from '@/delta';
import { binaryToText, collectStreamToBinary, toBinary } from '@repo/shared/binary';
import { fnv1a } from '@repo/shared/crypto';
import { isObject } from '@repo/shared/validation';
import type {
	BackupRecord,
	EncodedShardRecord,
	ParsedShardName,
	ShardPayload,
	SpliceOp,
} from '@/types';
import type { Binary } from '@hesprs/sync-engine-sdk';

export const SHARD_SCHEMA_VERSION = 1;
export const MS_PER_DAY = 86_400_000;

const SHARD_NAME_REGEX =
	/^(?<day>\d{4}-\d{2}-\d{2})-(?<deviceId>[\da-f]{8,64})-(?<seq>\d+)\.json(?<gz>\.gz)?$/u;

export function generateDeviceId(): string {
	return crypto.randomUUID().replaceAll('-', '');
}

export function supportsGzip(): boolean {
	return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
}

export function toUtcDay(ts: number): string {
	return new Date(ts).toISOString().slice(0, 10);
}

/**
 * A shard is expired only when its entire UTC day is strictly earlier than the UTC day containing
 * `cutoff = nowMs - retentionDays * MS_PER_DAY`. Boundary-day shards remain intact and are filtered
 * per record timestamp during merge.
 */
export function isDayExpired(day: string, retentionDays: number, nowMs = Date.now()): boolean {
	return day < toUtcDay(nowMs - retentionDays * MS_PER_DAY);
}

export function formatShardName({
	compressed,
	day,
	deviceId,
	seq,
}: {
	compressed: boolean;
	day: string;
	deviceId: string;
	seq: number;
}): string {
	return `${day}-${deviceId}-${seq}.json${compressed ? '.gz' : ''}`;
}

export function parseShardName(filename: string): ParsedShardName | undefined {
	const groups = SHARD_NAME_REGEX.exec(filename)?.groups;
	if (!groups) return;
	const { day, deviceId, gz, seq: seqRaw } = groups;
	const seq = Number.parseInt(seqRaw, 10);
	if (!Number.isSafeInteger(seq) || seq < 0) return;
	// Verify calendar day roundtrips cleanly (rejects e.g. 2026-02-31).
	const parsedDate = Date.parse(`${day}T00:00:00.000Z`);
	if (Number.isNaN(parsedDate) || toUtcDay(parsedDate) !== day) return;
	return { compressed: Boolean(gz), day, deviceId, filename, seq };
}

export function estimateEncodedBytes(entry: EncodedShardRecord): number {
	return toBinary(JSON.stringify(entry)).byteLength;
}

export function snapshotFingerprint(record: BackupRecord): string {
	return `${record.path}\0${record.ts}\0${fnv1a(record.data)}`;
}

function runTransform(
	bytes: Binary,
	stream: CompressionStream | DecompressionStream,
): Promise<Binary> {
	return collectStreamToBinary(
		new Blob([bytes]).stream().pipeThrough(stream) as ReadableStream<Binary>,
	);
}

export async function encodeShard(payload: ShardPayload, compressed: boolean): Promise<Binary> {
	const raw = toBinary(
		JSON.stringify({ ...payload, records: encodeShardRecords(payload.records) }),
	);
	if (!compressed) return raw;
	if (!supportsGzip())
		throw new Error('Gzip CompressionStream is not supported in this runtime.');
	return runTransform(raw, new CompressionStream('gzip'));
}

function isSpliceOp(raw: unknown): raw is SpliceOp {
	return (
		Array.isArray(raw) &&
		raw.length === 3 &&
		typeof raw[0] === 'number' &&
		Number.isSafeInteger(raw[0]) &&
		typeof raw[1] === 'number' &&
		Number.isSafeInteger(raw[1]) &&
		typeof raw[2] === 'string'
	);
}

function parseEncodedEntry(raw: unknown): EncodedShardRecord | undefined {
	if (!isObject(raw)) return;
	const { chk, d, data, path, ts } = raw;
	if (typeof path !== 'string' || !path) return;
	if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) return;
	const normalizedPath = path.normalize('NFC');
	if (typeof data === 'string') return { data, path: normalizedPath, ts };
	if (typeof chk === 'string' && chk && Array.isArray(d) && d.every(isSpliceOp))
		return { chk, d, path: normalizedPath, ts };
}

export async function decodeShard(bytes: Binary, compressed: boolean): Promise<ShardPayload> {
	const raw = compressed
		? typeof DecompressionStream === 'function'
			? await runTransform(bytes, new DecompressionStream('gzip'))
			: (() => {
					throw new TypeError(
						'Gzip DecompressionStream is not supported in this runtime.',
					);
				})()
		: bytes;
	const parsed: unknown = JSON.parse(binaryToText(raw));
	if (!isObject(parsed)) throw new Error('Invalid shard payload: expected object.');
	const { day, deviceId, records: rawRecords, seq, v } = parsed;
	if (v !== SHARD_SCHEMA_VERSION)
		throw new Error(`Unsupported shard schema version: ${String(v)}.`);
	if (typeof day !== 'string' || typeof deviceId !== 'string')
		throw new TypeError('Invalid shard metadata: missing day or deviceId.');
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)
		throw new Error('Invalid shard metadata: invalid seq.');
	if (!Array.isArray(rawRecords))
		throw new TypeError('Invalid shard payload: records must be an array.');

	const encodedEntries = rawRecords.map((entry) => {
		const validated = parseEncodedEntry(entry);
		if (!validated) throw new Error('Invalid backup record entry inside shard.');
		return validated;
	});
	return {
		day,
		deviceId,
		records: decodeShardRecords(encodedEntries),
		seq,
		v: SHARD_SCHEMA_VERSION,
	};
}
