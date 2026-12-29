import test from 'ava';
import { authorFixture, edit, liveTree } from './authoring-host.js';
import { previewControl, spec } from './preview-control.js';
import assert from 'node:assert/strict';
import { readFile, appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runPublisher, inspectOutput, verifyOutput } from '@openfairygui/functions/node';
import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import {
	bindPreview,
	preflightPublish,
	runAuthoring,
	runSavedPublish,
	stageAuthoring,
	verifyPreview,
	type AuthorRequest,
} from '../src/node.js';

test('required unity cannot accept web or an unbound successful report', async (t) => {
	const { host, root, calls, commit } = await authorFixture(t, 'native', 'unity');
	const before = await liveTree(root);
	let commits = 0;
	const acquire = commit.acquireExclusive;
	commit.acquireExclusive = (...args) => {
		commits++;
		return acquire(...args);
	};
	host.preview = async (draft) => ({ ok: true, digest: draft.digest, evidence: ['web-simulation:1'] });
	for (const result of [await runAuthoring(root, edit, host), await runSavedPublish(root, host)]) {
		t.is(result.status, 'blocked');
		t.is(result.blockers[0]?.code, 'preview_required');
	}
	t.is(commits, 0);
	t.is(calls.length, 0);
	t.deepEqual(await liveTree(root), before);
});

for (const fault of [
	'stale pixels',
	'missing glyph',
	'missing material',
	'stale manifest',
	'stale candidate',
	'stale runtime',
	'stale page',
	'missing sample',
	'replayed log',
	'untrusted input',
	'wrong state',
	'missing metrics',
	'empty quad',
	'invalid clip',
	'invalid input point',
	'blank',
	'revocation',
] as const)
	test(`${fault} cannot pass the preview gate`, async (t) => {
		const { host, root, commit, calls } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		let commits = 0;
		const acquire = commit.acquireExclusive;
		commit.acquireExclusive = (...args) => {
			commits++;
			return acquire(...args);
		};
		const control = await previewControl();
		const capture = control.host.capture;
		control.host.capture = async (input) => {
			const frames = await capture(input);
			const record = control.records.at(-1)!;
			const frame = frames[0];
			switch (fault) {
				case 'stale pixels':
					record.png = record.background;
					break;
				case 'missing glyph':
					control.ready.glyphs = false;
					record.glyphs = false;
					break;
				case 'missing material':
					record.materials = false;
					break;
				case 'stale manifest':
					frame.manifestDigest = input.digest;
					break;
				case 'stale candidate':
					frame.digest = input.manifestDigest;
					break;
				case 'stale runtime':
					frame.runtime.font = 'd'.repeat(64);
					break;
				case 'stale page':
					frame.page = { a: 'b' };
					break;
				case 'missing sample':
					return [];
				case 'replayed log':
					record.captureId = 'old';
					break;
				case 'untrusted input':
					frame.click.trusted = false;
					break;
				case 'wrong state':
					frame.nodes[1].text = 'Wrong';
					break;
				case 'empty quad':
					frame.nodes[1].quad.splice(0);
					break;
				case 'invalid clip':
					frame.nodes[1].clips = [
						[
							[0, 0],
							[32, 0],
							[32, 16],
							[0, NaN],
						],
					];
					break;
				case 'invalid input point':
					frame.nodes[1].x = -20;
					frame.click.x = -4;
					frame.nodes[1].width = 32;
					break;
				case 'missing metrics':
					delete frame.nodes[1].measurement;
					break;
				case 'blank':
					record.background = record.png;
					break;
				case 'revocation':
					control.host.authorized = () => false;
					break;
			}
			record.frame = structuredClone(frame);
			return frames;
		};
		const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
		assert('digest' in draft);
		const result = await verifyPreview(draft, spec, control.host);
		t.false(result.ok);
		t.is(commits, 0);
		host.preview = control.bind();
		const blocked = await runAuthoring(root, edit, host);
		t.is(blocked.status, 'blocked');
		t.is(commits, 0);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	});

