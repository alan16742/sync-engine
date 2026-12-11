import {
	generateDeviceId,
	isDayExpired,
	MS_PER_DAY,
	SHARD_SCHEMA_VERSION,
	snapshotFingerprint,
	supportsGzip,
	toUtcDay,
} from '@/codec';
import { planShardUploads } from '@/merge';
import RemoteHistoryStore, { buildDownloadBatches } from '@/remote-store';
import { unwrapHistoryFilter } from '@/wrapper';
import { toError } from '@repo/shared/error';
import type ObsidianBackupAdapter from '@/obsidian-backup';
import type { RemoteShardEntry } from '@/remote-store';
import type {
	BackupRecord,
	HistoryMetaState,
	HistorySettings,
	HistorySyncMode,
	HistorySyncSummary,
} from '@/types';
import type {
	Dispatch,
	Events,
	Fs,
	IndexedDBDatabase,
	StoreOperation,
} from '@hesprs/sync-engine-sdk';

export type HistoryMetaStoreSchema = {
	'history-meta': HistoryMetaState;
	[key: `history-known-${string}`]: number;
};

export type HistoryIndexedDB = IndexedDBDatabase<HistoryMetaStoreSchema, Record<string, never>>;

export type CoordinatorContext = {
	createRemoteFs: (newInstance?: boolean) => Fs | Error;
	dispatch: Dispatch<Events>;
	getNamespace: (localFs?: Fs, remoteFs?: Fs) => string | Error;
	indexedDB: HistoryIndexedDB;
	isDisposed: () => boolean;
	isSyncing: () => boolean;
	settings: { asymmetricStorage?: boolean };
};

function createEmptySummary(skippedReason?: string): HistorySyncSummary {
	return {
		corruptedShards: 0,
		downloadedShards: 0,
		localChangedPaths: 0,
		localInsertedRecords: 0,
		prunedShards: 0,
		skippedReason,
		uploadedRecords: 0,
		uploadedShards: 0,
	};
}

function createInitialMeta(): HistoryMetaState {
	return {
		deviceId: generateDeviceId(),
		lastPruneAt: 0,
		lastScannedPk: 0,
		lastSyncAt: 0,
		syncedShards: {},
	};
}

function createFreshRemoteFs(ctx: CoordinatorContext): Fs | Error {
	const fresh = ctx.createRemoteFs(true);
	// Sync Engine < 3.5 uses createRemoteFs(remoteFs?: string) without a boolean newInstance parameter.
	return fresh instanceof Error && fresh.message.includes('true') ? ctx.createRemoteFs() : fresh;
}

export default class HistorySyncCoordinator {
	private activeRun?: Promise<HistorySyncSummary>;

	constructor(
		private readonly ctx: CoordinatorContext,
		private readonly adapter: ObsidianBackupAdapter,
		private readonly getSettings: () => HistorySettings,
	) {}

	private prepareEnv(settings: HistorySettings) {
		const { ctx } = this;
		const remoteFs = createFreshRemoteFs(ctx);
		if (remoteFs instanceof Error) return remoteFs;
		const namespace = ctx.getNamespace(undefined, remoteFs);
		if (namespace instanceof Error) return namespace;
		return {
			knownStore: ctx.indexedDB.getStore(`history-known-${namespace}`),
			metaStore: ctx.indexedDB.getStore('history-meta'),
			namespace,
			remoteStore: new RemoteHistoryStore({
				asymmetric: Boolean(ctx.settings.asymmetricStorage),
				fs: unwrapHistoryFilter(remoteFs),
				remoteDir: settings.remoteDir,
			}),
		};
	}

