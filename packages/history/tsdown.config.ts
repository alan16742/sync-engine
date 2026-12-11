import syncEngineModule from '@hesprs/sync-engine-sdk/tsdown-plugin';
import { defineConfig } from 'tsdown';

export default defineConfig({
	clean: process.env.MODE !== 'dev',
	dts: false,
	entry: { history: 'src/index.ts' },
	minify: true,
	outExtensions: () => ({ js: '.js' }),
	outputOptions: { codeSplitting: false },
	platform: 'browser',
	plugins: [
		syncEngineModule({
			description:
				"Synchronize Obsidian's built-in File Recovery snapshots across devices and rebuild local history automatically.",
			icon: 'history',
			id: 'history',
			name: 'File history',
			version: '1.0.0',
		}),
	],
	target: ['es2022', 'chrome98'],
});
