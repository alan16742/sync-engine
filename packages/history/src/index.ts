import { en, zh, zhTW } from '@/i18n';
import ObsidianBackupAdapter from '@/obsidian-backup';
import historySetting from '@/setting';
import HistorySyncCoordinator from '@/sync-engine';
import { DEFAULT_SETTINGS, validation } from '@/validation';
import { historyFilterWrapper } from '@/wrapper';
import { toError } from '@repo/shared/error';
import { Notice, TFile } from 'obsidian';
import type { HistoryTranslations } from '@/i18n';
import type { HistoryIndexedDB } from '@/sync-engine';
import type { HistorySettings } from '@/types';
import type {
	Context,
	Dispatch,
	Events,
	FsWrapperEntry,
	LabelDefinition,
	ObsidianLanguageCode,
	On,
	SelectFromContext,
	SettingEntry,
	Settings,
	Translate,
	TranslationResource,
} from '@hesprs/sync-engine-sdk';
import type { App, Command, Menu, TAbstractFile } from 'obsidian';

const FILTER_WRAPPER_PRIORITY = 19_500;
const SETTING_PRIORITY = 3055;
const SNAPSHOT_EXTENSIONS = new Set(['base', 'canvas', 'md']);

export default class History {
	private readonly cleanup: Array<() => void> = [];
	private readonly adapter: ObsidianBackupAdapter;
	private readonly coordinator: HistorySyncCoordinator;
	private disposed = false;
	readonly moduleSettings: HistorySettings = { ...DEFAULT_SETTINGS };

	constructor(
		private readonly ctx: SelectFromContext<{
			addCommand: (command: Command) => Command;
			app: App;
			createRemoteFs: Context['createRemoteFs'];
			dispatch: Dispatch<Events>;
			getNamespace: Context['getNamespace'];
			indexedDB: HistoryIndexedDB;
			isSyncing: () => boolean;
			matchLabel: () => LabelDefinition;
			on: On<Events>;
			registerI18n: (locale: ObsidianLanguageCode, resource: TranslationResource) => void;
			registerLocalFsWrapper: (entry: FsWrapperEntry) => () => void;
			registerRemoteFsWrapper: (entry: FsWrapperEntry) => () => void;
			registerSetting: (entry: SettingEntry) => () => void;
			removeCommand: Context['removeCommand'];
			saveSettings: () => Promise<void>;
			settings: Settings;
			translate: Translate<HistoryTranslations>;
		}>,
	) {
		ctx.registerI18n('en', en);
		ctx.registerI18n('zh', zh);
		ctx.registerI18n('zh-TW', zhTW);
		this.adapter = new ObsidianBackupAdapter(ctx.app);
		this.coordinator = new HistorySyncCoordinator(
			{ ...ctx, isDisposed: () => this.disposed },
			this.adapter,
			() => this.moduleSettings,
		);
	}

	readonly loadSettings = (data: Record<string, unknown>) => {
		for (const key of Object.keys(this.moduleSettings) as Array<keyof HistorySettings>) {
			const inData = data[key];
			if (inData === undefined) continue;
			const validated = validation[key](inData);
			if (validated !== undefined) this.moduleSettings[key] = validated as never;
		}
	};

	readonly start = () => {
		const {
			addCommand,
			app,
			dispatch,
			matchLabel,
			on,
			registerLocalFsWrapper,
			registerRemoteFsWrapper,
			registerSetting,
			removeCommand,
			saveSettings,
			translate,
		} = this.ctx;

		const getPrefix = () =>
			this.moduleSettings.enabled ? this.moduleSettings.remoteDir : undefined;

		const runWithNotice = async <T>(
			task: () => Promise<T>,
			formatNotice: (result: T) => string,
		) => {
			try {
				new Notice(formatNotice(await task()));
			} catch (error) {
				const err = toError(error);
				dispatch('errorGeneral', err);
				new Notice(translate('historyNoticeFailed', err.message));
			}
		};

		const runSyncNow = () =>
			runWithNotice(
				() => this.coordinator.sync({ force: true, mode: 'incremental' }),
				({ downloadedShards: downloaded, uploadedRecords: uploaded }) =>
					translate('historyNoticeSyncDone', { downloaded, uploaded }),
			);

		const runRebuild = () =>
			runWithNotice(
				() => this.coordinator.sync({ force: true, mode: 'rebuild' }),
				({ downloadedShards: downloaded, localChangedPaths: paths }) =>
					translate('historyNoticeRebuildDone', { downloaded, paths }),
			);

		const clearCloud = () =>
			runWithNotice(
				() => this.coordinator.clearCloudHistory(),
				(count) => translate('historyNoticeCleared', count),
			);

		const openRecoveryForPath = (path: string) => {
			if (!this.adapter.openModal(path))
				new Notice(translate('historyNoticeRecoveryDisabled'));
		};

		const openRecovery = () => {
			const active = app.workspace.getActiveFile();
			openRecoveryForPath(
				active && SNAPSHOT_EXTENSIONS.has(active.extension.toLowerCase())
					? active.path
					: '',
			);
		};

		const fileMenuRef = app.workspace.on('file-menu', (menu: Menu, file: TAbstractFile) => {
			if (!(file instanceof TFile) || !SNAPSHOT_EXTENSIONS.has(file.extension.toLowerCase()))
				return;
			menu.addItem((item) => {
				item.setTitle(translate('historyViewSnapshots'))
					.setIcon('history')
					.onClick(() => openRecoveryForPath(file.path));
			});
		});

		const registerCmd = (command: Command) => {
			// Plugin.addCommand mutates command.id in place by prepending "<pluginId>:"; capture rawId first for removeCommand.
			const rawId = command.id;
			addCommand(command);
			this.cleanup.push(() => removeCommand(rawId));
		};

		this.cleanup.push(
			() => app.workspace.offref(fileMenuRef),
			registerRemoteFsWrapper({
				apply: (fs) => historyFilterWrapper(fs, getPrefix),
				priority: FILTER_WRAPPER_PRIORITY,
			}),
			registerLocalFsWrapper({
				apply: (fs) => historyFilterWrapper(fs, getPrefix),
				priority: FILTER_WRAPPER_PRIORITY,
			}),
			registerSetting({
				apply: historySetting(
					{ app, matchLabel, saveSettings, translate },
					this.adapter,
					this.moduleSettings,
					{ onClearCloud: clearCloud, onRebuild: runRebuild, onSyncNow: runSyncNow },
				),
				priority: SETTING_PRIORITY,
			}),
			on('syncTerminated', ({ result }) => {
				if (result !== 'completed' && result !== 'noop') return;
				if (!this.moduleSettings.enabled || !this.moduleSettings.autoSync) return;
				void this.coordinator.sync({ mode: 'incremental' }).catch((error: unknown) => {
					dispatch('errorGeneral', toError(error));
				});
			}),
		);

		registerCmd({
			callback: () => void runSyncNow(),
			id: 'sync-file-history',
			name: translate('historyCommandSync'),
		});
		registerCmd({
			callback: () => void runRebuild(),
			id: 'rebuild-file-history',
			name: translate('historyCommandRebuild'),
		});
		registerCmd({
			callback: openRecovery,
			id: 'open-file-history',
			name: translate('historyCommandOpen'),
		});
	};

	readonly dispose = () => {
		this.disposed = true;
		this.cleanup.splice(0).forEach((fn) => fn());
	};
}
