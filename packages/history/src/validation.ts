import { normalizeKey } from '@repo/shared/path';
import { returnBoolean } from '@repo/shared/validation';
import type { HistorySettings } from '@/types';
import type { ValidationMap } from '@repo/shared/validation';

export const DEFAULT_REMOTE_DIR = '.sync-engine-history/';
export const DEFAULT_CLOUD_RETENTION_DAYS = 30;
export const DEFAULT_LOCAL_INTERVAL_MINUTES = 5;
export const DEFAULT_LOCAL_KEEP_DAYS = 7;

export const DEFAULT_SETTINGS: HistorySettings = {
	autoSync: true,
	cloudRetentionDays: DEFAULT_CLOUD_RETENTION_DAYS,
	enabled: true,
	remoteDir: DEFAULT_REMOTE_DIR,
};

export function normalizeRemoteDir(value: string): string | undefined {
	const trimmed = value.trim().replaceAll('\\', '/');
	if (!trimmed) return;
	const normalized = normalizeKey(trimmed, true);
	if (normalized === '/') return;
	const segments = normalized.slice(0, -1).split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return;
	return normalized;
}

export function parseRetentionDays(value: unknown): number | undefined {
	const parsed = typeof value === 'string' ? Number.parseInt(value.trim(), 10) : value;
	if (typeof parsed !== 'number' || !Number.isInteger(parsed)) return;
	if (parsed < 1 || parsed > 3650) return;
	return parsed;
}

export const validation: ValidationMap<HistorySettings> = {
	autoSync: returnBoolean,
	cloudRetentionDays: parseRetentionDays,
	enabled: returnBoolean,
	remoteDir: (data) => (typeof data === 'string' ? normalizeRemoteDir(data) : undefined),
};
