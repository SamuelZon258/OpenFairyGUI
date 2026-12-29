import { createHash } from 'node:crypto';
import test from 'ava';
import {
	ControllerActionType,
	GearType,
	GraphType,
	OverflowType,
	ScrollBarDisplayType,
	ScrollType,
	TransitionActionType,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { authorFixture, edit, liveTree } from './authoring-host.js';
import { previewControl, rewardControl, spec } from './preview-control.js';
import assert from 'node:assert/strict';
import { cp, rm, rename, readFile, appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
	captureWeb,
	collectWebObservations,
	type WebPreviewHost,
	type PreviewQuad,
	runPublisher,
	inspectOutput,
	verifyOutput,
} from '@openfairygui/functions/node';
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
	'missing expected node',
	'missing metrics',
	'empty quad',
	'invalid clip',
	'invalid input point',
	'nonfinite click',
	'outside viewport',
	'blank',
	'excluded pixels',
	'partially clipped pixels',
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
		if (fault === 'excluded pixels') control.host.allowedClips = ['title'];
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
				case 'missing expected node':
					frame.nodes[1].name = 'overlay';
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
				case 'nonfinite click':
					frame.click.y = Number.NaN;
					break;
				case 'outside viewport':
					frame.click.x = frame.viewport[0];
					break;
				case 'invalid input point':
					frame.nodes[1].x = -20;
					frame.click.x = -4;
					frame.nodes[1].width = 32;
					break;
				case 'missing metrics':
					delete frame.nodes[1].measurement;
					break;
				case 'excluded pixels':
				case 'partially clipped pixels': {
					// Preserve the click center (16,8), but leave zero or only 24 of the 64 red pixels.
					const left = fault === 'excluded pixels' ? 13 : 9;
					frame.nodes[1].clips = [rect(left, 0, 32, 16)];
					break;
				}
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
		if (['nonfinite click', 'outside viewport', 'replayed log', 'stale candidate'].includes(fault)) {
			t.is(result.blockers[0]?.code, 'preview_failed');
			t.falsy(result.preview);
			t.deepEqual(result.evidence, []);
		}
		if (fault === 'missing expected node')
			t.like(result.preview?.issues[0], {
				node: 0,
				code: 'state_mismatch',
				reason: 'missing_node',
				expected: 'title',
				observed: false,
			});
		if (fault === 'untrusted input')
			t.like(result.preview?.issues[0], {
				node: 1,
				code: 'hit_unverified',
				reason: 'trusted_input',
				observed: false,
				expected: true,
			});
		if (fault === 'excluded pixels' || fault === 'partially clipped pixels') {
			t.like(result.preview?.issues[0], { image: 0, code: 'pixel_mismatch' });
			t.deepEqual(result.evidence, []);
		}
		if (fault === 'wrong state' || fault === 'blank') {
			t.like(
				result.preview?.issues[0],
				fault === 'blank'
					? { code: 'pixel_mismatch', reason: 'visible_pixels', expected: true, observed: false }
					: { code: 'state_mismatch', reason: 'text', node: 1 },
			);
			t.deepEqual(result.evidence, []);
			t.false(JSON.stringify(result).includes('Wrong'));
		}
		t.is(commits, 0);
		host.preview = control.bind();
		const blocked = await runAuthoring(root, edit, host);
		t.is(blocked.status, 'blocked');
		t.is(commits, 0);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	});