test('preview only: real temporary web conversion, structured image index and diagnostics without live mutation', async (t) => {
	const { host, root, calls } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	const control = await previewControl();
	host.preview = control.bind();
	const result = await runAuthoring(root, { ...edit, mode: 'preview' }, host);
	t.is(result.status, 'previewed', JSON.stringify(result));
	t.is(calls.length, 0);
	t.deepEqual(await liveTree(root), before);
	t.deepEqual(
		control.captures[0].assets.map((a) => a.name),
		['Bag.fui'],
	);
	t.true(Buffer.from(control.captures[0].assets[0].bytes).includes('Reward'));
	t.is(result.preview?.images.length, 1);
	t.deepEqual(result.preview?.issues, []);
	t.false(JSON.stringify(result).includes('private/'));
});

test('readiness gaps aggregate before apply, including a missing approved unity job on non-publishing modes', async (t) => {
	const { host, root, calls } = await authorFixture(t, 'native', 'unity');
	const control = await previewControl('unity');
	control.host.authorized = () => false;
	control.host.check = async () => ({ runtime: false, fonts: false, glyphs: false, materials: false });
	host.preview = control.bind();
	for (const mode of ['preview', 'save'] as const) {
		const result = await runAuthoring(root, { ...edit, mode }, host);
		t.deepEqual(result.blockers.map((b) => b.code).sort(), [
			'preview_authorization',
			'preview_fonts',
			'preview_glyphs',
			'preview_materials',
			'preview_runtime',
			'preview_target_required',
		]);
		t.falsy(result.draftId);
	}
	t.is(calls.length, 0);
	t.is(control.captures.length, 0);
});

test('unity verified run is reused by saved publication and edit; blocked evidence never promotes', async (t) => {
	const { root, host, calls } = await authorFixture(t, 'native', 'unity');
	const control = await previewControl('unity');
	host.preview = control.bind();
	const first = await runSavedPublish(root, host);
	t.is(first.status, 'committed', JSON.stringify(first));
	t.is(calls.length, 1);
	const second = await runAuthoring(root, edit, host);
	t.is(second.status, 'committed', JSON.stringify(second));
	t.is(calls.length, 2);
	t.is(control.captures.length, 2);
	const binary = await readFile(path.join(root, 'ui/Bag_fui.bytes'));
	const input = control.captures[1];
	t.deepEqual(
		input.assets.map((a) => a.name),
		['Bag_fui.bytes'],
	);
	t.deepEqual(Buffer.from(input.assets[0].bytes), binary);
	t.true(binary.includes('Reward'));
	const before = await liveTree(root);
	control.host.read = async () => {
		throw new Error('private/missing');
	};
	host.preview = control.bind();
	const failed = await runSavedPublish(root, host);
	t.is(failed.status, 'blocked');
	t.is(calls.length, 3);
	t.deepEqual(await liveTree(root), before);
});

test('Unity cannot substitute web log or mutate a verified job while sampling', async (t) => {
	for (const fault of ['web', 'job']) {
		const { root, host, calls } = await authorFixture(t, 'native', 'unity');
		const before = await liveTree(root);
		let file = '';
		const workflow = host.workflow!,
			job = workflow.job!;
		workflow.job = async (input) => {
			const value = await job(input);
			file = path.join(value.sandbox.resourceRoot, 'Bag_fui.bytes');
			return value;
		};
		const control = await previewControl('unity');
		const capture = control.host.capture;
		control.host.capture = async (input) => {
			const frames = await capture(input);
			if (fault === 'web') {
				frames[0].mode = 'web-simulation';
				control.records[0].frame = frames[0];
			} else await appendFile(file, ' ');
			return frames;
		};
		host.preview = control.bind();
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked');
		t.is(calls.length, 1);
		t.falsy(result.commitId);
		t.deepEqual(await liveTree(root), before);
	}
});

