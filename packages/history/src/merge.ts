import { estimateEncodedBytes } from '@/codec';
import { encodeRecordEntry } from '@/delta';
import type { BackupRecord, OpenShardState } from '@/types';

export const MAX_SHARD_RECORDS = 400;
export const MAX_SHARD_RAW_BYTES = 2 * 1024 * 1024;

export type PathMergeResult =
	| { action: 'noop'; latestTs?: number; records: Array<BackupRecord> }
	| { action: 'append'; latestTs: number; records: Array<BackupRecord> }
	| { action: 'rewrite'; latestTs?: number; records: Array<BackupRecord> };

export type PlannedShardUpload = {
	budgetBytes: number;
	day: string;
	deviceId: string;
	rawBytes: number;
	records: Array<BackupRecord>;
	seq: number;
};

export function compareSamePathRecords(a: BackupRecord, b: BackupRecord): number {
	return a.ts === b.ts ? (a.data === b.data ? 0 : a.data < b.data ? -1 : 1) : a.ts - b.ts;
}

export function compareGlobalRecords(a: BackupRecord, b: BackupRecord): number {
	if (a.ts !== b.ts) return a.ts - b.ts;
	if (a.path !== b.path) return a.path < b.path ? -1 : 1;
	return a.data === b.data ? 0 : a.data < b.data ? -1 : 1;
}

/**
 * Deduplicates a sorted list of records for a single path: removes exact `(ts, data)` duplicates
 * and collapses consecutive identical `data` entries (keeping the earliest `ts`), eliminating
 * cross-device echo snapshots while preserving genuine `A -> B -> A` reverts.
 */
function dedupeSortedPathRecords(sorted: Array<BackupRecord>): Array<BackupRecord> {
	const result: Array<BackupRecord> = [];
	for (const record of sorted) if (result.at(-1)?.data !== record.data) result.push(record);
	return result;
}

function isLocalSequenceClean(local: Array<BackupRecord>, cutoffMs: number): boolean {
	for (let i = 0; i < local.length; i++) {
		const current = local[i];
		if (current.ts <= cutoffMs) return false;
		if (i > 0 && (local[i - 1].ts > current.ts || local[i - 1].data === current.data))
			return false;
	}
	return true;
}

function recordsEqual(a: Array<BackupRecord>, b: Array<BackupRecord>): boolean {
	return (
		a.length === b.length &&
		a.every(
			(item, i) => item.ts === b[i].ts && item.data === b[i].data && item.path === b[i].path,
		)
	);
}

/**
 * Merges incoming remote snapshots into a single path's existing local records. Uses an append-only
 * fast path when local records are clean and all incoming records are strictly newer than the last
 * local record, avoiding any IndexedDB deletes.
 */
export function mergePathRecords({
	cutoffMs,
	incoming,
	local,
}: {
	cutoffMs: number;
	incoming: Array<BackupRecord>;
	local: Array<BackupRecord>;
}): PathMergeResult {
	const cleanIncoming = dedupeSortedPathRecords(
		incoming.filter((record) => record.ts > cutoffMs).sort(compareSamePathRecords),
	);

	if (isLocalSequenceClean(local, cutoffMs)) {
		const lastLocal = local.at(-1);
		if (cleanIncoming.length === 0)
			return { action: 'noop', latestTs: lastLocal?.ts, records: local };
		if (!lastLocal) {
			const lastIncoming = cleanIncoming.at(-1);
			return lastIncoming
				? { action: 'append', latestTs: lastIncoming.ts, records: cleanIncoming }
				: { action: 'noop', records: local };
		}
		if (cleanIncoming[0].ts > lastLocal.ts) {
			const toAppend =
				cleanIncoming[0].data === lastLocal.data ? cleanIncoming.slice(1) : cleanIncoming;
			const lastAppended = toAppend.at(-1);
			return lastAppended
				? { action: 'append', latestTs: lastAppended.ts, records: toAppend }
				: { action: 'noop', latestTs: lastLocal.ts, records: local };
		}
	}

	const merged = dedupeSortedPathRecords(
		[...local.filter((record) => record.ts > cutoffMs), ...cleanIncoming].sort(
			compareSamePathRecords,
		),
	);
	const latestTs = merged.at(-1)?.ts;
	return recordsEqual(local, merged)
		? { action: 'noop', latestTs, records: merged }
		: { action: 'rewrite', latestTs, records: merged };
}