// Only replace the external Playwright port. Real conversion, capture persistence, reread and gate checks.
for (const fault of ['blank', 'untrusted', 'invisible'] as const)
	test(`bound Web observations retain attributable ${fault} diagnostics, never approval`, async (t) => {
		const { root, base, host, calls } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		const control = await previewControl();
		const bytes = Buffer.from('synthetic pin');
		const pin = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
		control.host.runtime = {
			laya: '3.3.10',
			scripts: [pin.sha256],
			fairyGUI: pin.sha256,
			font: pin.sha256,
			chromium: 'fixture',
			pixelRatio: 1,
		};
		const sample = control.host.capture;
		const results = new Map<string, string>();
		control.host.capture = async ({ captureId, spec, ...input }) => {
			const [{ nodes, click }] = await sample({ captureId, spec, ...input });
			const { background, png } = control.records.at(-1)!;
			if (fault === 'untrusted') click.trusted = false;
			if (fault === 'invisible') nodes[0].alpha = 0;
			let incomplete: 'input' | 'png' | 'runtime' | 'geometry' | undefined;
			const web: WebPreviewHost & { captureId: string } = {
				captureId,
				digest: input.digest,
				manifestDigest: input.manifestDigest,
				viewports: spec.viewports,
				clickTarget: 'title',
				features: (page) => control.host.expect(page, 0).features,
				results: base,
				laya: [pin],
				fairyGUI: pin,
				font: pin,
				browser: {
					version: () => 'fixture',
					async newContext() {
						return {
							async route() {},
							async close() {},
							async newPage() {
								const evaluations = [
									incomplete === 'runtime' ? undefined : '3.3.10',
									{
										nodes:
											incomplete === 'geometry'
												? [{ ...nodes[0], width: undefined }, nodes[1]]
												: nodes,
										x: 16,
										y: 8,
										offsetX: 0,
										offsetY: 0,
									},
									incomplete === 'input' ? undefined : click,
								];
								const images = [
									background,
									incomplete === 'png' ? Buffer.alloc(0) : fault === 'blank' ? background : png,
								];
								return {
									on() {},
									async goto() {},
									mouse: { async click() {} },
									async evaluate<T>() {
										return evaluations.shift() as T;
									},
									async screenshot() {
										return Buffer.from(images.shift()!);
									},
								};
							},
						};
					},
				},
			};
			await t.throwsAsync(captureWeb(input, spec, web), {
				message: fault === 'untrusted' ? /trusted input/ : /pixel mismatch/,
			});
			if (fault === 'blank') {
				await t.throwsAsync(collectWebObservations(input, spec, { ...web, captureId: '' }), {
					message: /capture ID/,
				});
				for (incomplete of ['input', 'png', 'runtime', 'geometry'] as const)
					await t.throwsAsync(collectWebObservations(input, spec, web));
				incomplete = undefined;
			}
			const frames = await collectWebObservations(input, spec, web);
			results.set(captureId, path.dirname(frames[0].png));
			return frames;
		};
		control.host.read = async (captureId, index) => {
			const prefix = path.join(results.get(captureId)!, String(index));
			return {
				captureId,
				frame: JSON.parse(await readFile(`${prefix}.json`, 'utf8')),
				png: await readFile(`${prefix}.png`),
				background: await readFile(`${prefix}.background.png`),
				glyphs: true,
				materials: true,
			};
		};
		const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
		assert('digest' in draft);
		const report = await verifyPreview(draft, spec, control.host);
		t.false(report.ok);
		t.deepEqual(report.evidence, []);
		t.is(report.preview?.images.length, 1, JSON.stringify(report.blockers));
		const code = fault === 'blank' ? 'pixel_mismatch' : fault === 'untrusted' ? 'hit_unverified' : 'state_mismatch';
		t.like(report.preview?.issues[0], { image: 0, code });
		host.preview = control.bind();
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked');
		t.like(result.preview?.issues[0], { image: 0, code });
		t.not(result.preview?.images[0].id, report.preview?.images[0].id);
		t.false(result.evidence.includes(result.preview!.images[0].id));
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
	control.host.readiness = async () => ({ runtime: false, fonts: false, glyphs: false, materials: false });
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

test('save-only Unity loses target inspection after exclusive preview renewal, before source mutation', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t, 'native', 'unity');
	const before = await liveTree(root);
	const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
	assert('digest' in draft);
	const changed = ['bag00001/panel'];
	const { plan } = await preflightPublish(commit.publish.projectPath, changed, commit.publish);
	assert(plan);
	const job = await host.workflow!.job!({ ...draft, plan, changed });
	let inspection = true;
	const acquire = job.host.acquire;
	job.host.acquire = async () => {
		const lease = await acquire();
		lease.inspection!.acquire = async () => ({ current: () => inspection, async release() {} });
		return lease;
	};
	const run = await runPublisher(plan, job.sandbox, job.host);
	const verified = verifyOutput(plan, run, await inspectOutput(plan, run));
	assert(verified.ok);
	const control = await previewControl('unity');
	control.host.target = { plan, verified };
	host.preview = control.bind();
	delete host.workflow!.job;
	let guards = 0,
		released = false;
	commit.acquireExclusive = async () => ({
		current() {
			if (++guards === 2) inspection = false;
			return true;
		},
		async release() {
			released = true;
		},
	});
	const result = await runAuthoring(root, { ...edit, mode: 'save' }, host);
	t.false(inspection);
	t.true(released);
	t.true(control.host.authorized());
	t.is(result.status, 'blocked');
	t.is(calls.length, 1);
	t.deepEqual(await liveTree(root), before);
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

function rect(left: number, top: number, right: number, bottom: number): PreviewQuad {
	return [
		[left, top],
		[right, top],
		[right, bottom],
		[left, bottom],
	];
}

for (const fault of [
	'missing',
	'degenerate',
	'duplicate corner',
	'empty text',
	'clipped',
	'outside owner',
	'zero alpha',
	'partial',
] as const)
	test(`reward button label: ${fault}`, async (t) => {
		const { base } = await authorFixture(t);
		const file = await createRewardPanelProject(base),
			root = path.dirname(file);
		const before = await liveTree(root);
		const draft = await stageAuthoring(file, rewardPanelRequest, {
			allowedProjectRoots: [root],
			permissionId: 'test',
			privateRoot: path.join(base, 'drafts'),
		});
		assert('digest' in draft);
		const control = await rewardControl('web');
		control.host.allowedClips = ['claimButton'];
		const capture = control.host.capture;
		control.host.capture = async (input) => {
			const frames = await capture(input);
			const button = frames[5].nodes[1],
				label = button.measurement!.label!;
			if (fault === 'missing') delete button.measurement!.label;
			if (fault === 'degenerate') label.quad = rect(0, 0, 0, 14);
			if (fault === 'duplicate corner')
				label.quad = [
					[0, 0],
					[32, 0],
					[32, 20],
					[32, 20],
				];
			if (fault === 'empty text') button.measurement!.textWidth = 0;
			if (fault === 'clipped') label.clips = [rect(33, 0, 48, 20)];
			if (fault === 'outside owner') {
				button.height = 16;
				button.quad = rect(0, 0, 32, 16);
				frames[5].click.y = 8;
				label.quad = rect(0, 16, 32, 20);
			}
			if (fault === 'zero alpha') button.alpha = 0;
			if (fault === 'partial') label.clips = [rect(1, 0, 32, 20)];
			control.records[5].frame = structuredClone(frames[5]);
			return frames;
		};
		const result = await verifyPreview(draft, control.request, control.host);
		t.is(result.ok, fault === 'partial', JSON.stringify(result.blockers));
		if (fault !== 'partial') {
			t.deepEqual(result.evidence, []);
			t.true(
				result.preview?.issues.some(
					(issue) => issue.image === 5 && issue.node === 1 && issue.severity === 'error',
				) ?? false,
			);
		}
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
	t.like(result.preview?.issues[0], {
		image: 0,
		node: 1,
		code: 'hit_blocked',
		severity: 'error',
		reason: 'click',
		expected: 1,
		observed: 0,
	});
	t.regex(result.preview!.issues[0].receivers![0], /^sha256:[a-f0-9]{64}$/);
	t.like(result.preview?.images[0].nodes[1], { selector: 'title', bounds: [0, 0, 32, 16], visible: true });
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

for (const fault of [
	'sparse viewport',
	'sparse features',
	'sparse rgb',
	'sparse frame',
	'sparse input',
	'zero samples',
	'too many samples',
	'too many nodes',
	'too many issues',
] as const)
	test(`required preview refuses ${fault} without publishing`, async (t) => {
		const { root, host, commit, calls } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		let commits = 0;
		const acquire = commit.acquireExclusive;
		commit.acquireExclusive = async (...args) => {
			commits++;
			return acquire(...args);
		};
		const control = await previewControl();
		const request = structuredClone(spec);
		const capture = control.host.capture,
			expect = control.host.expect;
		if (fault === 'sparse viewport') request.viewports = new Array(1);
		if (fault === 'too many samples') request.pages = Array(65).fill({});
		if (fault === 'sparse rgb')
			control.host.expect = (page, frame) => {
				const value = expect(page, frame);
				value.features[0].rgb = new Array(3) as [number, number, number];
				return value;
			};
		if (fault === 'sparse features')
			control.host.expect = (page, frame) => ({ ...expect(page, frame), features: new Array(1) });
		control.host.capture = async (input) => {
			if (fault === 'sparse viewport' || fault === 'zero samples') return [];
			if (fault === 'sparse frame') return new Array(1);
			const frames = await capture(input);
			const item = frames[0];
			if (fault === 'sparse input') {
				item.click.receivers = new Array(1);
				control.records[0].frame = structuredClone(item);
			}
			if (fault === 'too many nodes' || fault === 'too many issues') {
				for (let i = 0; i < (fault === 'too many nodes' ? 127 : 100); i++)
					item.nodes.push({
						...item.nodes[1],
						name: `n${i}`,
						order: i + 1,
						masked: true,
						measurement: { ...item.nodes[1].measurement!, width: 1, overflow: 'visible' },
					});
				control.records[0].frame = structuredClone(item);
			}
			return frames;
		};
		host.preview = bindPreview(request, control.host);
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked');
		if (fault.startsWith('too many')) t.is(result.blockers[0]?.code, 'preview_limit');
		if (['sparse viewport', 'sparse rgb', 'sparse features'].includes(fault)) t.is(control.captures.length, 0);
		t.is(commits, 0);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	});

for (const fault of ['replaced check', 'revoked', 'replaced readiness', 'revoked after expect'] as const)
	test(`adapter disclosure stops on ${fault}`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'web');
		const control = await previewControl();
		let disclosed = 0,
			granted = fault !== 'revoked';
		control.host.authorized = () => granted;
		const inspect = async () => {
			disclosed++;
			return control.ready;
		};
		if (fault === 'revoked') control.host.check = inspect;
		const expect = control.host.expect;
		if (fault === 'revoked after expect')
			control.host.expect = (page, frame) => {
				granted = false;
				return expect(page, frame);
			};
		host.preview = control.bind();
		if (fault === 'replaced check') control.host.check = inspect;
		if (fault === 'replaced readiness') control.host.readiness = inspect;
		const result = await runAuthoring(root, edit, host);
		t.is(disclosed, 0);
		t.is(result.status, 'blocked');
		t.is(control.captures.length, 0);
		t.is(calls.length, 0);
	});

for (const branch of ['missing', 'night'])
	test(`preview refuses unsupported branch ${branch} before conversion`, async (t) => {
		const { root, host } = await authorFixture(t, 'native', 'web', (doc, profile) => {
			profile.branch = branch;
			doc.getRoot().setBranches(['night']);
			const pkg = doc.getRoot().getPackage('Bag')!.setBranchNames(['night']);
			pkg.addResource(
				doc
					.createComponent('Badge')
					.setId('day')
					.setExported(true)
					.setPath('/')
					.setSize(20, 20)
					.setBranchItemIds(['dark']),
			);
			pkg.addResource(
				doc
					.createComponent('Badge')
					.setId('dark')
					.setExported(true)
					.setPath('/')
					.setSize(90, 90)
					.setBranch('night'),
			);
		});
		if (branch === 'missing') await rm(path.join(root, 'openfairygui.json'));
		const control = await previewControl();
		control.host.branch = branch;
		host.preview = control.bind();
		const result = await runAuthoring(root, { ...edit, mode: 'preview' }, host);
		t.is(result.blockers[0]?.code, 'preview_branch', JSON.stringify(result));
		t.falsy(result.draftId);
		t.is(control.captures.length, 0);
	});

for (const nested of [false, true])
	test(`Unity refuses a competing ${nested ? 'nested' : 'panel'} autoplay timeline before dispatch`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'unity', (doc) => {
			const pkg = doc.getRoot().getPackage('Bag')!,
				panel = pkg.listComponents()[0];
			const owner = nested ? doc.createComponent('Nested').setPath('/').setId('nested').setSize(32, 16) : panel;
			if (nested) {
				pkg.addResource(owner);
				owner.addChild(doc.createGTextField('text').setId('txt').setSize(32, 16));
				panel.addChild(doc.createGComponent('nested').setId('child').setSrc('nested'));
			}
			owner.addTransition(
				doc
					.createTransition('move')
					.setAutoPlay(true)
					.addItem(
						doc
							.createTransitionItem()
							.setActionType(TransitionActionType.XY)
							.setTargetId('txt')
							.setTween(true)
							.setDuration(12)
							.setStartValue(['0', '0'])
							.setEndValue(['10', '0']),
					),
			);
		});
		const control = await previewControl('unity');
		host.preview = control.bind();
		const result = await runAuthoring(root, edit, host);
		t.is(result.blockers[0]?.code, 'preview_timeline', JSON.stringify(result));
		t.falsy(result.draftId);
		t.is(calls.length, 0);
		t.is(control.captures.length, 0);
	});

