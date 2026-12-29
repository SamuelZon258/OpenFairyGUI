import path from 'node:path';
import { isMain, readJson, ROOT } from '../repo-utils.mjs';
import { inventory } from './inventory.mjs';
import { buildMatrix } from './matrix.mjs';

export function buildReport(index, evidence) {
	const contexts = new Map();
	for (const action of index.actions) {
		for (const { target, publisher } of action.contexts) {
			contexts.set(`${target}/${publisher}`, { target, publisher });
		}
	}
	const matrices = [...contexts.keys()].sort().map((key) => {
		const context = contexts.get(key);
		return { context, ...buildMatrix(index, evidence, context) };
	});
	const pins = Object.fromEntries(
		Object.keys(index.pins)
			.sort()
			.map((name) => [name, index.pins[name]]),
	);
	return { pins, unmapped: index.unmapped, matrices };
}

if (isMain(import.meta.url)) {
	try {
		if (process.argv.length !== 3 || process.argv[2] !== '--json')
			throw new Error('Usage: node scripts/editor-matrix/report.mjs --json');
		const report = buildReport(inventory(ROOT), readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json')));
		console.log(JSON.stringify(report));
		if (report.unmapped.length) process.exitCode = 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
