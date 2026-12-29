import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { snapshot } from '../consumer/helpers.mjs';
import { readJson, ROOT } from '../repo-utils.mjs';
import { collectBaseline, summarizeCliOutput, summarizeValidation } from './baseline.mjs';

const baseline = path.join(ROOT, 'agent/editor-matrix/baseline.json');
const projectPath = '/private/work/Secret.fairy';
const loader = {
	code: 'invalid_uam',
	path: 'packages[0].resources[0].component.displayList[0].group',
	message: 'loader display nodes must not declare a group reference.',
};
const report = {
	status: 'invalid',
	complete: true,
	diagnostics: [
		loader,
		{ ...loader, path: loader.path.replace('displayList[0]', 'displayList[1]') },
		{
			code: 'invalid_uam',
			path: 'packages[0].resources[0].component.controllers[0].actions[0].targetNodeId',
			message: 'Unknown target node id "absent".',
		},
		{
			code: 'dangling_resource_reference',
			path: 'packages[0].resources[0].component.displayList[2].resource',
			message: 'Resource reference "pkg/missing" must target image.',
		},
	],
};

test('counts are not causes', () => {
	const summary = summarizeValidation(report);
	assert.equal(summary.total, 4);
	assert.deepEqual(summary.groups.map((g) => g.count).sort(), [1, 1, 2]);
	assert.deepEqual(summary.groups, [
		{ code: 'dangling_resource_reference', rule: 'image-reference', count: 1 },
		{ code: 'invalid_uam', rule: 'action-target', count: 1 },
		{ code: 'invalid_uam', rule: 'loader-group', count: 2 },
	]);
	assert.deepEqual(summarizeValidation({ ...report, diagnostics: report.diagnostics.toReversed() }), summary);
});

test('no private paths', () => {
	const unknown = { code: 'future_code', message: projectPath, path: projectPath, sourcePath: projectPath };
	const summary = summarizeValidation({
		...report,
		complete: false,
		diagnostics: [unknown, { ...unknown, code: 'invalid_uam' }],
	});
	assert.ok(!JSON.stringify(summary).includes(projectPath));
	assert.equal(summary.complete, false);
	assert.deepEqual(summary.groups, [
		{ code: 'future_code', rule: 'unknown', count: 1 },
		{ code: 'invalid_uam', rule: 'unknown', count: 1 },
	]);
});

test('incomplete is not valid', () => {
	const result = { status: 'incomplete', complete: false, diagnostics: [] };
	const summary = summarizeValidation(result);
	assert.equal(summary.complete, false);
	assert.equal(summary.status, 'incomplete');
	const stdout = JSON.stringify({ command: 'validate', success: false, result });
	assert.deepEqual(summarizeCliOutput(3, stdout), summary);
	assert.throws(() => summarizeCliOutput(0, stdout));
	const inconsistent = JSON.stringify({ command: 'validate', success: true, result: { ...result, status: 'valid' } });
	assert.throws(() => summarizeCliOutput(0, inconsistent));
});

test('invalid validation differs from command failure', () => {
	const stdout = JSON.stringify({ command: 'validate', success: false, result: report });
	assert.deepEqual(summarizeCliOutput(1, stdout), summarizeValidation(report));
	assert.throws(() => summarizeCliOutput(2, stdout));
	assert.throws(() => summarizeCliOutput(1, JSON.stringify({ command: 'validate', success: false })));
	assert.throws(() => summarizeCliOutput(1, ''));
});

test('public diagnostics only link existing editor actions and do not grant coverage', () => {
	const actions = new Set(readJson(path.join(ROOT, 'agent/editor-matrix/actions.json')).map(({ id }) => id));
	const { samples, roundTrip, publish } = readJson(baseline);
	assert.equal(roundTrip, 'unverified');
	assert.deepEqual(publish, { native: 'unverified', official: 'unverified' });
	assert.deepEqual(
		samples.map(({ id }) => id),
		[
			'reward-panel',
			'loader-group',
			'cross-package-image',
			'font-attributes',
			'dangling-references',
			'corrupt-image',
		],
	);
	for (const sample of samples) {
		assert.ok(sample.actionIds.length > 0);
		for (const id of sample.actionIds) assert.ok(actions.has(id), id);
		assert.match(sample.inputSha256, /^[0-9a-f]{64}$/);
	}
});

function run(...args) {
	return spawnSync(process.execPath, ['scripts/editor-matrix/baseline.mjs', ...args], {
		cwd: ROOT,
		encoding: 'utf8',
	});
}

test('CLI-replay: every generated project is unchanged and reproduces the public baseline', () => {
	const result = run('--json');
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), readJson(baseline));
});

test('CLI-replay: local mode returns only a summary, never rewrites a project or the public baseline', async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), 'ofgui baseline '));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'Example.fairy');
	writeFileSync(file, '<projectDescription id="example" type="Unity" version="3.0"/>');
	const before = snapshot(root);
	const published = readFileSync(baseline);
	const result = run('--project', file);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { status: 'valid', complete: true, total: 0, groups: [] });
	assert.equal(result.stderr, '');
	assert.deepEqual(snapshot(root), before);
	writeFileSync(file, '<projectDescription><broken>');
	const malformed = snapshot(root);
	const invalid = run('--project', file);
	const summary = JSON.parse(invalid.stdout);
	assert.equal(summary.status, 'invalid');
	assert.equal(summary.complete, false);
	assert.deepEqual(summary.groups, [{ code: 'invalid_project_xml', rule: 'unknown', count: 1 }]);
	assert.ok(!invalid.stdout.includes('Example.fairy'));
	assert.equal(invalid.stderr, '');
	assert.deepEqual(snapshot(root), malformed);
	assert.deepEqual(readFileSync(baseline), published);
	const missing = path.join(root, 'missing');
	await assert.rejects(collectBaseline(missing), { message: 'Validation failed without a usable report.' });
	const failure = run('--project', missing);
	assert.notEqual(failure.status, 0);
	assert.equal(failure.stdout, '');
	assert.ok(!failure.stderr.includes(root));
});