for (const fault of [
	'missing',
	'forged',
	'stale',
	'wrong candidate',
	'wrong toolchain',
	'private workspace',
	'scroll RewardPanel',
	'scroll ClaimButton',
	'revoked inspection',
	'changed during check',
	'stale before capture',
	'stale under lease',
	'none',
] as const)
	test(`Unity Main edit with separately verified Shared artifacts: ${fault}`, async (t) => {
		const { base, root, commit, host, calls } = await authorFixture(t, 'native', 'unity', (_, profile) => {
			profile.outputs = [
				{ role: 'resource', owner: 'package', template: '{publishName}_fui.bytes', required: true },
				{
					role: 'atlas',
					owner: 'package',
					template: '{publishName}_atlas0.png',
					packages: ['Shared'],
					required: true,
				},
			];
		});
		const project = await createRewardPanelProject(base);
		if (fault === 'scroll RewardPanel' || fault === 'scroll ClaimButton') {
			const io = new NodeIO();
			const doc = await io.readProject(project);
			const main = doc.getRoot().getPackage('Main')!;
			const owner = main.getComponent(fault === 'scroll RewardPanel' ? 'RewardPanel' : 'ClaimButton')!;
			owner
				.setOverflow(OverflowType.Scroll)
				.setScrollType(ScrollType.Vertical)
				.setScrollBarDisplay(ScrollBarDisplayType.Visible)
				.setVtScrollBarRes('ui://pkgdemo1vbar');
			const scrollbar = doc
				.createComponent('VerticalBar')
				.setId('vbar')
				.setPath('/')
				.setSize(12, 120)
				.setExtensionType('ScrollBar');
			scrollbar.addChild(doc.createGGraph('bar').setId('bar').setGraphType(GraphType.Rect).setSize(12, 120));
			scrollbar.addChild(doc.createGGraph('grip').setId('grip').setGraphType(GraphType.Rect).setSize(12, 24));
			scrollbar.addTransition(
				doc
					.createTransition('move')
					.setAutoPlay(true)
					.addItem(
						doc
							.createTransitionItem()
							.setActionType(TransitionActionType.XY)
							.setTargetId('bar')
							.setTween(true)
							.setDuration(12)
							.setStartValue(['0', '0'])
							.setEndValue(['6', '0']),
					),
			);
			main.addResource(scrollbar);
			await io.writeProject(doc, project);
		}
		await rm(path.join(root, 'assets'), { recursive: true });
		await cp(path.join(path.dirname(project), 'assets'), path.join(root, 'assets'), { recursive: true });
		commit.publish.packages = ['Main'];
		const before = await liveTree(root);
		const control = await rewardControl();
		const changed = ['pkgshare/red'];
		const request: AuthorRequest = { ...rewardPanelRequest, mode: 'publish' };
		const draft = await stageAuthoring(root, rewardPanelRequest, host);
		assert('digest' in draft, JSON.stringify(draft));
		const shared = new Map<string, string>();
		if (fault !== 'missing') {
			const { plan, blockers } = await preflightPublish(commit.publish.projectPath, changed, {
				...commit.publish,
				packages: ['Shared'],
			});
			assert(plan, JSON.stringify(blockers));
			t.deepEqual(plan.publishPackages, ['Shared']);
			commit.publish.packages = ['Shared'];
			const job = await host.workflow!.job!({ ...draft, changed, plan });
			commit.publish.packages = ['Main'];
			if (fault === 'private workspace') {
				// Move only the independent job before authentication; the lease and job share this sandbox.
				const from = path.dirname(job.sandbox.logPath),
					to = path.join(host.privateRoot, path.basename(from));
				await rename(from, to);
				for (const key of ['projectPath', 'codeRoot', 'resourceRoot', 'logPath'] as const)
					job.sandbox[key] = path.join(to, path.relative(from, job.sandbox[key]));
			}
			if (fault === 'wrong toolchain') commit.toolchainId = 'test-v2';
			let active = true;
			if (fault === 'revoked inspection') {
				const acquire = job.host.acquire;
				job.host.acquire = async () => {
					const lease = await acquire();
					lease.inspection!.acquire = async () => ({ current: () => active, async release() {} });
					return lease;
				};
			}
			const run = await runPublisher(plan, job.sandbox, job.host);
			const facts = await inspectOutput(plan, run);
			const verified = verifyOutput(plan, run, facts);
			assert(verified.ok, JSON.stringify(verified));
			for (const file of verified.files) shared.set(file.path, file.digest);
			control.host.dependencies = { plan, verified: fault === 'forged' ? structuredClone(verified) : verified };
			if (fault === 'wrong candidate')
				request.patch = [{ kind: 'set', target: 'title', props: { text: 'Different' } }];
			const corrupt = () => appendFile(path.join(job.sandbox.resourceRoot, 'Shared_atlas0.png'), ' ');
			if (fault === 'revoked inspection') active = false;
			if (fault === 'changed during check')
				control.host.check = async () => {
					await corrupt();
					return control.ready;
				};
			if (fault === 'stale') await corrupt();
			if (fault === 'stale before capture') {
				const run = host.workflow!.job!;
				host.workflow!.job = async (input) => {
					await corrupt();
					return run(input);
				};
			}
			if (fault === 'stale under lease') {
				const acquire = commit.acquireExclusive;
				commit.acquireExclusive = async (...args) => {
					await corrupt();
					return acquire(...args);
				};
			}
		}
		const published: string[] = [];
		const prepare = host.workflow!.job!;
		host.workflow!.job = async (input) => {
			published.push(input.digest);
			t.deepEqual(input.plan.publishPackages, ['Main']);
			t.deepEqual(input.plan.loadPackages, ['Main', 'Shared']);
			return prepare(input);
		};
		host.preview = control.bind();
		const result = await runAuthoring(root, request, host);
		const main = calls.filter((x) => x !== changed);
		if (fault === 'none') {
			t.is(result.status, 'committed', JSON.stringify(result));
			t.is(control.captures.length, 1);
			t.is(result.preview?.images.length, 9);
			const input = control.captures[0];
			const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
			const hashes = input.assets.map(({ name, bytes }) => [name, hash(bytes)]);
			t.deepEqual(hashes, [
				...shared,
				['Main_fui.bytes', hash(await readFile(path.join(root, 'ui/Main_fui.bytes')))],
			]);
			t.is(input.manifestDigest, hash(Buffer.from(JSON.stringify(hashes))));
			t.is(input.digest, draft.digest);
			t.deepEqual(
				result.changes?.map((c) => c.path),
				['assets/Main/RewardPanel.xml', 'Main_fui.bytes'],
			);
			t.deepEqual(main, [['type:pkgdemo1/reward01'], ['type:pkgdemo1/reward01']]);
			t.is(published[0], draft.digest);
			t.not(published[1], draft.digest);
			t.is(calls.length, 3);
		} else {
			t.is(result.status, 'blocked', JSON.stringify(result));
			t.deepEqual(await liveTree(root), before);
			t.is(control.captures.length, fault === 'stale under lease' ? 1 : 0);
			if (!fault.startsWith('stale ')) {
				t.is(main.length, 0, JSON.stringify(result));
				t.is(published.length, 0);
				t.is(
					result.blockers[0]?.code,
					fault.startsWith('scroll ') ? 'preview_timeline' : 'preview_dependencies_required',
					JSON.stringify(result),
				);
				t.falsy(result.draftId);
			}
		}
	});