/**
 * Packs newly discovered local records for a single UTC day into delta-encoded rolling shards.
 * Charges shard capacity against the actual delta-encoded byte size and expands `budgetBytes` when
 * a shard starts with an oversized base document so subsequent compact deltas keep attaching to the
 * same shard instead of re-uploading a full base on every edit.
 */
export function planShardUploads({
	day,
	deviceId,
	maxBytes = MAX_SHARD_RAW_BYTES,
	maxRecords = MAX_SHARD_RECORDS,
	maxRemoteSeq,
	newRecords,
	openShard,
}: {
	day: string;
	deviceId: string;
	maxBytes?: number;
	maxRecords?: number;
	maxRemoteSeq: number;
	newRecords: Array<BackupRecord>;
	openShard?: OpenShardState;
}): { nextOpenShard?: OpenShardState; uploads: Array<PlannedShardUpload> } {
	if (newRecords.length === 0) return { nextOpenShard: openShard, uploads: [] };
	const sorted = [...newRecords].sort(compareGlobalRecords);
	const uploads: Array<PlannedShardUpload> = [];

	let current: PlannedShardUpload | undefined;
	let prevByPath = new Map<string, string>();
	let nextSeq = maxRemoteSeq + 1;

	if (
		openShard?.day === day &&
		openShard.records.length < maxRecords &&
		openShard.rawBytes < openShard.budgetBytes
	) {
		current = {
			budgetBytes: Math.max(maxBytes, openShard.budgetBytes),
			day,
			deviceId,
			rawBytes: openShard.rawBytes,
			records: [...openShard.records],
			seq: openShard.seq,
		};
		for (const existing of openShard.records) prevByPath.set(existing.path, existing.data);
		nextSeq = Math.max(nextSeq, openShard.seq + 1);
	}

	let dirtyCurrent = false;
	for (const record of sorted) {
		let encodedSize = estimateEncodedBytes(
			encodeRecordEntry(record, prevByPath.get(record.path)),
		);
		if (
			current &&
			current.records.length > 0 &&
			(current.records.length + 1 > maxRecords ||
				current.rawBytes + encodedSize > current.budgetBytes)
		) {
			if (dirtyCurrent) uploads.push(current);
			current = undefined;
			prevByPath = new Map<string, string>();
			encodedSize = estimateEncodedBytes(encodeRecordEntry(record));
		}

		if (!current) {
			// If a single base snapshot already exceeds maxBytes, reserve maxBytes of headroom for its subsequent compact deltas.
			const budgetBytes = encodedSize > maxBytes ? encodedSize + maxBytes : maxBytes;
			current = { budgetBytes, day, deviceId, rawBytes: 0, records: [], seq: nextSeq++ };
		}
		current.records.push(record);
		current.rawBytes += encodedSize;
		prevByPath.set(record.path, record.data);
		dirtyCurrent = true;
	}

	if (current && dirtyCurrent) uploads.push(current);

	const lastUpload = uploads.at(-1);
	const nextOpenShard =
		lastUpload &&
		lastUpload.records.length < maxRecords &&
		lastUpload.rawBytes < lastUpload.budgetBytes
			? {
					budgetBytes: lastUpload.budgetBytes,
					day: lastUpload.day,
					filename: '',
					rawBytes: lastUpload.rawBytes,
					records: lastUpload.records,
					remoteUid: '',
					seq: lastUpload.seq,
				}
			: undefined;

	return { nextOpenShard, uploads };
}
