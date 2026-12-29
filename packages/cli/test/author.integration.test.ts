import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { runAuthoring } from '@openfairygui/backend/node';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import test, { type ExecutionContext } from 'ava';

const cli = path.resolve('packages/cli/bin/cli.cjs');
const request = {
	component: 'Main/MainView',
	patch: [{ kind: 'set', target: 'title', props: { text: 'Reward' } }],
} as const;
async function fixture(t: ExecutionContext) {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-cli-author-'));
	t.teardown(() => fs.rm(base, { force: true, recursive: true }));
	const root = path.join(base, 'project');
	await fs.mkdir(root);
	const privateRoot = path.join(base, 'store');
	const file = path.join(base, 'request.yaml');
	const project = createMinimalUamProject('author');
	const panel = project.packages[0].resources.pop();
	assert(panel?.kind === 'component');
	panel.component.displayList.shift();
	project.packages[0].resources = [panel];
	await writeProjectFromUam(new NodeIO(), project, path.join(root, 'Game.fairy'));
	const invoke = async (data: string, code: number, ...args: string[]) => {
		await fs.writeFile(file, data);
		const run = spawnSync(process.execPath, [cli, 'author', root, '--request', file, ...args, '--json'], {
			encoding: 'utf8',
			env: { ...process.env, OPENFAIRYGUI_AUTHOR_STORE: privateRoot },
		});
		t.is(run.status, code, run.stderr + run.stdout);
		const envelope = JSON.parse(run.stdout);
		t.like(envelope, { schemaVersion: 1, command: 'author', success: code === 0 });
		t.false(run.stdout.includes('Game.fairy'));
		return envelope;
	};
	return { root, privateRoot, invoke };
}

test('CLI launcher help and JSON/YAML roundtrip match SDK and leave live bytes untouched across sessions', async (t) => {
	const { root, privateRoot, invoke } = await fixture(t);
	t.regex(spawnSync(process.execPath, [cli, 'author', '--help'], { encoding: 'utf8' }).stdout, /--request/);
	const xml = 'assets/Main/MainView.xml';
	const original = await fs.readFile(path.join(root, xml));
	const data = JSON.stringify(request);
	const plan = (await invoke(data, 0, '--mode', 'plan')).result;
	t.is(plan.status, 'planned');
	const draft = (await invoke(data, 0, '--mode', 'draft', '--plan-id', plan.draftId)).result;
	const yaml = (
		await invoke(
			'component: Main/MainView\npatch:\n  - kind: set\n    target: title\n    props: {text: Reward}',
			0,
			'--mode',
			'draft',
		)
	).result;
	const sdk = await runAuthoring(
		root,
		{ ...JSON.parse(data), mode: 'draft' },
		{ allowedProjectRoots: [root], privateRoot, permissionId: 'sdk' },
	);
	assert(sdk.draftId, JSON.stringify(sdk));
	const read = (id: string) => fs.readFile(path.join(privateRoot, id, 'project', xml), 'utf8');
	t.regex(await read(sdk.draftId), /Reward/);
	for (const result of [draft, yaml]) {
		t.is(result.status, 'staged');
		t.deepEqual(result.evidence, sdk.evidence);
		t.is(await read(result.draftId), await read(sdk.draftId));
	}
	t.deepEqual(await fs.readFile(path.join(root, xml)), original);
	await fs.appendFile(path.join(root, xml), ' ');
	t.is(
		(await invoke(data, 1, '--mode', 'draft', '--plan-id', plan.draftId)).result.blockers[0].code,
		'stale_baseline',
	);
});

test('CLI incomplete source validation uses exit 3 and keeps live bytes intact', async (t) => {
	const { root, invoke } = await fixture(t);
	const xml = path.join(root, 'assets/Main/MainView.xml');
	await fs.writeFile(xml, '<component');
	const result = await invoke(JSON.stringify(request), 3, '--mode', 'draft');
	t.is(result.error.code, 'validation_incomplete');
	t.is(result.result.status, 'blocked');
	t.is(await fs.readFile(xml, 'utf8'), '<component');
});