test('public layout diagnostics identify nested clipping, overlap and hashed unsafe names', async (t) => {
	const { host, root } = await authorFixture(t, 'native', 'web');
	const control = await previewControl();
	const capture = control.host.capture;
	control.host.capture = async (input) => {
		const frames = await capture(input);
		const item = frames[0],
			node = item.nodes[1];
		node.measurement!.label = {
			quad: [
				[24, 0],
				[40, 0],
				[40, 16],
				[24, 16],
			],
			clips: [],
			masked: false,
		};
		item.nodes.push(
			{ ...node, name: 'overlay', order: 2, measurement: undefined, text: undefined },
			{ ...node, name: 'D:/private/path', order: 3, measurement: undefined, text: undefined },
		);
		control.records[0].frame = structuredClone(item);
		return frames;
	};
	host.preview = control.bind();
	const result = await runAuthoring(root, { ...edit, mode: 'preview' }, host);
	t.is(result.status, 'previewed');
	t.like(result.preview?.issues[0], {
		node: 1,
		code: 'clipped',
		reason: 'visible_area',
		part: 'label',
		observed: 128,
		expected: 256,
	});
	t.like(result.preview?.issues[1], { reason: 'overlap', overlap: 'overlay' });
	t.regex(result.preview!.issues[2].overlap!, /^sha256:[a-f0-9]{64}$/);
	t.false(JSON.stringify(result).includes('private/'));
});

