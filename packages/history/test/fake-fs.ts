import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { isSub } from '@repo/shared/path';
import type {
	Binary,
	FileStat,
	ListReporter,
	MaybePromise,
	RootFs,
	Stat,
} from '@hesprs/sync-engine-sdk';

type StoredFile = { bytes: Binary; mtime: number; uid: string };

function notFoundError(key: string): Error {
	return Object.assign(new Error(`Not found: ${key}`), { status: 404 });
}

/** Stateful in-memory RootFs built on SDK `testKit.fs` for multi-device history sync tests. */
export default function createMemoryFs(uid = 'in-memory-remote'): RootFs {
	const files = new Map<string, StoredFile>();
	const dirs = new Set<string>(['/']);
	let version = 0;

	const toFileStat = (key: string, entry: StoredFile): FileStat =>
		testKit.file(key, {
			meta: () => ({ mtime: String(entry.mtime) }),
			mtime: entry.mtime,
			size: entry.bytes.byteLength,
			uid: entry.uid,
		});

	return testKit.fs({
		control: {
			delete: (key: string) => {
				files.delete(key);
				dirs.delete(key);
			},
			exists: (key: string) => dirs.has(key) || files.has(key),
			list: async (key: string, reporter: ListReporter): Promise<Array<Stat>> => {
				if (!dirs.has(key)) throw notFoundError(key);
				const all: Array<Stat> = [
					...[...dirs]
						.filter((dir) => dir !== key && isSub(key, dir, false))
						.map((dir) => testKit.folder(dir)),
					...[...files.entries()]
						.filter(([fileKey]) => isSub(key, fileKey, false))
						.map(([fileKey, entry]) => toFileStat(fileKey, entry)),
				].sort((a, b) => a.key.localeCompare(b.key));

				const excludedDirs: Array<string> = [];
				const result: Array<Stat> = [];
				for (let i = 0; i < all.length; i++) {
					const stat = all[i];
					if (excludedDirs.some((dir) => isSub(dir, stat.key, false))) continue;
					const verdict = await reporter({
						completed: i + 1,
						current: stat.key,
						total: all.length,
					});
					if (verdict === 'exclude') {
						if (stat.isDir) excludedDirs.push(stat.key);
						continue;
					}
					result.push(stat);
				}
				return result;
			},
			mkdir: (key: string) => {
				dirs.add(key);
			},
			read: (key: string) => {
				const entry = files.get(key);
				if (!entry) throw notFoundError(key);
				return new Uint8Array(entry.bytes);
			},
			stat: (key: string) => {
				if (dirs.has(key)) return testKit.folder(key);
				const entry = files.get(key);
				if (!entry) throw notFoundError(key);
				return toFileStat(key, entry);
			},
			write: async (key: string, value: MaybePromise<Binary>, stat: FileStat) => {
				const resolved = await value;
				const nextUid = `v${++version}-${resolved.byteLength}`;
				files.set(key, {
					bytes: new Uint8Array(resolved),
					mtime: stat.mtime || Date.now(),
					uid: nextUid,
				});
				return nextUid;
			},
		},
		uid,
	}).fs;
}
