import type { Snippet, TranslationResource } from '@hesprs/sync-engine-sdk';

export type HistoryTranslations = {
	history: string;
	historyDisabledWarning: string;
	historyEnable: string;
	historyEnableDescription: string;
	historyAutoSync: string;
	historyAutoSyncDescription: string;
	historyCloudRetentionDays: string;
	historyCloudRetentionDaysDescription: string;
	historyRemoteDir: string;
	historyRemoteDirDescription: string;
	historyActions: string;
	historyActionsDescription: string;
	historySyncNow: string;
	historyRebuildLocal: string;
	historyViewSnapshots: string;
	historyClearCloud: string;
	historyClearCloudTitle: string;
	historyClearCloudConfirmMessage: string;
	historyClearCloudConfirmButton: string;
	historyCommandSync: string;
	historyCommandRebuild: string;
	historyCommandOpen: string;
	historyNoticeRecoveryDisabled: string;
	historyNoticeSyncDone: Snippet<{ downloaded: number; uploaded: number }>;
	historyNoticeRebuildDone: Snippet<{ downloaded: number; paths: number }>;
	historyNoticeCleared: Snippet<number>;
	historyNoticeFailed: Snippet<string>;
};

export const en = {
	history: 'File history',
	historyActions: 'History actions',
	historyActionsDescription:
		'Manually sync snapshots, rebuild local File recovery records from the cloud, or clear cloud shards.',
	historyAutoSync: 'Auto-sync after vault sync',
	historyAutoSyncDescription:
		'Automatically sync File recovery snapshots after each completed vault sync, throttled by Obsidian File recovery snapshot interval.',
	historyClearCloud: 'Clear cloud history',
	historyClearCloudConfirmButton: 'Clear cloud history',
	historyClearCloudConfirmMessage:
		'This permanently deletes all history shards stored on your remote backend and resets cloud sync metadata. Local Obsidian File recovery snapshots on this device will not be deleted.',
	historyClearCloudTitle: 'Clear cloud file history?',
	historyCloudRetentionDays: 'Cloud retention (days)',
	historyCloudRetentionDaysDescription:
		'How long to keep history shards in the cloud. Does not modify Obsidian built-in File recovery settings; each device only downloads shards within its own local File recovery history length.',
	historyCommandOpen: 'Open file history',
	historyCommandRebuild: 'Rebuild local file history from cloud',
	historyCommandSync: 'Sync file history now',
	historyDisabledWarning:
		'Obsidian core plugin "File recovery" is currently disabled. Enable it in Obsidian settings to capture, sync, and view snapshots.',
	historyEnable: 'Enable file history sync',
	historyEnableDescription:
		"Synchronize Obsidian's built-in File recovery snapshots across devices through your remote backend.",
	historyNoticeCleared: (count: number) => `Cleared ${count} cloud history shard(s).`,
	historyNoticeFailed: (message: string) => `File history operation failed: ${message}`,
	historyNoticeRebuildDone: ({ downloaded, paths }: { downloaded: number; paths: number }) =>
		`Rebuilt local file history: downloaded ${downloaded} shard(s), updated ${paths} file(s).`,
	historyNoticeRecoveryDisabled: 'Please enable Obsidian core plugin "File recovery" first.',
	historyNoticeSyncDone: ({ downloaded, uploaded }: { downloaded: number; uploaded: number }) =>
		`File history synced: downloaded ${downloaded} shard(s), uploaded ${uploaded} snapshot(s).`,
	historyRebuildLocal: 'Rebuild from cloud',
	historyRemoteDir: 'Remote history directory',
	historyRemoteDirDescription:
		'Directory inside your remote vault root used to store history shards (isolated from normal vault sync and inheriting Encryption and Asymmetric Storage).',
	historySyncNow: 'Sync now',
	historyViewSnapshots: 'View file snapshots',
} satisfies HistoryTranslations & TranslationResource;

