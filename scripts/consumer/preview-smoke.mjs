import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { contained } from './helpers.mjs';

export const PREVIEW_PLAYWRIGHT_VERSION = '1.63.0';

// The host preloads this capability. No CLI arguments, discovery, installer, custom browser executable or project code.
export async function previewSmoke(grant) {
	if (
		!grant?.authorized ||
		!grant.consumer ||
		!grant.results ||
		!grant.laya?.length ||
		!grant.fairyGUI ||
		!grant.font
	) {
		throw new Error(
			`Web preview unavailable: need an authorized prepared consumer, Playwright ${PREVIEW_PLAYWRIGHT_VERSION} Chromium, LayaAir 3.3.10, paired FairyGUI, font and isolated results directory.`,
		);
	}
	const { consumer, results, laya, fairyGUI, font } = grant;
	assert.equal(grant.authorized, true);
	assert(path.isAbsolute(consumer) && path.isAbsolute(results));
	const require = createRequire(path.join(consumer, 'package.json'));
	const example = path.join(consumer, 'examples/reward-preview/index.mjs');
	for (const file of [
		example,
		require.resolve('playwright/package.json'),
		require.resolve('playwright'),
		require.resolve('@openfairygui/functions/node'),
	])
		contained(consumer, file);
	assert.equal(require('playwright/package.json').version, PREVIEW_PLAYWRIGHT_VERSION);
	const { chromium } = require('playwright');
	const { runRewardPreview } = await import(pathToFileURL(example).href);
	const browser = await chromium.launch({ headless: true });
	try {
		const observations = await runRewardPreview({ browser, results, laya, fairyGUI, font });
		// Reject an older terminal-only example in a prebuilt consumer. Compare logical values, not PNG bytes.
		for (const covered of [false, true]) {
			const runs = observations.filter((item) => item.covered === covered);
			assert.deepEqual(
				runs.map((item) => item.run),
				[1, 2],
			);
			const [first, second] = runs.map((item) => item.frames);
			assert.equal(first.length, 18);
			assert.equal(second.length, first.length);
			for (const [i, a] of first.entries()) {
				const b = second[i];
				for (const key of ['digest', 'manifestDigest', 'runtime', 'viewport', 'page', 'frame'])
					assert.deepEqual(a[key], b[key]);
				assert(Math.abs(a.nodes[0].alpha - b.nodes[0].alpha) <= 0.001);
				assert(Math.abs(a.offsetX - b.offsetX) <= 0.001);
				assert(Math.abs(a.offsetY - b.offsetY) <= 0.001);
			}
		}
		return observations;
	} finally {
		await browser.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		assert.equal(process.argv.length, 2, 'Web preview accepts no arguments');
		const evidence = await previewSmoke(globalThis[Symbol.for('openfairygui.preview-smoke')]);
		console.log(JSON.stringify({ mode: 'web-simulation', visualReview: 'not performed', evidence }, null, 2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
