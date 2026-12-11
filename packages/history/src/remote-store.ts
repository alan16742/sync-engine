import { decodeShard, encodeShard, formatShardName, parseShardName } from '@/codec';
import { prefixWrapper } from '@hesprs/sync-engine-sdk';
import { getStatus } from '@repo/shared/error';
import { basename, isSub, recursiveKeys } from '@repo/shared/path';
import type { ParsedShardName, ShardPayload } from '@/types';
import type { FileStat, Fs, Stat } from '@hesprs/sync-engine-sdk';

export type RemoteShardEntry = { parsed: ParsedShardName; stat: FileStat };

export type ListShardsResult = { dirExists: boolean; shards: Array<RemoteShardEntry> };

const MAX_BATCH_SHARDS = 4;
const MAX_BATCH_COMPRESSED_BYTES = 2 * 1024 * 1024;

export function buildDownloadBatches(
	shards: Array<RemoteShardEntry>,
): Array<Array<RemoteShardEntry>> {
	const batches: Array<Array<RemoteShardEntry>> = [];
	let current: Array<RemoteShardEntry> = [];
	let currentBytes = 0;

	for (const entry of shards) {
		const size = Math.max(0, entry.stat.size);
		if (
			current.length > 0 &&
			(current.length >= MAX_BATCH_SHARDS || currentBytes + size > MAX_BATCH_COMPRESSED_BYTES)
		) {
			batches.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push(entry);
		currentBytes += size;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

function isNotFoundError(error: unknown): boolean {
	if (getStatus(error) === 404) return true;
	if (
		error &&
		typeof error === 'object' &&
		'tags' in error &&
		Array.isArray((error as { tags?: unknown }).tags) &&
		(error as { tags: Array<unknown> }).tags.includes('not_found')
	)
		return true;
	return error instanceof Error && error.message.includes('Cannot find existing anchor');
}

function extractShards(stats: Array<Stat>, parentPrefix?: string): Array<RemoteShardEntry> {
	const shards: Array<RemoteShardEntry> = [];
	for (const stat of stats) {
		if (stat.isDir) continue;
		if (parentPrefix && !isSub(parentPrefix, stat.key, false)) continue;
		const parsed = parseShardName(basename(stat.key));
		if (parsed) shards.push({ parsed, stat });
	}
	return shards;
}

/**
 * Cloud shard storage operating through the unwrapped `remoteFs` pipeline (`prefixWrapper` over
 * `unwrapHistoryFilter(remoteFs)`), transparently inheriting backend prefixing, `Encryption`,
 * `Asymmetric Storage`, rate limiting, and batch delete optimizations.
 */
export default class RemoteHistoryStore {
	private readonly scopedFs: Fs;

	constructor(private readonly options: { asymmetric?: boolean; fs: Fs; remoteDir: string }) {
		this.scopedFs = prefixWrapper(options.fs, options.remoteDir);
	}

	async listShards(): Promise<ListShardsResult> {
		const { asymmetric, fs, remoteDir } = this.options;
		if (asymmetric) {
			const stats = await fs.list('/', ({ current }) =>
				isSub(remoteDir, current, true) ? 'include' : 'exclude',
			);
			const dirExists = stats.some((stat) => isSub(remoteDir, stat.key, true));
			return { dirExists, shards: extractShards(stats, remoteDir) };
		}
		try {
			const stats = await this.scopedFs.list('/', () => 'include');
			return { dirExists: true, shards: extractShards(stats) };
		} catch (error) {
			if (isNotFoundError(error)) return { dirExists: false, shards: [] };
			throw error;
		}
	}

	async ensureDir(): Promise<void> {
		const { fs, remoteDir } = this.options;
		for (const dir of recursiveKeys(remoteDir)) {
			let exists = false;
			try {
				exists = await fs.exists(dir);
			} catch (error) {
				if (!isNotFoundError(error)) throw error;
			}
			if (!exists) await fs.mkdir(dir, { isDir: true, key: dir, meta: () => ({}) }, true);
		}
	}

	async readShard(entry: RemoteShardEntry): Promise<ShardPayload> {
		const bytes = await this.scopedFs.read(entry.parsed.filename, entry.stat);
		return decodeShard(bytes, entry.parsed.compressed);
	}

	async writeShard(
		payload: ShardPayload,
		compressed: boolean,
	): Promise<{ filename: string; key: string; uid: string }> {
		const filename = formatShardName({
			compressed,
			day: payload.day,
			deviceId: payload.deviceId,
			seq: payload.seq,
		});
		const bytes = await encodeShard(payload, compressed);
		const now = Date.now();
		const uid = await this.scopedFs.write(filename, bytes, {
			isDir: false,
			key: filename,
			meta: () => ({ mtime: String(now) }),
			mtime: now,
			size: bytes.byteLength,
			uid: '',
		});
		return { filename, key: `${this.options.remoteDir}${filename}`, uid };
	}

	async deleteShards(
		entries: Array<RemoteShardEntry>,
		onError?: (entry: RemoteShardEntry, error: unknown) => void,
	): Promise<Array<RemoteShardEntry>> {
		const deleted: Array<RemoteShardEntry> = [];
		await Promise.all(
			entries.map(async (entry) => {
				try {
					await this.scopedFs.delete(entry.parsed.filename);
					deleted.push(entry);
				} catch (error) {
					onError?.(entry, error);
				}
			}),
		);
		return deleted;
	}

	async clearAll(): Promise<number> {
		const { shards } = await this.listShards();
		if (shards.length === 0) return 0;
		return (await this.deleteShards(shards)).length;
	}
}