	sync({
		force = false,
		mode = 'incremental',
		nowMs = Date.now(),
	}: {
		force?: boolean;
		mode?: HistorySyncMode;
		nowMs?: number;
	} = {}): Promise<HistorySyncSummary> {
		if (this.activeRun && !force)
			return Promise.resolve(createEmptySummary('History sync already in progress.'));
		const next = (this.activeRun?.catch(() => {}) ?? Promise.resolve()).then(() =>
			this.executeSync({ force, mode, nowMs }),
		);
		const tracked = next.finally(() => {
			if (this.activeRun === tracked) this.activeRun = undefined;
		});
		return (this.activeRun = tracked);
	}

	async clearCloudHistory(): Promise<number> {
		if (this.activeRun) await this.activeRun.catch(() => {});
		const env = this.prepareEnv(this.getSettings());
		if (env instanceof Error) throw env;
		const { knownStore, metaStore, namespace, remoteStore } = env;

		const deleted = await remoteStore.clearAll();
		const existing = (await metaStore.get(namespace)) ?? createInitialMeta();
		await metaStore.set(namespace, { ...createInitialMeta(), deviceId: existing.deviceId });
		await knownStore.clear();
		this.ctx.dispatch('logGeneral', `Cleared ${deleted} cloud file history shard(s).`);
		return deleted;
	}

