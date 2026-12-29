import { previewControl } from '../../backend/test/preview-control.js';
import { authorFixture, authorTestHost, edit, liveTree } from '../../backend/test/authoring-host.js';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import {
	Document,
	liftDocumentToUamProject,
	ProjectType,
	TransitionActionType,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	createNodeBackendRuntime,
	recover,
	runAuthoring,
	runSavedPublish,
	CommitOutcomeError,
} from '@openfairygui/backend/node';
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

test('intent modes do not bleed: preview, draft, plan, save, unchanged, and recovery', async (t) => {
	const { root, host, calls, commit } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	t.is((await runAuthoring(root, edit, host)).status, 'blocked');
	host.preview = (await previewControl()).bind();
	for (const [mode, status] of [
		['plan', 'planned'],
		['draft', 'staged'],
		['preview', 'previewed'],
	] as const) {
		const result = await runAuthoring(root, { ...edit, mode }, host);
		t.is(result.status, status, JSON.stringify(result));
		t.deepEqual(await liveTree(root), before);
	}
	const saved = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.is(saved.status, 'committed', JSON.stringify(saved));
	assert(saved.commitId);
	t.regex(await fs.readFile(path.join(root, 'assets/Bag/Panel.xml'), 'utf8'), /Reward/);
	t.is((await runAuthoring(root, edit, host)).status, 'unchanged');
	t.is(calls.length, 0);
	await recover(saved.commitId, 'undo', commit);
	t.deepEqual(await liveTree(root), before);
});

test('trusted default edit commits native resources and code; release failure preserves installed outcome', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t);
	const before = await liveTree(root);
	const result = await runAuthoring(root, edit, host);
	t.is(result.status, 'committed', JSON.stringify(result));
	assert(result.commitId);
	t.true((await fs.stat(path.join(root, 'ui/Bag_fui.bytes'))).size > 0);
	t.regex(await fs.readFile(path.join(root, 'code/Bag/UI_Panel.cs'), 'utf8'), /ui:\/\/bag00001panel/);
	t.deepEqual(calls, [['bag00001/panel'], ['bag00001/panel']]);
	await recover(result.commitId, 'undo', commit);
	t.deepEqual(await liveTree(root), before);
	commit.acquireExclusive = async () => ({
		current: () => true,
		async release() {
			throw new Error('private release details');
		},
	});
	const failed = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.like(failed, { status: 'blocked', outcome: 'committed' });
	t.truthy(failed.commitId);
	t.false(JSON.stringify(failed).includes('private release details'));
});

test('all blockers before edit: independent decisions are deduplicated', async (t) => {
	const { root, host, calls } = await authorFixture(t);
	let edits = 0;
	host.createRuntime = (options) => {
		const runtime = createNodeBackendRuntime(options);
		const apply = runtime.applyTransaction.bind(runtime);
		runtime.applyTransaction = (input) => {
			edits++;
			return apply(input);
		};
		return runtime;
	};
	host.workflow!.check = async () =>
		['assets', 'authorization', 'assets', 'publisher'].map((target) => ({
			code: `${target}_required`,
			target,
			next: 'Resolve.',
			candidates: [],
		}));
	const result = await runAuthoring(root, edit, host);
	t.deepEqual(
		result.blockers.map((b) => b.target),
		['assets', 'authorization', 'publisher'],
	);
	t.is(edits, 0);
	t.is(calls.length, 0);
});

async function profileCli(base: string, command: 'author' | 'publish', ...extra: string[]) {
	const file = path.join(base, 'intent.json');
	await fs.writeFile(file, JSON.stringify(edit));
	const module = pathToFileURL(path.resolve('packages/backend/test/authoring-host.ts')).href;
	let preload = `import {authorTestHost} from '${module}'; globalThis[Symbol.for('openfairygui.cli.authorHost')]=(await authorTestHost(${JSON.stringify(base)})).host;`;
	if (extra.includes('preview') || extra.includes('save')) {
		const helper = pathToFileURL(path.resolve('packages/backend/test/preview-control.ts')).href;
		preload += `import {previewControl} from '${helper}';globalThis[Symbol.for('openfairygui.cli.authorHost')].preview=(await previewControl('web',${extra.includes('save')})).bind();`;
	}
	const run = spawnSync(
		process.execPath,
		[
			'--import',
			'tsx/esm',
			'--import',
			'data:text/javascript,' + encodeURIComponent(preload),
			cli,
			command,
			path.join(base, 'project'),
			...(command === 'author' ? ['--request', file] : []),
			...extra,
			'--json',
		],
		{ encoding: 'utf8' },
	);
	assert(run.stdout, run.stderr);
	return { status: run.status, ...JSON.parse(run.stdout) };
}

test.serial(
	'CLI profile control: host commits, independent publish does not edit, overrides cannot fall back',
	async (t) => {
		const { base, root } = await authorFixture(t);
		const xml = path.join(root, 'assets/Bag/Panel.xml');
		const before = await fs.readFile(xml);
		const publish = await profileCli(base, 'publish');
		t.like(publish, { status: 0, success: true, result: { status: 'committed' } });
		t.deepEqual(await fs.readFile(xml), before);
		const author = await profileCli(base, 'author');
		t.like(author, { status: 0, success: true, result: { status: 'committed' } });
		t.regex(await fs.readFile(xml, 'utf8'), /Reward/);
		t.is((await profileCli(base, 'publish', '--no-plugins')).status, 2);
		const live = await liveTree(root);
		const denied = spawnSync(process.execPath, [cli, 'publish', root, '--json'], { encoding: 'utf8' });
		t.is(denied.status, 1);
		t.deepEqual(await liveTree(root), live);
	},
);

