import createMemoryFs from './fake-fs';
import { historyFilterWrapper, unwrapHistoryFilter } from '@/wrapper';
import { digOriginal, prefixWrapper } from '@hesprs/sync-engine-sdk';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { expect, test } from 'bun:test';

const { bytes, file, folder } = testKit;

test('historyFilterWrapper excludes history prefix and descendants from list()', async () => {
	const backend = createMemoryFs();
	await backend.mkdir('.sync-engine-history/', folder('.sync-engine-history/'));
	await backend.write(
		'.sync-engine-history/2026-12-11-dev-0.json.gz',
		bytes('shard'),
		file('.sync-engine-history/2026-12-11-dev-0.json.gz', { size: 5 }),
	);
	await backend.write('note.md', bytes('hello'), file('note.md', { size: 5 }));

	const wrapped = historyFilterWrapper(backend, () => '.sync-engine-history/');
	const seenByReporter: Array<string> = [];
	const stats = await wrapped.list('/', ({ current }) => {
		seenByReporter.push(current);
		return 'advance';
	});

	expect(stats.map((s) => s.key)).toEqual(['note.md']);
	expect(seenByReporter).toEqual(['note.md']);
	expect(await wrapped.list('.sync-engine-history/', () => 'include')).toEqual([]);
	expect(digOriginal(wrapped)).toBe(backend);
});

test('unwrapHistoryFilter traverses outer wrappers and returns fs directly below filter', () => {
	const backend = createMemoryFs();
	const inner = prefixWrapper(backend, 'vault/');
	const filter = historyFilterWrapper(inner, () => '.sync-engine-history/');
	const outer = prefixWrapper(filter, '/');

	expect(unwrapHistoryFilter(outer)).toBe(inner);
	expect(unwrapHistoryFilter(backend)).toBe(backend);
});
