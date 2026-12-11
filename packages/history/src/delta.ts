import Onp from '@/onp';
import { fnv1a } from '@repo/shared/crypto';
import type { BackupRecord, EncodedShardRecord, SpliceOp } from '@/types';

const MAX_SPLICE_INSERT_CHARS = 512;
const MAX_ONP_P = 512;
const DELTA_SAVINGS_RATIO = 0.85;

function findCommonPrefix(a: string, b: string): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

function findCommonSuffix(a: string, b: string, prefixLen: number): number {
	const limit = Math.min(a.length - prefixLen, b.length - prefixLen);
	let i = 0;
	while (i < limit && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++;
	return i;
}

function splitLines(text: string): Array<string> {
	if (!text) return [];
	const lines: Array<string> = [];
	let start = 0;
	while (start < text.length) {
		const nl = text.indexOf('\n', start);
		if (nl === -1) {
			lines.push(text.slice(start));
			break;
		}
		lines.push(text.slice(start, nl + 1));
		start = nl + 1;
	}
	return lines;
}

function computeLineSplices(
	prevMid: string,
	nextMid: string,
	baseOffset: number,
): Array<SpliceOp> | undefined {
	const oldLines = splitLines(prevMid);
	const newLines = splitLines(nextMid);
	const hunks = new Onp(oldLines, newLines).compose(MAX_ONP_P);
	if (!hunks) return;

	const offsets = new Int32Array(oldLines.length + 1);
	offsets[0] = baseOffset;
	for (let i = 0; i < oldLines.length; i++) offsets[i + 1] = offsets[i] + oldLines[i].length;

	return hunks.map(({ file1: [oldStart, oldLen], file2: [newStart, newLen] }) => {
		const pos = offsets[oldStart];
		const del = offsets[oldStart + oldLen] - pos;
		const ins = newLen > 0 ? newLines.slice(newStart, newStart + newLen).join('') : '';
		return [pos, del, ins];
	});
}

/**
 * Encodes one record against the previous snapshot of the same path inside the same shard. Uses a
 * fast prefix/suffix splice for localized edits and bounded line-level ONP hunks for multi-region
 * edits, falling back to full text whenever delta savings are insufficient.
 */
export function encodeRecordEntry(record: BackupRecord, prevData?: string): EncodedShardRecord {
	const full: EncodedShardRecord = { data: record.data, path: record.path, ts: record.ts };
	if (prevData === undefined || record.data.length === 0) return full;

	const prefixLen = findCommonPrefix(prevData, record.data);
	const suffixLen = findCommonSuffix(prevData, record.data, prefixLen);
	const prevMidEnd = prevData.length - suffixLen;
	const nextMidEnd = record.data.length - suffixLen;
	const insText = record.data.slice(prefixLen, nextMidEnd);
	const chk = fnv1a(record.data);

	let best: EncodedShardRecord = {
		chk,
		d: [[prefixLen, prevMidEnd - prefixLen, insText]],
		path: record.path,
		ts: record.ts,
	};
	let bestLen = JSON.stringify(best).length;

	if (insText.length > MAX_SPLICE_INSERT_CHARS) {
		const lineSplices = computeLineSplices(
			prevData.slice(prefixLen, prevMidEnd),
			insText,
			prefixLen,
		);
		if (lineSplices) {
			const candidate: EncodedShardRecord = {
				chk,
				d: lineSplices,
				path: record.path,
				ts: record.ts,
			};
			const candidateLen = JSON.stringify(candidate).length;
			if (candidateLen < bestLen) {
				best = candidate;
				bestLen = candidateLen;
			}
		}
	}

	return bestLen < JSON.stringify(full).length * DELTA_SAVINGS_RATIO ? best : full;
}

export function encodeShardRecords(records: Array<BackupRecord>): Array<EncodedShardRecord> {
	const prevByPath = new Map<string, string>();
	return records.map((record) => {
		const entry = encodeRecordEntry(record, prevByPath.get(record.path));
		prevByPath.set(record.path, record.data);
		return entry;
	});
}

export function decodeShardRecords(entries: Array<EncodedShardRecord>): Array<BackupRecord> {
	const prevByPath = new Map<string, string>();
	const records: Array<BackupRecord> = [];

	for (const entry of entries) {
		if ('data' in entry) {
			prevByPath.set(entry.path, entry.data);
			records.push({ data: entry.data, path: entry.path, ts: entry.ts });
			continue;
		}
		const prev = prevByPath.get(entry.path);
		if (prev === undefined)
			throw new Error(
				`Delta entry for "${entry.path}" has no preceding base record in shard.`,
			);

		let cursor = 0;
		let out = '';
		for (const [pos, del, ins] of entry.d) {
			if (pos < cursor || del < 0 || pos + del > prev.length)
				throw new Error(`Invalid delta bounds for "${entry.path}".`);
			out += prev.slice(cursor, pos) + ins;
			cursor = pos + del;
		}
		const data = out + prev.slice(cursor);
		if (fnv1a(data) !== entry.chk)
			throw new Error(`Checksum mismatch while replaying delta for "${entry.path}".`);
		prevByPath.set(entry.path, data);
		records.push({ data, path: entry.path, ts: entry.ts });
	}
	return records;
}
