import { isSub } from '@repo/shared/path';
import type { Fs, ListReporter, Stat, WrappedFs } from '@hesprs/sync-engine-sdk';

const HISTORY_FILTER_SYMBOL = Symbol.for('sync-engine.history.filter-wrapper');

export function isHistoryPath(key: string, prefix: string): boolean {
	return Boolean(prefix) && prefix !== '/' && isSub(prefix, key, true);
}

export function historyFilterWrapper(original: Fs, getPrefix: () => string | undefined): WrappedFs {
	const list = async (key: string, reporter: ListReporter): Promise<Array<Stat>> => {
		const prefix = getPrefix();
		if (!prefix) return original.list(key, reporter);
		if (isHistoryPath(key, prefix)) return [];
		const stats = await original.list(key, (progress) =>
			isHistoryPath(progress.current, prefix) ? 'exclude' : reporter(progress),
		);
		return stats.filter(({ key: statKey }) => !isHistoryPath(statKey, prefix));
	};

	return new Proxy(original as WrappedFs, {
		get(target, prop) {
			if (prop === 'original') return original;
			if (prop === HISTORY_FILTER_SYMBOL) return true;
			if (prop === 'list') return list;
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === 'function' ? (value.bind(target) as unknown) : value;
		},
		has(target, prop) {
			return (
				prop === 'original' || prop === HISTORY_FILTER_SYMBOL || Reflect.has(target, prop)
			);
		},
	});
}

/**
 * Unwraps the Fs wrapper chain down to the layer immediately below `historyFilterWrapper`,
 * preserving backend prefixing, Encryption, Asymmetric Storage, and batch optimizers while
 * bypassing `contextWrapper` and history exclusion filtering.
 */
export function unwrapHistoryFilter(fs: Fs): Fs {
	let current: Fs = fs;
	while ('original' in current) {
		if (HISTORY_FILTER_SYMBOL in current) return current.original;
		current = current.original;
	}
	return fs;
}