if (process.platform === 'win32')
	test.serial(
		'official stays official: SDK and CLI retain draft and reject plugin failure without fallback',
		async (t) => {
			const { root, base, host, calls } = await authorFixture(t, 'official');
			const before = await liveTree(root);
			const sdk = await runAuthoring(root, edit, host);
			const cli = await profileCli(base, 'author');
			for (const result of [sdk, cli.result]) {
				t.like(result, { status: 'blocked', blockers: [{ code: 'publisher_events', target: 'official' }] });
				t.truthy(result.draftId);
				t.false(JSON.stringify(result).includes(path.basename(base)));
			}
			t.is(cli.status, 1);
			const files = await fs.readdir(base, { recursive: true });
			t.is(files.filter((name) => path.basename(name) === 'run.log').length, 2);
			const fallbackCount = files.filter((name) => name.endsWith('Bag_fui.bytes')).length;
			t.is(fallbackCount, 0);
			t.is(calls.length, 1);
			t.deepEqual(await liveTree(root), before);
		},
	);

test.serial('required preview is candidate-bound, nonempty and public, even on independent publication', async (t) => {
	const { host, root, calls, base } = await authorFixture(t, 'native', 'unity');
	const before = await liveTree(root);
	for (const bad of ['digest', 'failed', 'empty', 'path', 'drift']) {
		host.preview = async (draft) => {
			if (bad === 'drift') await fs.appendFile(draft.projectPath, ' ');
			return {
				ok: bad !== 'failed',
				digest: bad === 'digest' ? draft.baseline : draft.digest,
				evidence: bad === 'empty' ? [] : bad === 'path' ? [path.join(base, 'private')] : ['frame:1'],
			};
		};
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked', bad);
		t.falsy(result.draftId);
		t.is(result.blockers[0]?.code, 'preview_required');
		t.false(JSON.stringify(result).includes(path.basename(base)));
	}
	delete host.preview;
	t.is((await runSavedPublish(root, host)).blockers[0]?.code, 'preview_required');
	t.deepEqual(await liveTree(root), before);
	t.is(calls.length, 0);
});

test.serial(
	'saved publication rejects empty, unknown and ungranted full selection, and missing inspection before dispatch',
	async (t) => {
		const { root, host, calls } = await authorFixture(t);
		const before = await liveTree(root);
		for (const selection of [[], ['Other'], ['*'], ['*', 'Bag']]) {
			host.workflow!.selection = selection;
			t.is((await runSavedPublish(root, host)).status, 'blocked');
		}
		t.is(calls.length, 0);
		const job = host.workflow!.job!;
		let verifies = 0;
		host.workflow!.job = async (input) => {
			const isolated = await job(input);
			const lease = await isolated.host.acquire();
			delete lease.inspection;
			lease.verify = async () => {
				verifies++;
				return true;
			};
			return isolated;
		};
		const result = await runAuthoring(root, { ...edit, mode: 'publish' }, host);
		t.is(result.status, 'blocked');
		t.truthy(result.draftId);
		t.is(verifies, 0);
		t.deepEqual(await liveTree(root), before);
	},
);

test.serial('save-only never needs official installation or publisher grants, and can undo', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t, 'official');
	delete commit.publish.official;
	delete host.workflow!.job;
	const before = await liveTree(root);
	const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.is(result.status, 'committed', JSON.stringify(result));
	assert(result.commitId);
	t.deepEqual(result.changes, [{ root: 'source', kind: 'replace', path: 'assets/Bag/Panel.xml' }]);
	await recover(result.commitId, 'undo', commit);
	t.deepEqual(await liveTree(root), before);
	t.is(calls.length, 0);
});

test.serial(
	'preflight pins grants before apply, classifies exported API and rejects stale targets before dispatch',
	async (t) => {
		const { host, root, calls, commit } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		const workflow = host.workflow!;
		const structural = {
			component: edit.component,
			patch: [{ kind: 'insert' as const, target: 'title', child: { kind: 'text' as const, name: 'value' } }],
		};
		host.preview = (await previewControl()).bind();
		workflow.check = async () => {
			delete host.workflow;
			return [];
		};
		const revoked = await runAuthoring(root, structural, host);
		t.is(revoked.status, 'blocked');
		t.falsy(revoked.draftId);
		host.workflow = workflow;
		workflow.check = async () => [];
		const control = await previewControl();
		const capture = control.host.capture;
		control.host.capture = async (input) => {
			await fs.mkdir(commit.publish.outputRoots.resource);
			await fs.writeFile(path.join(root, 'ui/Bag_fui.bytes'), 'manual');
			return capture(input);
		};
		host.preview = control.bind();
		const stale = await runAuthoring(root, structural, host);
		t.is(stale.status, 'blocked');
		t.is(calls.length, 0);
		t.is(await fs.readFile(path.join(root, 'ui/Bag_fui.bytes'), 'utf8'), 'manual');
		await fs.rm(commit.publish.outputRoots.resource, { recursive: true });
		t.deepEqual(await liveTree(root), before);
		host.preview = (await previewControl()).bind();
		const result = await runAuthoring(root, structural, host);
		t.is(result.status, 'committed', JSON.stringify(result));
		t.deepEqual(calls, [['type:bag00001/panel'], ['type:bag00001/panel']]);
	},
);