export const zh = {
	history: '文件历史',
	historyActions: '历史操作',
	historyActionsDescription: '手动同步快照、从云端重建本地文件恢复记录，或清空云端分片。',
	historyAutoSync: '库同步后自动同步历史',
	historyAutoSyncDescription:
		'每次常规同步完成后自动同步文件恢复快照，节流间隔遵循 Obsidian 自带「文件恢复」的快照生成间隔。',
	historyClearCloud: '清空云端历史',
	historyClearCloudConfirmButton: '确认清空云端历史',
	historyClearCloudConfirmMessage:
		'此操作将永久删除远端存储中的所有历史分片并重置云端同步元数据，不会删除当前设备本地的 Obsidian 文件恢复快照。',
	historyClearCloudTitle: '确定清空云端文件历史？',
	historyCloudRetentionDays: '云端历史保留天数（天）',
	historyCloudRetentionDaysDescription:
		'仅控制云端历史分片的保留时长，不会修改 Obsidian 自带「文件恢复」设置；各设备仅按本机文件恢复的保留天数按需下载。',
	historyCommandOpen: '打开文件历史',
	historyCommandRebuild: '从云端重建本地文件历史',
	historyCommandSync: '立即同步文件历史',
	historyDisabledWarning:
		'Obsidian 核心插件「文件恢复」当前未启用。请在 Obsidian 设置中启用后再进行快照同步与查看。',
	historyEnable: '启用文件历史同步',
	historyEnableDescription: '通过当前远端后端在多端同步 Obsidian 自带的文件恢复快照。',
	historyNoticeCleared: (count: number) => `已清空 ${count} 个云端历史分片。`,
	historyNoticeFailed: (message: string) => `文件历史操作失败：${message}`,
	historyNoticeRebuildDone: ({ downloaded, paths }: { downloaded: number; paths: number }) =>
		`已从云端重建本地文件历史：下载 ${downloaded} 个分片，更新 ${paths} 个文件。`,
	historyNoticeRecoveryDisabled: '请先在 Obsidian 设置中启用核心插件「文件恢复」。',
	historyNoticeSyncDone: ({ downloaded, uploaded }: { downloaded: number; uploaded: number }) =>
		`文件历史已同步：下载 ${downloaded} 个分片，上传 ${uploaded} 条快照。`,
	historyRebuildLocal: '从云端重建',
	historyRemoteDir: '云端历史目录',
	historyRemoteDirDescription:
		'位于远端库根目录下的独立历史目录，与常规笔记同步隔离，并自动复用 Encryption 与非对称存储。',
	historySyncNow: '立即同步',
	historyViewSnapshots: '查看文件快照',
} satisfies HistoryTranslations & TranslationResource;

export const zhTW = {
	history: '檔案歷史',
	historyActions: '歷史操作',
	historyActionsDescription: '手動同步快照、從雲端重建本機檔案恢復記錄，或清空雲端分片。',
	historyAutoSync: '庫同步後自動同步歷史',
	historyAutoSyncDescription:
		'每次常規同步完成後自動同步檔案恢復快照，節流間隔遵循 Obsidian 內建「檔案恢復」的快照生成間隔。',
	historyClearCloud: '清空雲端歷史',
	historyClearCloudConfirmButton: '確認清空雲端歷史',
	historyClearCloudConfirmMessage:
		'此操作將永久刪除遠端儲存中的所有歷史分片並重設雲端同步中繼資料，不會刪除目前裝置本機的 Obsidian 檔案恢復快照。',
	historyClearCloudTitle: '確定清空雲端檔案歷史？',
	historyCloudRetentionDays: '雲端歷史保留天數（天）',
	historyCloudRetentionDaysDescription:
		'僅控制雲端歷史分片的保留時長，不會修改 Obsidian 內建「檔案恢復」設定；各裝置僅依本機檔案恢復的保留天數按需下載。',
	historyCommandOpen: '開啟檔案歷史',
	historyCommandRebuild: '從雲端重建本機檔案歷史',
	historyCommandSync: '立即同步檔案歷史',
	historyDisabledWarning:
		'Obsidian 核心外掛「檔案恢復」目前未啟用。請在 Obsidian 設定中啟用後再進行快照同步與檢視。',
	historyEnable: '啟用檔案歷史同步',
	historyEnableDescription: '透過目前的遠端後端在多端同步 Obsidian 內建的檔案恢復快照。',
	historyNoticeCleared: (count: number) => `已清空 ${count} 個雲端歷史分片。`,
	historyNoticeFailed: (message: string) => `檔案歷史操作失敗：${message}`,
	historyNoticeRebuildDone: ({ downloaded, paths }: { downloaded: number; paths: number }) =>
		`已從雲端重建本機檔案歷史：下載 ${downloaded} 個分片，更新 ${paths} 個檔案。`,
	historyNoticeRecoveryDisabled: '請先在 Obsidian 設定中啟用核心外掛「檔案恢復」。',
	historyNoticeSyncDone: ({ downloaded, uploaded }: { downloaded: number; uploaded: number }) =>
		`檔案歷史已同步：下載 ${downloaded} 個分片，上傳 ${uploaded} 筆快照。`,
	historyRebuildLocal: '從雲端重建',
	historyRemoteDir: '雲端歷史目錄',
	historyRemoteDirDescription:
		'位於遠端庫根目錄下的獨立歷史目錄，與常規筆記同步隔離，並自動複用 Encryption 與非對稱儲存。',
	historySyncNow: '立即同步',
	historyViewSnapshots: '檢視檔案快照',
} satisfies HistoryTranslations & TranslationResource;