test('only an already verified Unity job for the exact projection permits preview and save without dispatch', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t, 'native', 'unity');
	const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
	assert('digest' in draft);
	const control = await previewControl('unity');
	const changed = ['bag00001/panel'];
	const { plan } = await preflightPublish(commit.publish.projectPath, changed, commit.publish);
	assert(plan);
	const job = await host.workflow!.job!({ ...draft, plan, changed });
	const run = await runPublisher(plan, job.sandbox, job.host);
	const verified = verifyOutput(plan, run, await inspectOutput(plan, run));
	assert(verified.ok);
	const before = await liveTree(root);
	delete host.workflow!.job;
	for (const forged of [true, false]) {
		control.host.target = { plan, verified: forged ? structuredClone(verified) : verified };
		host.preview = control.bind();
		const result = await runAuthoring(root, { ...edit, mode: 'preview' }, host);
		t.is(result.status, forged ? 'blocked' : 'previewed', JSON.stringify(result));
		t.deepEqual(await liveTree(root), before);
	}
	const binary = path.join(job.sandbox.resourceRoot, 'Bag_fui.bytes');
	const bytes = await readFile(binary);
	await appendFile(binary, ' ');
	const stale = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.falsy(stale.draftId);
	t.is(stale.blockers[0]?.code, 'preview_target_required');
	await writeFile(binary, bytes);
	const mismatch = await runAuthoring(
		root,
		{
			component: edit.component,
			mode: 'save',
			patch: [{ kind: 'set', target: 'title', props: { text: 'not this draft' } }],
		},
		host,
	);
	t.is(mismatch.blockers[0]?.code, 'preview_target_required');
	t.falsy(mismatch.draftId);
	const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.is(result.status, 'committed', JSON.stringify(result));
	t.is(calls.length, 1);
	t.deepEqual(
		result.changes?.map((c) => c.root),
		['source'],
	);
	await appendFile(path.join(job.sandbox.resourceRoot, 'Bag_fui.bytes'), ' ');
	t.false((await verifyPreview(draft, spec, control.host)).ok);
});

test('the public reward draft actually converts the paired package graph and atlas in memory', async (t) => {
	const { base } = await authorFixture(t);
	const project = await createRewardPanelProject(base);
	const root = path.dirname(project);
	const before = await liveTree(root);
	const control = await previewControl();
	control.host.packages = ['Shared', 'Main'];
	control.host.capture = async (input) => {
		control.captures.push(input);
		throw new Error('No authorized runtime');
	};
	const host = {
		allowedProjectRoots: [root],
		privateRoot: path.join(base, 'reward-drafts'),
		permissionId: 'test',
		preview: bindPreview(
			{
				component: rewardPanelRequest.component,
				pages: ['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState })),
				viewports: [[520, 420]],
				frames: [0, 6, 12],
				transition: 'intro',
			},
			control.host,
		),
	};
	const result = await runAuthoring(project, { ...rewardPanelRequest, mode: 'preview' }, host);
	t.is(result.status, 'blocked');
	t.deepEqual(
		control.captures[0]?.assets.map((a) => a.name),
		['Shared.fui', 'Main.fui', 'Shared_atlas0.png'],
		JSON.stringify(result),
	);
	t.true(Buffer.from(control.captures[0].assets[1].bytes).includes('领取奖励'));
	t.deepEqual(await liveTree(root), before);
});

const resize = (width: number): AuthorRequest => ({
	component: edit.component,
	mode: 'save',
	patch: [{ kind: 'set', target: '#txt', props: { size: { width, height: 16 } } }],
});
for (const scenario of [
	'success',
	'second failure',
	'old evidence',
	'scope expansion',
	'no progress',
	'revocation',
	'planned',
	'removed plan',
] as const)
	test(`geometry correction: ${scenario}`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		const control = await previewControl();
		const capture = control.host.capture;
		let corrections = 0;
		control.host.correct = (_, diagnostics) => {
			t.like(diagnostics.issues[0], { code: 'text_truncated', measured: [30, 12], allocated: [16, 16] });
			corrections++;
			if (scenario === 'scope expansion') return { ...edit, mode: 'save' };
			if (scenario === 'revocation') host.permissionId = 'revoked';
			return resize(scenario === 'no progress' ? 16 : 31);
		};
		control.host.capture = async (input) => {
			const frames = await capture(input);
			if (scenario === 'removed plan') delete host.planId;
			if (control.captures.length === 1 || scenario === 'second failure')
				frames[0].nodes[1].measurement!.width = 16;
			if (control.captures.length === 2 && scenario === 'old evidence')
				frames[0].digest = control.captures[0].digest;
			control.records.at(-1)!.frame = structuredClone(frames[0]);
			return frames;
		};
		host.preview = control.bind();
		const planned = scenario === 'planned' || scenario === 'removed plan';
		if (planned) host.planId = (await runAuthoring(root, { ...resize(16), mode: 'plan' }, host)).draftId;
		const result = await runAuthoring(root, resize(16), host);
		t.is(corrections, planned ? 0 : 1, JSON.stringify(result));
		t.is(calls.length, 0);
		const retried = ['success', 'second failure', 'old evidence'].includes(scenario);
		t.is(control.captures.length, retried ? 2 : 1);
		if (retried) {
			t.not(control.captures[0].digest, control.captures[1].digest);
			t.not(control.captures[0].manifestDigest, control.captures[1].manifestDigest);
			t.false(JSON.stringify(result).includes(control.captures[0].captureId));
		}
		if (scenario === 'success') {
			t.is(result.status, 'committed', JSON.stringify(result));
			t.regex(await readFile(path.join(root, 'assets/Bag/Panel.xml'), 'utf8'), /31,16/);
		} else {
			t.is(result.status, 'blocked');
			t.truthy(result.draftId);
			t.deepEqual(await liveTree(root), before);
		}
	});