test.serial(
	'save-only interrupted after rename: report pending ID and private cause, refuse next edit, recover',
	async (t) => {
		const { host, root, commit, calls } = await authorFixture(t);
		const before = await liveTree(root);
		const xml = path.join(root, 'assets/Bag/Panel.xml');
		const acquire = commit.acquireExclusive;
		commit.acquireExclusive = async () => ({
			current: () => !readFileSync(xml, 'utf8').includes('Reward'),
			async release() {
				throw new Error('private detail');
			},
		});
		let cause: unknown;
		host.workflow!.diagnose = (error) => {
			cause = error;
		};
		const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
		t.like(result, {
			status: 'blocked',
			outcome: 'unknown',
			unrecovered: [{ root: 'source', role: 'source', path: 'assets/Bag/Panel.xml' }],
		});
		assert(result.commitId);
		t.truthy(result.draftId);
		t.true(cause instanceof CommitOutcomeError);
		t.false(JSON.stringify(result).includes('private detail'));
		commit.acquireExclusive = acquire;
		const identical = await runAuthoring(root, { ...edit, mode: 'save' }, host);
		t.like(identical, { status: 'blocked', commitId: result.commitId, blockers: [{ code: 'recovery_required' }] });
		const pending = await runAuthoring(
			root,
			{ component: edit.component, patch: [{ kind: 'set', target: 'title', props: { text: 'Next' } }] },
			host,
		);
		t.like(pending, { status: 'blocked', commitId: result.commitId, blockers: [{ code: 'recovery_required' }] });
		t.falsy(pending.draftId);
		t.is(calls.length, 0);
		await recover(result.commitId, 'rollback', commit);
		t.deepEqual(await liveTree(root), before);
	},
);

test.serial(
	'independent first adoption is one verified job, save-only retains ownership, subsequent edits cannot readopt',
	async (t) => {
		const { root, host, calls, commit } = await authorFixture(t);
		const pristine = await liveTree(root);
		const first = await runSavedPublish(root, host);
		t.is(first.status, 'committed', JSON.stringify(first));
		t.deepEqual(calls, [['Bag']]);
		assert(first.commitId);
		const xml = path.join(root, 'assets/Bag/Panel.xml');
		t.regex(await fs.readFile(xml, 'utf8'), /Hello/);
		const state = await liveTree(root);
		const saved = await runAuthoring(root, { ...edit, mode: 'save' }, host);
		assert(saved.commitId);
		const ownership = async (id: string) =>
			JSON.parse(await fs.readFile(path.join(commit.journalRoot, id, 'transaction.json'), 'utf8')).ownership;
		t.deepEqual(await ownership(first.commitId), await ownership(saved.commitId));
		t.is(calls.length, 1);
		await recover(saved.commitId, 'undo', commit);
		t.deepEqual(await liveTree(root), state);
		const next = await runAuthoring(root, edit, host);
		t.is(next.status, 'committed', JSON.stringify(next));
		assert(next.commitId);
		t.is(calls.length, 2);
		await recover(next.commitId, 'undo', commit);
		const code = path.join(root, 'code/Bag/UI_Panel.cs');
		const bytes = await fs.readFile(code);
		await fs.appendFile(code, '// human\n');
		const binary = path.join(root, 'ui/Bag_fui.bytes');
		const originalBinary = await fs.readFile(binary);
		await fs.unlink(binary);
		let applies = 0;
		host.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const apply = runtime.applyTransaction.bind(runtime);
			runtime.applyTransaction = (input) => {
				applies++;
				return apply(input);
			};
			return runtime;
		};
		const manual = await liveTree(root);
		const denied = await runAuthoring(root, edit, host);
		t.is(denied.status, 'blocked');
		t.falsy(denied.draftId);
		t.is(applies, 0);
		t.is(calls.length, 2);
		t.deepEqual(
			denied.blockers
				.filter((b) => b.code === 'output_conflict')
				.map((b) => b.target)
				.sort(),
			['code/Bag/UI_Panel.cs', 'resource/Bag_fui.bytes'],
		);
		const independent = await runSavedPublish(root, host);
		t.deepEqual(independent.blockers, denied.blockers);
		t.is(calls.length, 2);
		t.deepEqual(await liveTree(root), manual);
		await fs.writeFile(code, bytes);
		await fs.writeFile(binary, originalBinary);
		await recover(first.commitId, 'undo', commit);
		t.deepEqual(await liveTree(root), pristine);
	},
);

test.serial(
	'workflow revocation at exclusive acquisition cannot commit through an unchanged low-level host',
	async (t) => {
		const { host, root, commit } = await authorFixture(t);
		const before = await liveTree(root);
		commit.acquireExclusive = async () => {
			delete host.workflow;
			return { current: () => true, async release() {} };
		};
		const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
		t.is(result.status, 'blocked');
		t.truthy(result.draftId);
		t.deepEqual(await liveTree(root), before);
	},
);

test.serial('T1 policy errors, missing preview and independent checks are collected before any edit', async (t) => {
	const { host, root, commit, calls } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	commit.publish.packages = [];
	commit.publish.isolation.delayedWrites = false;
	host.workflow!.check = async () => [
		{ code: 'font_required', target: 'assets', candidates: [], next: 'Supply font.' },
	];
	const result = await runAuthoring(root, edit, host);
	t.deepEqual(result.blockers.map((b) => b.code).sort(), [
		'font_required',
		'isolation_required',
		'package_not_allowed',
		'preview_required',
	]);
	t.falsy(result.draftId);
	t.is(calls.length, 0);
	t.deepEqual(await liveTree(root), before);
});