	private async executeSync({
		force,
		mode,
		nowMs,
	}: {
		force: boolean;
		mode: HistorySyncMode;
		nowMs: number;
	}): Promise<HistorySyncSummary> {
		const { adapter, ctx } = this;
		const settings = this.getSettings();
		if (ctx.isDisposed()) return createEmptySummary('Plugin is disposed.');
		if (!settings.enabled && !force)
			return createEmptySummary('File history sync is disabled.');
		if (!force && ctx.isSyncing()) return createEmptySummary('Vault sync is currently active.');

		const status = adapter.getStatus();
		if (!status.available) {
			const reason = status.reason ?? 'Obsidian File Recovery is unavailable.';
			if (force) throw new Error(reason);
			ctx.dispatch('logGeneral', `History sync skipped: ${reason}`);
			return createEmptySummary(reason);
		}

		const env = this.prepareEnv(settings);
		if (env instanceof Error) {
			if (force) throw env;
			ctx.dispatch('logGeneral', `History sync skipped: ${env.message}`);
			return createEmptySummary(env.message);
		}
		const { knownStore, metaStore, namespace, remoteStore } = env;
		const meta: HistoryMetaState = (await metaStore.get(namespace)) ?? createInitialMeta();

		const minGapMs = status.intervalMinutes * 60_000;
		if (
			mode === 'incremental' &&
			!force &&
			minGapMs > 0 &&
			meta.lastSyncAt > 0 &&
			nowMs - meta.lastSyncAt < minGapMs
		)
			return createEmptySummary('Skipped by intervalMinutes throttle.');

		const { cloudRetentionDays } = settings;
		const localKeepDays = status.keepDays;
		const summary = createEmptySummary();
		const localCutoffMs = nowMs - localKeepDays * MS_PER_DAY;
		const cloudCutoffMs = nowMs - cloudRetentionDays * MS_PER_DAY;

		// Step 1: List remote shards and prune only shards expired past cloudRetentionDays.
		const { dirExists, shards } = await remoteStore.listShards();
		const expired: Array<RemoteShardEntry> = [];
		const activeShards: Array<RemoteShardEntry> = [];
		const activeNames = new Set<string>();
		for (const shard of shards)
			if (isDayExpired(shard.parsed.day, cloudRetentionDays, nowMs)) expired.push(shard);
			else {
				activeShards.push(shard);
				activeNames.add(shard.parsed.filename);
			}

		if (expired.length > 0) {
			const deleted = await remoteStore.deleteShards(expired, (entry, error) => {
				ctx.dispatch(
					'errorGeneral',
					new Error(
						`Failed to prune expired history shard "${entry.parsed.filename}": ${toError(error).message}`,
					),
				);
			});
			for (const { parsed } of deleted) {
				delete meta.syncedShards[parsed.filename];
				summary.prunedShards++;
			}
			await metaStore.set(namespace, meta);
		}
		for (const cachedName of Object.keys(meta.syncedShards))
			if (!activeNames.has(cachedName)) delete meta.syncedShards[cachedName];
		if (meta.openShard && isDayExpired(meta.openShard.day, cloudRetentionDays, nowMs))
			meta.openShard = undefined;

		// Step 2: Only download shards within Obsidian's local keepDays window; older cloud shards stay archived and download on demand if local keepDays increases.
		const localWindowShards = activeShards.filter(
			({ parsed }) => !isDayExpired(parsed.day, localKeepDays, nowMs),
		);
		const toDownload =
			mode === 'rebuild'
				? localWindowShards
				: localWindowShards.filter(
						({ parsed, stat }) => meta.syncedShards[parsed.filename] !== stat.uid,
					);

		for (const batch of buildDownloadBatches(toDownload)) {
			if (ctx.isDisposed()) break;
			const decodedBatch = await Promise.all(
				batch.map(async (entry) => {
					try {
						return { entry, payload: await remoteStore.readShard(entry) };
					} catch (error) {
						summary.corruptedShards++;
						ctx.dispatch(
							'errorGeneral',
							new Error(
								`Skipped unreadable history shard "${entry.parsed.filename}": ${toError(error).message}`,
							),
						);
					}
				}),
			);

			const validItems = decodedBatch.filter((item) => item !== undefined);
			if (validItems.length === 0) continue;

			const incomingByPath = new Map<string, Array<BackupRecord>>();
			const knownOps: Array<StoreOperation<number>> = [];
			for (const { payload } of validItems)
				for (const record of payload.records) {
					if (record.ts <= localCutoffMs) continue;
					knownOps.push({
						key: snapshotFingerprint(record),
						type: 'set',
						value: record.ts,
					});
					const list = incomingByPath.get(record.path);
					if (list) list.push(record);
					else incomingByPath.set(record.path, [record]);
				}

			// Commit 1: Write merged records into Obsidian's backups store and refresh tsCache.
			const applied = await adapter.applyIncomingByPath({
				cutoffMs: localCutoffMs,
				incomingByPath,
				nowMs,
			});
			summary.localChangedPaths += applied.changedPaths;
			summary.localInsertedRecords += applied.insertedRecords;

			// Commit 2: Record downloaded snapshot fingerprints so Step 3 will not re-upload them.
			if (knownOps.length > 0) await knownStore.batch(knownOps);

			// Commit 3 (last): Mark remote shards as synced only after backups and knownStore succeeded.
			for (const { entry } of validItems)
				meta.syncedShards[entry.parsed.filename] = entry.stat.uid;
			summary.downloadedShards += validItems.length;
			await metaStore.set(namespace, meta);
		}

		if (ctx.isDisposed()) return summary;

		// Step 3: Incremental local scan (pk > lastScannedPk) and conflict-safe rolling shard upload.
		const scan = await adapter.scanNewRecords({
			cutoffMs: cloudCutoffMs,
			lastScannedAnchor: meta.lastScannedAnchor,
			lastScannedPk: meta.lastScannedPk,
		});

		const newLocalRecords: Array<{ fp: string; record: BackupRecord }> = [];
		if (scan.entries.length > 0) {
			const candidates = scan.entries.map(({ record }) => ({
				fp: snapshotFingerprint(record),
				record,
			}));
			const lookupResults = await knownStore.batch(
				candidates.map(({ fp }) => ({ key: fp, type: 'get' as const })),
			);
			const seen = new Set<string>();
			for (let i = 0; i < candidates.length; i++) {
				const candidate = candidates[i];
				if (lookupResults[i]?.value !== undefined || seen.has(candidate.fp)) continue;
				seen.add(candidate.fp);
				newLocalRecords.push(candidate);
			}
		}

		if (newLocalRecords.length > 0) {
			if (!dirExists) await remoteStore.ensureDir();
			this.guardOpenShardConflict(meta, activeShards);

			const recordsByDay = new Map<string, Array<BackupRecord>>();
			for (const { record } of newLocalRecords) {
				const day = toUtcDay(record.ts);
				const list = recordsByDay.get(day);
				if (list) list.push(record);
				else recordsByDay.set(day, [record]);
			}

			const today = toUtcDay(nowMs);
			const compressed = supportsGzip();
			for (const day of [...recordsByDay.keys()].sort()) {
				const dayRecords = recordsByDay.get(day);
				if (!dayRecords) continue;
				let maxRemoteSeq = -1;
				for (const { parsed } of activeShards)
					if (parsed.day === day && parsed.deviceId === meta.deviceId)
						maxRemoteSeq = Math.max(maxRemoteSeq, parsed.seq);

				const { nextOpenShard, uploads } = planShardUploads({
					day,
					deviceId: meta.deviceId,
					maxRemoteSeq,
					newRecords: dayRecords,
					openShard: meta.openShard?.day === day ? meta.openShard : undefined,
				});

				let lastUploaded: { filename: string; uid: string } | undefined;
				for (const upload of uploads) {
					const written = await remoteStore.writeShard(
						{
							day: upload.day,
							deviceId: upload.deviceId,
							records: upload.records,
							seq: upload.seq,
							v: SHARD_SCHEMA_VERSION,
						},
						compressed,
					);
					meta.syncedShards[written.filename] = written.uid;
					lastUploaded = written;
					summary.uploadedShards++;
				}

				if (day === today)
					meta.openShard =
						nextOpenShard && lastUploaded
							? {
									...nextOpenShard,
									filename: lastUploaded.filename,
									remoteUid: lastUploaded.uid,
								}
							: undefined;
			}

			await knownStore.batch(
				newLocalRecords.map(({ fp, record }) => ({
					key: fp,
					type: 'set' as const,
					value: record.ts,
				})),
			);
			summary.uploadedRecords = newLocalRecords.length;
		}

		// Advance scan cursor only after uploads succeeded.
		meta.lastScannedPk = scan.maxLocalPk;
		meta.lastScannedAnchor = scan.nextAnchor;
		meta.lastSyncAt = nowMs;

		// Periodically prune expired fingerprints from history-known store (at most once per 24 h).
		if (nowMs - meta.lastPruneAt >= MS_PER_DAY) {
			const expiredOps: Array<StoreOperation<number>> = [];
			for (const [key, ts] of await knownStore.entries())
				if (ts <= cloudCutoffMs) expiredOps.push({ key, type: 'delete' });
			if (expiredOps.length > 0) await knownStore.batch(expiredOps);
			meta.lastPruneAt = nowMs;
		}

		await metaStore.set(namespace, meta);
		ctx.dispatch(
			'logGeneral',
			`History sync (${mode}) finished: downloaded ${summary.downloadedShards} shard(s), updated ${summary.localChangedPaths} path(s), uploaded ${summary.uploadedRecords} snapshot(s) in ${summary.uploadedShards} shard(s), pruned ${summary.prunedShards} shard(s).`,
		);
		return summary;
	}

	private guardOpenShardConflict(
		meta: HistoryMetaState,
		activeShards: Array<RemoteShardEntry>,
	): void {
		const { openShard } = meta;
		if (!openShard) return;
		const remoteMatch = activeShards.find(
			({ parsed }) =>
				parsed.filename === openShard.filename ||
				(parsed.day === openShard.day &&
					parsed.deviceId === meta.deviceId &&
					parsed.seq === openShard.seq),
		);
		if (remoteMatch && remoteMatch.stat.uid === openShard.remoteUid) return;
		// Remote shard changed unexpectedly (e.g. cloned IndexedDB sharing deviceId): rotate identity instead of overwriting.
		this.ctx.dispatch(
			'logGeneral',
			'Detected remote open-shard version mismatch; rotating history device ID to prevent overwrite.',
		);
		meta.deviceId = generateDeviceId();
		meta.openShard = undefined;
	}
}