test('a blocked click returns private-free structured diagnostics and the matching image index', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'web');
	const control = await previewControl();
	const capture = control.host.capture;
	control.host.capture = async (input) => {
		const frames = await capture(input);
		frames[0].click.count = 0;
		frames[0].click.receivers = ['private/receiver'];
		control.records[0].frame = frames[0];
		return frames;
	};
	host.preview = control.bind();
	const result = await runAuthoring(root, edit, host);
	t.is(result.status, 'blocked');
	t.deepEqual(result.preview?.issues, [{ image: 0, node: 1, code: 'hit_blocked', severity: 'error' }]);
	t.is(result.preview?.images[0].frame, 0);
	t.false(JSON.stringify(result).includes('private/'));
});

test('a stale session cannot replay identical candidate frames under a fresh read key', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'web');
	const control = await previewControl();
	const capture = control.host.capture;
	control.host.capture = async (input) => {
		const frames = await capture(input);
		if (control.captures.length === 2) {
			frames[0] = control.records[0].frame;
			control.records[1].frame = frames[0];
		}
		return frames;
	};
	host.preview = control.bind();
	const request = { ...edit, mode: 'preview' as const };
	t.is((await runAuthoring(root, request, host)).status, 'previewed');
	t.is((await runAuthoring(root, request, host)).status, 'blocked');
});

test('preview snapshots stay fresh across exclusive acquisition and release the lease on evidence drift', async (t) => {
	const { root, host, commit } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	const control = await previewControl();
	host.preview = control.bind();
	let releases = 0;
	commit.acquireExclusive = async () => {
		control.records[0].png = control.records[0].background;
		return {
			current: () => true,
			async release() {
				releases++;
			},
		};
	};
	const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.is(result.status, 'blocked');
	t.is(releases, 1);
	t.deepEqual(await liveTree(root), before);
});

test('direct preview rejects stale draft authority, cloned handles and missing controller pages', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'web');
	const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
	assert('digest' in draft);
	const control = await previewControl();
	t.false((await verifyPreview(structuredClone(draft), spec, control.host)).ok);
	t.false((await verifyPreview(draft, { ...spec, pages: [{ state: 'Missing' }] }, control.host)).ok);
	host.permissionId = 'revoked';
	t.false((await verifyPreview(draft, spec, control.host)).ok);
	t.is(control.captures.length, 0);
});

test('a stale target or mismatched profile cannot reach a Unity-only capture', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'unity');
	const before = await liveTree(root);
	const control = await previewControl();
	host.preview = control.bind();
	const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
	assert('digest' in draft);
	t.false((await verifyPreview(draft, spec, control.host)).ok);
	for (const mode of ['preview', 'publish', 'save'] as const) {
		const result = await runAuthoring(root, { ...edit, mode }, host);
		t.is(result.status, 'blocked');
		t.falsy(result.draftId);
	}
	t.is(control.captures.length, 0);
	t.deepEqual(await liveTree(root), before);
});