test.serial('legacy CLI publication requires actual absence of a profile', async (t) => {
	const { root, commit } = await authorFixture(t);
	const invoke = () =>
		spawnSync(process.execPath, [cli, 'publish', root, '--no-plugins', '--json'], { encoding: 'utf8' });
	await fs.writeFile(commit.publish.profilePath, '{');
	const before = await liveTree(root);
	t.is(invoke().status, 1);
	t.deepEqual(await liveTree(root), before);
	await fs.unlink(commit.publish.profilePath);
	const legacy = invoke();
	t.is(legacy.status, 0, legacy.stderr);
	t.true(JSON.parse(legacy.stdout).success);
	t.true((await fs.stat(path.join(root, 'ui/Bag_fui.bytes'))).size > 0);
});

test.serial('a linked descriptor cannot bypass the caller-selected project profile', async (t) => {
	const { root, base, commit } = await authorFixture(t);
	const selected = path.join(base, 'profiled');
	await fs.mkdir(selected);
	await fs.rename(commit.publish.profilePath, path.join(selected, 'openfairygui.json'));
	try {
		await fs.symlink(commit.publish.projectPath, path.join(selected, 'Game.fairy'), 'file');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
		t.pass('Host does not permit symlink creation.');
		return;
	}
	const before = await liveTree(root);
	const run = spawnSync(process.execPath, [cli, 'publish', selected, '--no-plugins', '--json'], { encoding: 'utf8' });
	t.is(run.status, 1);
	t.deepEqual(await liveTree(root), before);
});

for (const boundary of ['permission', 'roots', 'store', 'mutation', 'release', 'unchanged'] as const) {
	test.serial(`T5 P0: distinct outer grant stays live through exclusive ${boundary}`, async (t) => {
		const { root, host, commit, base } = await authorFixture(t);
		const roots = [root];
		host.allowedProjectRoots = roots;
		commit.author = { ...host, allowedProjectRoots: [root] };
		const before = await liveTree(root);
		let releases = 0;
		commit.acquireExclusive = async () => {
			if (boundary === 'permission') host.permissionId = 'withdrawn';
			if (boundary === 'roots') roots.pop();
			if (boundary === 'store') host.privateRoot = path.join(base, 'different');
			return {
				current() {
					if (
						boundary === 'mutation' &&
						readFileSync(path.join(root, 'assets/Bag/Panel.xml'), 'utf8').includes('Reward')
					)
						host.permissionId = 'withdrawn';
					return true;
				},
				async release() {
					releases++;
					if (boundary === 'release') host.permissionId = 'withdrawn';
				},
			};
		};
		const result = await runAuthoring(root, { ...edit, mode: boundary === 'mutation' ? 'publish' : 'save' }, host);
		t.is(releases, 1);
		t.truthy(result.draftId);
		t.is(result.status, boundary === 'unchanged' ? 'committed' : 'blocked');
		if (boundary === 'mutation') {
			t.is(result.outcome, 'unknown');
			assert(result.commitId);
			await t.throwsAsync(fs.stat(path.join(root, 'ui')), { code: 'ENOENT' });
			commit.acquireExclusive = async () => ({ current: () => true, async release() {} });
			await recover(result.commitId, 'rollback', commit);
		} else if (boundary === 'release' || boundary === 'unchanged') {
			t.is(result.outcome, 'committed');
			assert(result.commitId);
			return;
		} else t.deepEqual(await fs.readdir(commit.journalRoot), []);
		t.deepEqual(await liveTree(root), before);
	});
}

for (const boundary of ['first verify', 'second verify', 'dispatch', 'job guard'] as const) {
	test.serial(`T5 P1 dispatch: withdraw a split author grant at ${boundary}`, async (t) => {
		const { root, host, commit, base } = await authorFixture(t);
		commit.author = { ...host, allowedProjectRoots: [root] };
		const before = await liveTree(root);
		const native = mock.method(Document.prototype, 'transform');
		t.teardown(() => native.mock.restore());
		const job = host.workflow!.job!;
		let releases = 0,
			checks = 0;
		host.workflow!.job = async (input) => {
			const prepared = await job(input);
			const lease = await prepared.host.acquire();
			if (boundary === 'job guard') prepared.host.authorized = () => checks < 2;
			lease.release = async () => {
				releases++;
			};
			lease.verify = async () => {
				await Promise.resolve();
				checks++;
				if (boundary === 'first verify' && checks === 1) delete host.workflow;
				if (boundary === 'second verify' && checks === 2) host.permissionId = 'revoked';
				return true;
			};
			// Trigger after both asynchronous checks, during final deadline setup, without changing the lease.
			if (boundary === 'dispatch')
				Object.defineProperty(lease, 'timeoutMs', {
					get() {
						if (checks === 2) host.allowedProjectRoots = [];
						return 8000;
					},
				});
			return prepared;
		};
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked');
		t.is(native.mock.callCount(), 0);
		t.truthy(result.draftId);
		t.is(releases, 1);
		t.deepEqual(
			(await fs.readdir(base, { recursive: true })).filter((name) => /\.(bytes|cs)$/.test(name)),
			[],
		);
		t.is(checks, boundary === 'first verify' ? 1 : 2);
		t.deepEqual(await liveTree(root), before);
	});
}

function consumerFixture(t: ExecutionContext, configure?: (doc: Document) => void) {
	return authorFixture(t, 'native', 'none', (doc, profile) => {
		profile.outputs[0].template = '{package}_fui.bytes';
		for (const rule of profile.outputs.slice(1)) rule.packages = ['Bag'];
		const panel = doc.getRoot().getPackage('Bag')!.listComponents()[0];
		panel.addTransition(
			doc
				.createTransition('intro')
				.addItem(
					doc
						.createTransitionItem()
						.setTargetId('txt')
						.setActionType(TransitionActionType.Alpha)
						.setDuration(12)
						.setTween(true)
						.setStartValue(['0'])
						.setEndValue(['1']),
				),
		);
		const shop = doc.createPackage('Shop').setId('shop0001').setGenCode(false);
		const owner = doc.createComponent('Store').setId('shop').setPath('/').setSize(32, 16).setExported(true);
		owner.addChild(
			doc.createGComponent('purchase').setId('buy').setPackageId('bag00001').setSrc('panel').setSize(32, 16),
		);
		shop.addResource(owner);
		configure?.(doc);
	});
}