test('CLI rejects non-data YAML, duplicate keys, mismatched modes and unsupported side effects', async (t) => {
	t.timeout(60000);
	const { privateRoot, invoke } = await fixture(t);
	for (const text of [
		'component: a\ncomponent: b',
		'{"component":"a","component":"b"}',
		'component: !!str Main/MainView',
		'component: &k Main/MainView\nmode: *k',
		'component: .inf',
		'component: a\n---\ncomponent: b',
		'component: a\nmode: publish',
		'component: a\n? [x, y]\n: z',
	])
		t.is((await invoke(text, 2, '--mode', 'draft')).error.code, 'invalid_arguments');
	t.is(
		(await invoke(JSON.stringify(request), 2, '--mode', 'publish', '--mode', 'draft')).error.code,
		'invalid_arguments',
	);
	for (const args of [[], ['--mode', 'preview'], ['--mode', 'save'], ['--mode', 'publish']])
		t.is((await invoke(JSON.stringify(request), 1, ...args)).result.status, 'blocked');
	await t.throwsAsync(fs.stat(privateRoot), { code: 'ENOENT' });
});

test('example reward panel draft via CLI uses the same saved source and intent as SDK', async (t) => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-cli-panel-'));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const fairy = await createRewardPanelProject(base);
	const root = path.dirname(fairy);
	const privateRoot = path.join(base, 'store');
	const file = path.join(base, 'panel.json');
	const xml = 'assets/Main/RewardPanel.xml';
	const before = await fs.readFile(path.join(root, xml));
	await fs.writeFile(file, JSON.stringify(rewardPanelRequest));
	const run = spawnSync(process.execPath, [cli, 'author', fairy, '--request', file, '--mode', 'draft', '--json'], {
		encoding: 'utf8',
		env: { ...process.env, OPENFAIRYGUI_AUTHOR_STORE: privateRoot },
	});
	assert.equal(run.status, 0, run.stderr + run.stdout);
	const { result } = JSON.parse(run.stdout);
	const sdk = await runAuthoring(fairy, rewardPanelRequest, {
		allowedProjectRoots: [root],
		privateRoot,
		permissionId: 'sdk',
	});
	assert(sdk.status === 'staged' && sdk.draftId, JSON.stringify(sdk));
	t.deepEqual(result, { ...sdk, draftId: result.draftId });
	const read = (id: string) => fs.readFile(path.join(privateRoot, id, 'project', xml));
	t.deepEqual(await read(result.draftId), await read(sdk.draftId));
	t.deepEqual(await fs.readFile(path.join(root, xml)), before);
});

test('quoted literal << keys roundtrip like SDK; plain YAML merge keys still fail', async (t) => {
	const { root, privateRoot, invoke } = await fixture(t);
	const intent = {
		component: request.component,
		mode: 'draft' as const,
		states: { state: { '<<': { 'title.text': 'Literal' } } },
	};
	const sdk = await runAuthoring(root, intent, { allowedProjectRoots: [root], privateRoot, permissionId: 'test' });
	assert(sdk.draftId && sdk.status === 'staged', JSON.stringify(sdk));
	const read = (id: string) => fs.readFile(path.join(privateRoot, id, 'project', 'assets/Main/MainView.xml'), 'utf8');
	for (const data of [
		JSON.stringify(intent),
		"component: Main/MainView\nstates: {state: {'<<': {title.text: Literal}}}",
	]) {
		const result = (await invoke(data, 0, '--mode', 'draft')).result;
		t.deepEqual(result, { ...sdk, draftId: result.draftId });
		t.is(await read(result.draftId), await read(sdk.draftId));
	}
	t.is(
		(await invoke('component: Main/MainView\nstates: {state: {<<: {title.text: Literal}}}', 2, '--mode', 'draft'))
			.error.code,
		'invalid_arguments',
	);
});
