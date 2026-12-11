import { normalizeRemoteDir, parseRetentionDays } from '@/validation';
import { settingEntry as s, validateOnType } from '@hesprs/sync-engine-sdk';
import { ConfirmationModal } from 'obsidian';
import type { HistoryTranslations } from '@/i18n';
import type ObsidianBackupAdapter from '@/obsidian-backup';
import type { HistorySettings } from '@/types';
import type { CallableOrObjectTree, LabelDefinition, Translate } from '@hesprs/sync-engine-sdk';
import type { App, SettingGroupItem } from 'obsidian';

export type HistorySettingActions = {
	onClearCloud: () => Promise<void>;
	onRebuild: () => Promise<void>;
	onSyncNow: () => Promise<void>;
};

export default function historySetting(
	ctx: {
		app: App;
		matchLabel: () => LabelDefinition;
		saveSettings: () => Promise<void>;
		translate: Translate<HistoryTranslations>;
	},
	adapter: ObsidianBackupAdapter,
	settings: HistorySettings,
	actions: HistorySettingActions,
): CallableOrObjectTree {
	const { app, matchLabel, saveSettings, translate } = ctx;
	const toggleItem = (
		nameKey: keyof HistoryTranslations,
		descKey: keyof HistoryTranslations,
		field: 'autoSync' | 'enabled',
	) =>
		s(() => ({
			desc: translate(descKey as 'historyEnableDescription'),
			name: translate(nameKey as 'historyEnable'),
			render: (setting) => {
				setting.addToggle((toggle) =>
					toggle.setValue(settings[field]).onChange((value) => {
						settings[field] = value;
						void saveSettings();
					}),
				);
			},
		}));

	return {
		3055: s(
			(self) => {
				const items = Object.values(self).map((node) => node(node) as SettingGroupItem);
				if (!adapter.getStatus().available)
					items.unshift({
						name: '',
						render: (setting) => {
							setting.nameEl.setText(translate('historyDisabledWarning'));
							setting.nameEl.addClass('mod-warning');
						},
					});
				return { heading: translate('history'), items, type: 'group' };
			},
			{
				1000: toggleItem('historyEnable', 'historyEnableDescription', 'enabled'),
				2000: toggleItem('historyAutoSync', 'historyAutoSyncDescription', 'autoSync'),
				3000: s(() => ({
					desc: translate('historyCloudRetentionDaysDescription'),
					labels: [matchLabel()],
					name: translate('historyCloudRetentionDays'),
					render: (setting) => {
						setting.addText((text) => {
							text.setValue(String(settings.cloudRetentionDays));
							validateOnType<number>({
								onSave: (value) => {
									settings.cloudRetentionDays = value;
									void saveSettings();
								},
								parse: parseRetentionDays,
								text,
							});
						});
					},
				})),
				5000: s(() => ({
					desc: translate('historyRemoteDirDescription'),
					labels: [matchLabel()],
					name: translate('historyRemoteDir'),
					render: (setting) => {
						setting.addText((text) => {
							text.setValue(settings.remoteDir);
							validateOnType<string>({
								onSave: (value) => {
									settings.remoteDir = value;
									void saveSettings();
								},
								parse: normalizeRemoteDir,
								text,
							});
						});
					},
				})),
				6000: s(() => ({
					desc: translate('historyActionsDescription'),
					name: translate('historyActions'),
					render: (setting) => {
						setting
							.addButton((btn) =>
								btn.setButtonText(translate('historySyncNow')).onClick(() => {
									void actions.onSyncNow();
								}),
							)
							.addButton((btn) =>
								btn.setButtonText(translate('historyRebuildLocal')).onClick(() => {
									void actions.onRebuild();
								}),
							)
							.addButton((btn) =>
								btn
									.setDestructive()
									.setButtonText(translate('historyClearCloud'))
									.onClick(() => {
										new ConfirmationModal(app)
											.setTitle(translate('historyClearCloudTitle'))
											.setContent(
												translate('historyClearCloudConfirmMessage'),
											)
											.addCancelButton()
											.addButton((confirmBtn) =>
												confirmBtn
													.setDestructive()
													.setCta()
													.setButtonText(
														translate('historyClearCloudConfirmButton'),
													)
													.onClick(() => void actions.onClearCloud()),
											)
											.open();
									}),
							);
					},
				})),
			},
		),
	};
}