test.serial('T5 P1 API: retiming an exported transition rebuilds its owner only', async (t) => {
	const { host, root, calls } = await consumerFixture(t);
	const result = await runAuthoring(
		root,
		{
			component: edit.component,
			transitions: { intro: { target: 'title', duration: '0.6s', ease: 'QuadOut', alpha: [0, 0.75] } },
		},
		host,
	);
	t.is(result.status, 'committed', JSON.stringify(result));
	t.deepEqual(calls, [['bag00001/panel'], ['bag00001/panel']]);
	t.deepEqual(await fs.readdir(path.join(root, 'ui')), ['Bag_fui.bytes']);
});

test.serial('T5 P1 API: adding a named transition member still rebuilds exported consumers', async (t) => {
	const { host, root, calls, commit } = await consumerFixture(t);
	commit.publish.packages.push('Shop');
	const result = await runAuthoring(
		root,
		{
			component: edit.component,
			transitions: { outro: { target: 'title', duration: '0.6s', ease: 'QuadOut', alpha: [1, 0] } },
		},
		host,
	);
	t.is(result.status, 'committed', JSON.stringify(result));
	t.deepEqual(calls, [['type:bag00001/panel'], ['type:bag00001/panel']]);
	t.deepEqual((await fs.readdir(path.join(root, 'ui'))).sort(), ['Bag_fui.bytes', 'Shop_fui.bytes']);
});

test.serial('T5 P1 scope: missing publisher and saved selection expansion are independent decisions', async (t) => {
	const { host, root, calls, commit } = await consumerFixture(t);
	commit.publish.packages.push('Shop');
	delete host.workflow!.job;
	const before = await liveTree(root);
	const result = await runSavedPublish(root, host);
	t.is(result.status, 'blocked');
	t.deepEqual(
		result.blockers.map((b) => b.code).sort(),
		['publisher_required', 'scope_unknown'],
		JSON.stringify(result),
	);
	t.is(calls.length, 0);
	t.deepEqual(await liveTree(root), before);
});

test.serial(
	'T5 P1 scope: saved selection expansion still reports the authorized bitmap font atlas requirement',
	async (t) => {
		const { host, root, calls, commit } = await consumerFixture(t, (doc) => {
			const bag = doc.getRoot().getPackage('Bag')!;
			bag.addResource(
				doc
					.createFontResource('Digits')
					.setId('font0001')
					.setPath('/')
					.setFileName('Digits.fnt')
					.setExported(true),
			);
			bag.addResource(
				doc
					.createImageResource('glyph')
					.setId('glyph001')
					.setPath('/')
					.setFileName('glyph.png')
					.setWidth(1)
					.setHeight(1),
			);
		});
		commit.publish.packages.push('Shop');
		await fs.writeFile(path.join(root, 'assets/Bag/Digits.fnt'), 'char id=65 img=glyph001');
		await fs.writeFile(
			path.join(root, 'assets/Bag/glyph.png'),
			Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
				'base64',
			),
		);
		const before = await liveTree(root);
		const result = await runSavedPublish(root, host);
		t.is(result.status, 'blocked');
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
		t.deepEqual(result.blockers.map(({ code, target }) => `${code}:${target}`).sort(), [
			'output_required:Bag/atlas',
			'scope_unknown:packages',
		]);
	},
);

test.serial('T5 P1 scope: unknown scope carries the safe full proposal only as candidates', async (t) => {
	const { host, root, calls, commit } = await authorFixture(t, 'native', 'none', (doc) => {
		doc.getRoot().getPackage('Bag')!.setPublishName('not,portable');
	});
	commit.publish.allowFull = true;
	const before = await liveTree(root);
	const result = await runAuthoring(root, edit, host);
	t.is(result.status, 'blocked');
	t.deepEqual(
		result.blockers.filter((b) => b.code === 'scope_unknown').map((b) => b.candidates),
		[['Bag']],
		JSON.stringify(result),
	);
	t.falsy(result.draftId);
	t.is(calls.length, 0);
	t.deepEqual(await liveTree(root), before);
});

test.serial('T5 P1 scope: a T1 isolation denial does not hide a calculable selection expansion', async (t) => {
	const { host, root, calls, commit } = await consumerFixture(t);
	commit.publish.packages.push('Shop');
	commit.publish.isolation.delayedWrites = false;
	const result = await runSavedPublish(root, host);
	t.is(result.status, 'blocked');
	t.deepEqual(result.blockers.map((b) => b.code).sort(), ['isolation_required', 'scope_unknown']);
	t.is(calls.length, 0);
});

test.serial('T5 P1 scope: do not return a partial full proposal with unsafe package names', async (t) => {
	const { host, root, calls } = await authorFixture(t, 'native', 'none', (doc) => {
		doc.createPackage('-bad').setId('other001');
	});
	const result = await runAuthoring(root, edit, host);
	t.is(result.status, 'blocked');
	t.deepEqual(
		result.blockers.filter((b) => b.code === 'scope_unknown').map((b) => b.candidates),
		[[]],
		JSON.stringify(result),
	);
	t.is(calls.length, 0);
});