for (const clock of ['controller action', 'Gear tween'])
	test(`Unity rejects nested ${clock} before dispatch`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'unity', (doc) => {
			const pkg = doc.getRoot().getPackage('Bag')!;
			const nested = doc.createComponent('Nested').setPath('/').setId('nested').setSize(32, 16);
			pkg.listComponents()[0].addChild(doc.createGComponent('nested').setId('child').setSrc('nested'));
			pkg.addResource(nested);
			const text = doc.createGTextField('text').setId('text').setSize(32, 16);
			nested.addChild(text);
			const controller = doc
				.createController('tabs')
				.addPage(doc.createControllerPage('First').setId('one'))
				.addPage(doc.createControllerPage('Second').setId('two'));
			nested.addController(controller);
			if (clock === 'Gear tween')
				text.addGear(
					doc
						.createGear()
						.setGearType(GearType.XY)
						.setController(controller)
						.setPages('one,two')
						.setValues('0,0|4,0')
						.setTween(true),
				);
			else {
				nested.addController(
					doc.createController('other').addPage(doc.createControllerPage('Other').setId('other')),
				);
				controller.addAction(
					doc
						.createControllerAction('swap')
						.setActionType(ControllerActionType.ChangePage)
						.setControllerName('other')
						.setTargetPage('other')
						.setFromPage(['one'])
						.setToPage(['two']),
				);
			}
		});
		const control = await previewControl('unity');
		host.preview = control.bind();
		const result = await runAuthoring(root, edit, host);
		t.is(result.blockers[0]?.code, 'preview_timeline', JSON.stringify(result));
		t.falsy(result.draftId);
		t.is(calls.length, 0);
		t.is(control.captures.length, 0);
	});

