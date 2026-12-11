export type BackupRecord = { data: string; path: string; ts: number };

export type StoredBackupEntry = { pk: number; record: BackupRecord };

export type SpliceOp = [pos: number, del: number, ins: string];

export type FullShardRecord = BackupRecord;

export type DeltaShardRecord = { chk: string; d: Array<SpliceOp>; path: string; ts: number };

export type EncodedShardRecord = DeltaShardRecord | FullShardRecord;

export type ShardPayload = {
	day: string;
	deviceId: string;
	records: Array<BackupRecord>;
	seq: number;
	v: 1;
};

export type ParsedShardName = {
	compressed: boolean;
	day: string;
	deviceId: string;
	filename: string;
	seq: number;
};

export type OpenShardState = {
	budgetBytes: number;
	day: string;
	filename: string;
	rawBytes: number;
	records: Array<BackupRecord>;
	remoteUid: string;
	seq: number;
};

export type ScannedAnchor = { path: string; pk: number; ts: number };

export type HistoryMetaState = {
	deviceId: string;
	lastPruneAt: number;
	lastScannedAnchor?: ScannedAnchor;
	lastScannedPk: number;
	lastSyncAt: number;
	openShard?: OpenShardState;
	syncedShards: Record<string, string>;
};

export type HistorySettings = {
	autoSync: boolean;
	cloudRetentionDays: number;
	enabled: boolean;
	remoteDir: string;
};

export type HistorySyncMode = 'incremental' | 'rebuild';

export type HistorySyncSummary = {
	corruptedShards: number;
	downloadedShards: number;
	localChangedPaths: number;
	localInsertedRecords: number;
	prunedShards: number;
	skippedReason?: string;
	uploadedRecords: number;
	uploadedShards: number;
};