test.serial('T5 P1 ownership: late changes still stop promotion under the exclusive recheck', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t);
	const adopted = await runSavedPublish(root, host);
	t.is(adopted.status, 'committed');
	const manual = path.join(root, 'code/Bag/UI_Panel.cs');
	const before = await liveTree(root);
	const acquire = commit.acquireExclusive;
	commit.acquireExclusive = async (id, action) => {
		await fs.appendFile(manual, '// concurrent edit\n');
		return acquire(id, action);
	};
	const result = await runAuthoring(root, edit, host);
	t.is(result.status, 'blocked');
	t.truthy(result.draftId);
	t.is(calls.length, 2);
	const key = path.relative(root, manual);
	before[key] = Buffer.from(Buffer.from(before[key], 'base64').toString() + '// concurrent edit\n').toString(
		'base64',
	);
	t.deepEqual(await liveTree(root), before);
});

for (const fault of ['none', 'gear value', 'gear controller', 'PNG drift'])
	test.serial(`final reward state: native verification, adoption and commit / ${fault}`, async (t) => {
		const { root, base } = await authorFixture(t);
		const io = new NodeIO();
		const doc = await io.readProject(await createRewardPanelProject(base), { hydrateResourceBytes: true });
		doc.getRoot()
			.setProjectType(ProjectType.Unity)
			.setSettings({ common: {}, adaptation: {}, publish: { path: 'ui', codeGeneration: { codePath: 'code' } } });
		await fs.rm(path.join(root, 'assets'), { recursive: true });
		const fairy = path.join(root, 'Game.fairy');
		await io.writeProject(doc, fairy);
		const profilePath = path.join(root, 'openfairygui.json');
		const profile = JSON.parse(await fs.readFile(profilePath, 'utf8'));
		profile.outputs = [
			{ role: 'resource', owner: 'package', template: '{package}_fui.bytes', required: true },
			{ role: 'atlas', owner: 'package', template: 'Shared_atlas0.png', packages: ['Shared'], required: true },
		];
		await fs.writeFile(profilePath, JSON.stringify(profile));
		const { host, commit, calls } = await authorTestHost(base);
		commit.publish.packages = ['Main'];
		host.workflow!.check = async (_mode, plan) => {
			if (!plan) return [];
			t.deepEqual(plan?.loadPackages, ['Main', 'Shared']);
			t.deepEqual(plan?.publishPackages, ['Main']);
			return [];
		};
		const before = await liveTree(root);
		const job = host.workflow!.job!;
		let mutated = false;
		if (fault !== 'none')
			host.workflow!.job = async (input) => {
				if (fault === 'PNG drift') {
					await fs.appendFile(path.join(root, 'assets/Shared/red.png'), 'changed');
					return job(input);
				}
				const isolated = await job(input);
				const lease = await isolated.host.acquire();
				lease.drain = async () => {
					const file = path.join(isolated.sandbox.resourceRoot, 'Main_fui.bytes');
					const bytes = await fs.readFile(file);
					const value = fault === 'gear value' ? Buffer.from('未达成') : Buffer.from([6, 0, 0, 0, 3]); // text gear, controller index 0, three pages
					const index = bytes.indexOf(value);
					assert(index >= 0 && index === bytes.lastIndexOf(value));
					if (fault === 'gear value') Buffer.from('不可用').copy(bytes, index);
					else bytes.writeInt16BE(7, index + 1);
					await fs.writeFile(file, bytes);
					mutated = true;
					return true;
				};
				return isolated;
			};
		const result = await runAuthoring(
			root,
			{
				...rewardPanelRequest,
				mode: 'publish',
				patch: [{ kind: 'set', target: 'title', props: { alpha: 0.3 } }],
			},
			host,
		);
		if (fault === 'PNG drift') {
			t.is(result.status, 'blocked');
			t.truthy(result.draftId);
			t.is(calls.length, 1);
			await t.throwsAsync(fs.stat(path.join(root, 'ui')), { code: 'ENOENT' });
			return;
		}
		if (fault !== 'none') {
			t.true(mutated, JSON.stringify(result));
			t.like(result, { status: 'blocked', blockers: [{ code: 'verification_failed' }] });
			t.deepEqual(await liveTree(root), before);
			return;
		}
		t.is(result.status, 'committed', JSON.stringify(result));
		assert(result.commitId);
		t.deepEqual(calls, [['type:pkgdemo1/reward01'], ['type:pkgdemo1/reward01']]);
		const decoded = await io.readBinary(path.join(root, 'ui/Main_fui.bytes'), { strictReferences: true });
		for (const source of [await io.readProject(fairy), decoded]) {
			const panel = liftDocumentToUamProject(source)
				.packages.find((p) => p.name === 'Main')!
				.resources.find((r) => r.id === 'reward01');
			assert(panel?.kind === 'component');
			const {
				controllers: [controller],
				displayList,
				transitions,
			} = panel.component;
			t.is(controller.name, 'rewardState');
			t.deepEqual(
				controller.pages.map((p) => p.name),
				['Locked', 'Claimable', 'Claimed'],
			);
			const pages = controller.pages.map((p) => p.id);
			const gears = displayList.find((n) => n.name === 'claimButton')!.gears;
			const text = gears.find((g) => g.kind === 'text')!,
				look = gears.find((g) => g.kind === 'look')!;
			const mark = displayList.find((n) => n.name === 'claimedMark')!.gears.find((g) => g.kind === 'display')!;
			for (const gear of [text, look, mark]) t.is(gear.controllerName, 'rewardState');
			t.deepEqual(
				text.states.map((s) => s.pageId),
				pages,
			);
			t.deepEqual(
				text.states.map((s) => s.value?.text),
				['未达成', '领取奖励', '已领取'],
			);
			t.deepEqual(
				look.states.map((s) => [s.pageId, s.value?.grayed, s.value?.touchable]),
				[
					[pages[0], true, false],
					[pages[1], false, true],
					[pages[2], true, false],
				],
			);
			t.deepEqual(mark.visibleOnPageIds, [pages[2]]);
			t.is(transitions[0].name, 'intro');
			t.is(transitions[0].items.length, 2);
			t.is(displayList.find((n) => n.name === 'title')!.alpha, source === decoded ? Math.fround(0.3) : 0.3);
		}
		await recover(result.commitId, 'undo', commit);
		t.deepEqual(await liveTree(root), before);
	});