test('direct preview rechecks draft grants immediately before disclosing the project', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'web');
	const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
	assert('digest' in draft);
	const control = await previewControl();
	let checks = 0;
	control.host.authorized = () => {
		host.permissionId = 'expired';
		return true;
	};
	control.host.check = async () => {
		checks++;
		return control.ready;
	};
	const result = await verifyPreview(draft, spec, control.host);
	t.false(result.ok);
	t.is(checks, 0);
	t.is(control.captures.length, 0);
});

for (const wrongTarget of [true, false])
	test(`attributable click miss: ${wrongTarget ? 'different target and center' : 'same target off center'}`, async (t) => {
		const { root, host, calls } = await authorFixture(t, 'native', 'web');
		const before = await liveTree(root);
		const control = await previewControl();
		const capture = control.host.capture;
		control.host.capture = async (input) => {
			const frames = await capture(input),
				item = frames[0];
			if (wrongTarget) {
				item.nodes.push({
					...item.nodes[0],
					name: 'overlay',
					width: 8,
					order: 2,
					quad: [
						[0, 0],
						[8, 0],
						[8, 16],
						[0, 16],
					],
				});
				item.click.target = 'overlay';
				item.click.receivers = ['overlay'];
			}
			if (!wrongTarget) item.click.y = 9;
			item.click.x = 4;
			control.records.at(-1)!.frame = structuredClone(item);
			return frames;
		};
		const draft = await stageAuthoring(root, { ...edit, mode: 'draft' }, host);
		assert('digest' in draft);
		const report = await verifyPreview(draft, spec, control.host);
		t.false(report.ok);
		t.deepEqual(report.evidence, []);
		t.like(report.preview?.images[0].nodes[1], { selector: 'title', bounds: [0, 0, 32, 16] });
		if (wrongTarget)
			t.like(
				report.preview?.issues.find((i) => i.reason === 'click_target'),
				{
					image: 0,
					node: 1,
					severity: 'error',
					observed: 'overlay',
					expected: 'title',
					receivers: ['overlay'],
				},
			);
		else
			t.like(
				report.preview?.issues.find((i) => i.reason === 'click_center_y'),
				{ image: 0, node: 1, severity: 'error', observed: 9, expected: 8 },
			);
		t.like(
			report.preview?.issues.find((i) => i.reason === 'click_center_x'),
			{ image: 0, node: 1, severity: 'error', observed: 4, expected: 16 },
		);
		host.preview = control.bind();
		const result = await runAuthoring(root, edit, host);
		t.is(result.status, 'blocked');
		t.is(result.blockers[0]?.code, 'preview_layout');
		t.falsy(result.commitId);
		t.deepEqual(result.preview?.issues, report.preview?.issues);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	});