test.serial('final same resource ID in another package is a real retarget', async (t) => {
	const { host, root, calls } = await authorFixture(t, 'native', 'none', (doc, profile) => {
		const bag = doc.getRoot().getPackage('Bag')!.setGenCode(false);
		profile.outputs = [{ role: 'resource', owner: 'package', template: '{package}_fui.bytes', required: true }];
		const panel = bag.listComponents()[0];
		for (const pkg of [bag, doc.createPackage('Other').setId('other001')])
			pkg.addResource(doc.createComponent('Card').setPath('/').setId('card').setSize(4, 4).setExported(true));
		panel.addChild(doc.createGComponent('card').setId('item').setSrc('card').setSize(4, 4));
	});
	const result = await runAuthoring(
		root,
		{
			component: edit.component,
			patch: [
				{ kind: 'replace', target: 'card', child: { kind: 'component', name: 'card', resource: 'Other/Card' } },
			],
		},
		host,
	);
	t.is(result.status, 'committed', JSON.stringify(result));
	t.deepEqual(calls, [['type:bag00001/panel'], ['type:bag00001/panel']]);
	const decoded = await new NodeIO().readBinary(path.join(root, 'ui/Bag_fui.bytes'));
	const child = decoded
		.getRoot()
		.getPackage('Bag')!
		.listComponents()
		.find((c) => c.getId() === 'panel')!
		.listChildren()[1] as ReturnType<Document['createGComponent']>;
	t.is(child.getPackageId(), 'other001');
	t.is(child.getSrc(), 'card');
});
for (const visibility of ['new', 'unreachable', 'referenced', 'exported'])
	test.serial(`final effective target: ${visibility}`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'none', (doc, profile) => {
			const pkg = doc.getRoot().getPackage('Bag')!.setGenCode(false);
			profile.outputs = profile.outputs.slice(0, 1);
			if (visibility !== 'exported') pkg.listComponents()[0].setExported(false);
			if (visibility === 'referenced')
				pkg.addResource(
					doc
						.createComponent('Owner')
						.setId('owner')
						.setPath('/')
						.setSize(32, 16)
						.setExported(true)
						.addChild(doc.createGComponent('instance').setSrc('panel').setId('inst').setSize(32, 16)),
				);
		});
		const before = await liveTree(root);
		const result = await runAuthoring(
			root,
			visibility === 'new'
				? {
						component: 'Bag/NewPanel',
						create: { size: [120, 80] },
						children: [{ kind: 'text', name: 'title' }],
					}
				: edit,
			host,
		);
		if (visibility === 'new' || visibility === 'unreachable') {
			t.like(result, { status: 'blocked', blockers: [{ code: 'target_unpublished' }] });
			t.falsy(result.draftId);
			t.is(calls.length, 0);
			t.deepEqual(await liveTree(root), before);
		} else {
			t.is(result.status, 'committed', JSON.stringify(result));
			const decoded = await new NodeIO().readBinary(path.join(root, 'ui/Bag_fui.bytes'));
			const panel = decoded
				.getRoot()
				.getPackage('Bag')!
				.listComponents()
				.find((c) => c.getId() === 'panel')!;
			t.is(panel.getExported(), visibility === 'exported');
			t.is((panel.listChildren()[0] as ReturnType<Document['createGTextField']>).getText(), 'Reward');
		}
	});
test.serial('final identical publish retry: SDK and CLI require recovery before no-op', async (t) => {
	const { host, root, base, commit, calls } = await authorFixture(t);
	const xml = path.join(root, 'assets/Bag/Panel.xml');
	const acquire = commit.acquireExclusive;
	commit.acquireExclusive = async () => ({
		current: () => !readFileSync(xml, 'utf8').includes('Reward'),
		async release() {},
	});
	const result = await runAuthoring(root, edit, host);
	assert(result.commitId, JSON.stringify(result));
	t.is(result.status, 'blocked');
	t.regex(readFileSync(xml, 'utf8'), /Reward/);
	await t.throwsAsync(fs.stat(path.join(root, 'ui/Bag_fui.bytes')), { code: 'ENOENT' });
	commit.acquireExclusive = acquire;
	let checks = 0;
	host.workflow!.check = async () => {
		checks++;
		return [];
	};
	const blocked = { status: 'blocked', commitId: result.commitId, blockers: [{ code: 'recovery_required' }] };
	t.like(await runAuthoring(root, edit, host), blocked);
	t.like(await profileCli(base, 'author', '--mode', 'publish'), { status: 1, success: false, result: blocked });
	await recover(result.commitId, 'resume', commit);
	t.is((await runAuthoring(root, edit, host)).status, 'unchanged');
	t.like(await profileCli(base, 'author'), { status: 0, result: { status: 'unchanged' } });
	t.is(checks, 0);
	t.is(calls.length, 2);
});

test.serial('final diagnostics: invalid data fails without observing getters', async (t) => {
	const { host, root } = await authorFixture(t);
	const invalid = await runAuthoring(
		root,
		{
			...edit,
			get mode(): never {
				throw new Error('private getter');
			},
		},
		host,
	);
	t.like(invalid, { status: 'blocked', blockers: [{ code: 'invalid_request' }] });
	t.false(JSON.stringify(invalid).includes('private getter'));
});
test.serial('final diagnostics: source planning failure is distinct', async (t) => {
	const { host, root, commit } = await authorFixture(t);
	const save = { ...edit, mode: 'save' as const };
	const prior = await runAuthoring(root, save, host);
	assert(prior.commitId);
	await fs.writeFile(path.join(commit.journalRoot, prior.commitId, 'transaction.json'), 'corrupt');
	const request = { ...save, patch: [{ kind: 'set' as const, target: 'title', props: { text: 'Next' } }] };
	const before = await liveTree(root);
	const blocked = await runAuthoring(root, request, host);
	t.like(blocked, { status: 'blocked', blockers: [{ code: 'source_planning_failed' }] });
	t.deepEqual(await liveTree(root), before);
});

test.serial('final diagnostics: throwing private observer cannot mask failed verification', async (t) => {
	const { host, root } = await authorFixture(t);
	const job = host.workflow!.job!;
	host.workflow!.job = async (input) => {
		const isolated = await job(input);
		const lease = await isolated.host.acquire();
		lease.drain = async () => {
			await fs.unlink(path.join(isolated.sandbox.resourceRoot, 'Bag_fui.bytes'));
			return true;
		};
		return isolated;
	};
	host.workflow!.diagnose = () => {
		throw new Error('private observer');
	};
	const result = await runAuthoring(root, edit, host);
	t.like(result, { status: 'blocked', blockers: [{ code: 'verification_failed' }] });
	t.false(JSON.stringify(result).includes('private observer'));
});

for (const [setting, value, child] of [
	['memberNamePrefix', 'bad-'],
	['classNamePrefix', '9bad'],
	['packageName', 'Game..UI'],
	['packageName', 'Game.class'],
	['memberNamePrefix', '', 'URL'],
	['memberNamePrefix', '', 'UIPackage'],
	['memberNamePrefix', '__', 'arglist'],
] as const)
	test.serial(`final built-in API stops before edit: ${setting}=${value}${child ?? ''}`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'none', (doc) => {
			const settings = doc.getRoot().getSettings();
			doc.getRoot().setSettings({
				...settings,
				publish: { ...settings.publish, codeGeneration: { codePath: 'code', [setting]: value } },
			});
			if (child)
				doc.getRoot()
					.getPackage('Bag')!
					.listComponents()[0]
					.addChild(doc.createGTextField(child).setId('link'));
		});
		const before = await liveTree(root);
		const result = await runAuthoring(root, edit, host);
		t.like(result, { status: 'blocked', blockers: [{ code: 'codegen_identifier' }] });
		t.falsy(result.draftId);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	});

test.serial('verified saved publish returns exit 3 and a blocked AuthorResult on incomplete validation', async (t) => {
	const { root, base } = await authorFixture(t);
	await fs.writeFile(path.join(root, 'assets/Bag/Panel.xml'), '<component');
	const before = await liveTree(root);
	const response = await profileCli(base, 'publish');
	t.like(response, {
		status: 3,
		success: false,
		error: { code: 'validation_incomplete' },
		result: { status: 'blocked', blockers: [{ code: 'validation_incomplete' }] },
	});
	t.deepEqual(await liveTree(root), before);
});

test.serial('CLI preview returns the image index through the bound host without private paths or writes', async (t) => {
	const { base, root } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	const response = await profileCli(base, 'author', '--mode', 'preview');
	t.like(response, {
		status: 0,
		success: true,
		result: { status: 'previewed', preview: { mode: 'web-simulation' } },
	});
	t.is(response.result.preview.images.length, 1);
	t.false(JSON.stringify(response).includes('private/'));
	t.deepEqual(await liveTree(root), before);
});

test.serial('CLI blocked preview retains actionable safe node and receiver details', async (t) => {
	const { base, root } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	const result = await profileCli(base, 'author', '--mode', 'save');
	t.like(result, {
		status: 1,
		result: {
			status: 'blocked',
			preview: {
				images: [
					{ nodes: [{ selector: 'self' }, { selector: 'title', visible: true, bounds: [0, 0, 32, 16] }] },
				],
				issues: [{ node: 1, code: 'hit_blocked', reason: 'click', observed: 0, expected: 1 }],
			},
		},
	});
	t.is(result.result.preview.issues[0].receivers[0], 'overlay');
	t.false(JSON.stringify(result).includes('private/'));
	t.deepEqual(await liveTree(root), before);
});

test('design launcher: help, JSON errors, no host by default, no path, URL or authority flags', (t) => {
	const invoke = (...args: string[]) => spawnSync(process.execPath, [cli, 'design', ...args], { encoding: 'utf8' });
	t.regex(invoke('--help').stdout, /registered design source ID/);
	for (const args of [[], ['../file'], ['https://example.invalid'], ['one', 'two'], ['one', '--upload']]) {
		const run = invoke(...args, '--json');
		t.is(run.status, 2, run.stdout + run.stderr);
		t.false(run.stdout.includes('example.invalid'));
		t.like(JSON.parse(run.stdout), { command: 'design', success: false, error: { code: 'invalid_arguments' } });
	}
	const run = invoke('missing', '--json');
	t.is(run.status, 1);
	t.like(JSON.parse(run.stdout), {
		schemaVersion: 1,
		command: 'design',
		success: false,
		result: { status: 'blocked', layers: [], assets: [] },
	});
});
