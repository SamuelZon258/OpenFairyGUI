import { mock } from 'node:test';
import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readProjectAsUam, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import test, { type ExecutionContext } from 'ava';
import {
	createNodeBackendRuntime,
	runAuthoring,
	stageAuthoring,
	type AuthorHost,
	type AuthorRequest,
} from '../src/node.js';

const request: AuthorRequest = {
	component: 'Main/RewardPanel',
	mode: 'draft',
	states: {
		rewardState: {
			Locked: { 'title.text': 'Wait' },
			Ready: { 'title.text': 'Claim' },
			Claimed: { 'title.text': 'Done' },
		},
	},
	transitions: { intro: { target: 'self', duration: '0.4s', ease: 'QuadOut', alpha: [0, 1], offsetY: [24, 0] } },
};
const xml = 'assets/Main/RewardPanel.xml';
async function files(root: string) {
	const entries: Record<string, Buffer> = {};
	for (const name of await fs.readdir(root, { recursive: true })) {
		const file = path.join(root, name);
		if ((await fs.stat(file)).isFile()) entries[name.replaceAll('\\', '/')] = await fs.readFile(file);
	}
	return entries;
}
async function fixture(t: ExecutionContext) {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-author-'));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const root = path.join(base, 'project');
	await fs.mkdir(root);
	const project = createMinimalUamProject('reward');
	const [bg, panel] = project.packages[0].resources;
	assert(bg.kind === 'image' && panel.kind === 'component');
	bg.dimensions = { width: 1, height: 1 };
	bg.sourceBytes = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
		'base64',
	);
	panel.name = 'RewardPanel';
	const fairy = path.join(root, 'Game.fairy');
	await writeProjectFromUam(new NodeIO(), project, fairy);
	await fs.writeFile(path.join(root, 'assets/Main/unowned.bin'), Buffer.from([0, 255]));
	const host: AuthorHost = {
		allowedProjectRoots: [root],
		privateRoot: path.join(base, 'private'),
		permissionId: 'test',
	};
	return { root, fairy, host, base };
}

test('draft roundtrip: only RewardPanel changes, no live writes, actual replay is unchanged', async (t) => {
	const { root, fairy, host, base } = await fixture(t);
	const before = await files(root);
	const draft = await stageAuthoring(fairy, request, host);
	assert('id' in draft, JSON.stringify(draft));
	const candidate = path.dirname(draft.projectPath);
	t.true(candidate.startsWith(host.privateRoot + path.sep));
	const after = await files(candidate);
	t.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
	t.deepEqual(
		Object.keys(after).filter((name) => !after[name].equals(before[name])),
		[xml],
	);
	t.deepEqual(await files(root), before);
	const panel = (await readProjectAsUam(new NodeIO(), draft.projectPath)).packages[0].resources.find(
		(r) => r.name === 'RewardPanel',
	);
	assert(panel?.kind === 'component');
	t.is(panel.component.controllers[0].pages.length, 3);
	t.is(panel.component.transitions[0].items[0].duration, 12);
	const replay = await runAuthoring(candidate, request, {
		...host,
		allowedProjectRoots: [candidate],
		privateRoot: path.join(base, 'replay'),
	});
	t.is(replay.status, 'unchanged', JSON.stringify(replay));
	t.deepEqual(await files(candidate), after);
	const manifest = JSON.parse(await fs.readFile(path.join(host.privateRoot, draft.id, 'manifest.json'), 'utf8'));
	t.deepEqual(manifest.changedSources, [xml]);
	t.is(manifest.digest, draft.digest);
	const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
	const entries = new Map<string, string>(manifest.files);
	for (const [name, bytes] of Object.entries(after)) t.is(entries.get(name), digest(bytes));
	const candidateDigest = () => digest(JSON.stringify({ baseline: draft.baseline, files: [...entries] }));
	t.is(candidateDigest(), draft.digest);
	entries.set(xml, digest(before[xml]));
	t.not(candidateDigest(), draft.digest);
});

test('new session stale baseline: revision zero cannot authorize a previous plan after human movement', async (t) => {
	const { root, fairy, host } = await fixture(t);
	const plan = await runAuthoring(root, { ...request, mode: 'plan' }, host);
	assert(plan.status === 'planned' && plan.draftId, JSON.stringify(plan));
	const edit = await readProjectAsUam(new NodeIO(), fairy);
	const panel = edit.packages[0].resources.find((r) => r.kind === 'component');
	assert(panel?.kind === 'component');
	panel.component.displayList[1].position.x = 99;
	await writeProjectFromUam(new NodeIO(), edit, fairy);
	const runtime = createNodeBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fairy });
	assert(opened.ok);
	t.is(opened.data.revision, 0);
	await runtime.closeSession({ sessionId: opened.data.sessionId });
	const afterHumanEdit = await files(root);
	const result = await runAuthoring(fairy, request, { ...host, planId: plan.draftId });
	t.is(result.status, 'blocked');
	t.is(result.blockers[0]?.code, 'stale_baseline');
	t.deepEqual(await files(root), afterHumanEdit);
});

test('plan handles cannot authorize another request, permission, root set or unknown file set', async (t) => {
	const { root, host, base } = await fixture(t);
	const other = path.join(base, 'identical');
	await fs.cp(root, other, { recursive: true });
	host.allowedProjectRoots = [root, other];
	const plan = await runAuthoring(root, { ...request, mode: 'plan' }, host);
	assert(plan.draftId, JSON.stringify(plan));
	t.is((await runAuthoring(other, request, { ...host, planId: plan.draftId })).blockers[0]?.code, 'stale_baseline');
	const bound = { ...host, planId: plan.draftId };
	for (const result of [
		await runAuthoring(root, request, { ...bound, permissionId: 'other' }),
		await runAuthoring(root, request, { ...bound, allowedProjectRoots: [base] }),
		await runAuthoring(root, { ...request, states: {} }, bound),
		await runAuthoring(root, request, { ...bound, planId: '../other' }),
	])
		t.is(result.status, 'blocked');
	const draft = await runAuthoring(root, request, bound);
	t.is(draft.status, 'staged', JSON.stringify(draft));
	t.is((await runAuthoring(root, request, { ...bound, planId: draft.draftId })).status, 'blocked');
	await fs.writeFile(path.join(root, 'assets/unknown'), 'added');
	t.is((await runAuthoring(root, request, bound)).blockers[0].code, 'stale_baseline');
});

test('fail closed on unavailable modes, request authority, lock, overlapping store, links and unauthorized roots', async (t) => {
	const { root, host, base } = await fixture(t);
	const before = await files(root);
	for (const mode of ['preview', 'save', 'publish', undefined] as const)
		t.is((await runAuthoring(root, { ...request, mode }, host)).status, 'blocked');
	for (const invalid of [
		{ ...host, allowedProjectRoots: [] },
		{ ...host, privateRoot: path.join(root, 'scratch') },
		{ ...host, privateRoot: base },
	])
		t.is((await runAuthoring(root, request, invalid)).status, 'blocked');
	const lock = path.join(base, '.project.openfairygui.backend.lock');
	await fs.writeFile(lock, 'busy');
	t.is((await runAuthoring(root, request, host)).status, 'blocked');
	await fs.unlink(lock);
	t.deepEqual(await files(root), before);
	const link = path.join(root, 'assets/link');
	await fs.symlink(base, link, 'junction');
	t.is((await runAuthoring(root, request, host)).status, 'blocked');
	await fs.unlink(link);
	t.is((await runAuthoring(root, { ...request, privateRoot: root } as AuthorRequest, host)).status, 'blocked');
	t.deepEqual(await files(root), before);
});

test('incomplete sources and unknown attributes cannot be normalized away, even on the target', async (t) => {
	const { root, host } = await fixture(t);
	const file = path.join(root, xml);
	const source = await fs.readFile(file, 'utf8');
	await fs.writeFile(file, source.replace('<component ', '<component future="unknown" '));
	const before = await files(root);
	t.is((await runAuthoring(root, request, host)).status, 'blocked');
	t.deepEqual(await files(root), before);
	await fs.writeFile(file, source);
	await fs.unlink(path.join(root, 'assets/Main/images/background.png'));
	t.is((await runAuthoring(root, request, host)).status, 'blocked');
});

for (const fault of ['stale', 'extra', 'target', 'throw'] as const)
	test(`post-apply failure ${fault}: block with private recovery id and no path leaks`, async (t) => {
		const { root, host, base } = await fixture(t);
		const before = await files(root);
		host.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const save = runtime.saveSession.bind(runtime);
			runtime.saveSession = async (input) => {
				if (fault === 'throw') throw new Error(base);
				const result = await save(input);
				assert(result.ok);
				const file =
					fault === 'stale'
						? path.join(root, 'assets/Main/unowned.bin')
						: path.join(result.data.canonicalProjectPath, fault === 'extra' ? 'foreign' : xml);
				await fs.appendFile(file, 'tamper');
				return result;
			};
			return runtime;
		};
		const result = await runAuthoring(root, request, host);
		t.is(result.status, 'blocked');
		assert(result.draftId, JSON.stringify(result));
		t.false(JSON.stringify(result).includes('private'));
		const manifest = JSON.parse(
			await fs.readFile(path.join(host.privateRoot, result.draftId, 'manifest.json'), 'utf8'),
		);
		t.is(manifest.status, 'blocked');
		if (fault === 'stale') t.is(result.blockers[0].code, 'stale_baseline');
		else t.deepEqual(await files(root), before);
	});

const create: AuthorRequest = {
	component: 'Main/NewPanel',
	mode: 'draft',
	create: { size: [120, 80] },
	children: [{ kind: 'text', name: 'title' }],
};

for (const fault of [
	'missing XML',
	'missing occupied XML',
	'missing descriptor',
	'duplicate',
	'extra ancestor',
	'wrong XML change',
	'wrong descriptor change',
]) {
	test(`creation preview rejects ${fault} before plan or apply`, async (t) => {
		const { root, host } = await fixture(t);
		const newXml = 'assets/Main/NewPanel.xml';
		if (fault === 'missing occupied XML') await fs.writeFile(path.join(root, newXml), 'unowned');
		const before = await files(root);
		let applies = 0;
		host.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const preflight = runtime.preflightTransaction.bind(runtime);
			runtime.preflightTransaction = async (input) => {
				const result = await preflight(input);
				assert(result.ok);
				const changes = result.data.impact.files;
				const added = changes.find((item) => item.path === newXml);
				const descriptor = changes.find((item) => item.path === 'assets/Main/package.xml');
				assert(added?.change === 'added' && descriptor?.change === 'updated');
				if (fault === 'duplicate') changes.push({ ...added });
				else if (fault === 'extra ancestor')
					changes.push({ path: 'assets', kind: 'directory', change: 'added' });
				else if (fault === 'wrong XML change') added.change = 'updated';
				else if (fault === 'wrong descriptor change') descriptor.change = 'added';
				else changes.splice(changes.indexOf(fault === 'missing descriptor' ? descriptor : added), 1);
				return result;
			};
			const apply = runtime.applyTransaction.bind(runtime);
			runtime.applyTransaction = (input) => {
				applies++;
				return apply(input);
			};
			return runtime;
		};
		for (const mode of ['plan', 'draft'] as const) {
			const result = await runAuthoring(root, { ...create, mode }, host);
			t.like(result, { status: 'blocked', blockers: [{ code: 'candidate_mismatch' }] }, mode);
			t.is(result.draftId, undefined);
		}
		t.is(applies, 0);
		t.deepEqual(await files(root), before);
	});
}

for (const folder of ['Cards', 'Cards/Rewards', 'Rewards', 'Rewards/Cards'])
	test(`creation preview accepts required new parent directories ${folder} in plan and bound draft`, async (t) => {
		const { root, host } = await fixture(t);
		const nested = { ...create, component: `Main/${folder}/NewPanel` };
		const plan = await runAuthoring(root, { ...nested, mode: 'plan' }, host);
		assert(plan.status === 'planned' && plan.draftId, JSON.stringify(plan));
		const draft = await stageAuthoring(root, nested, { ...host, planId: plan.draftId });
		assert('id' in draft, JSON.stringify(draft));
		const xml = `assets/Main/${folder}/NewPanel.xml`;
		t.true((await fs.stat(path.join(path.dirname(draft.projectPath), xml))).isFile());
		await t.throwsAsync(fs.stat(path.join(root, xml)), { code: 'ENOENT' });
	});

test('create replay preserves manual placement; occupied unowned XML blocks even plan', async (t) => {
	const { root, base, host } = await fixture(t);
	const plan = await runAuthoring(root, { ...create, mode: 'plan' }, host);
	assert(plan.status === 'planned' && plan.draftId, JSON.stringify(plan));
	const draft = await stageAuthoring(root, create, { ...host, planId: plan.draftId });
	assert('id' in draft, JSON.stringify(draft));
	const edit = await readProjectAsUam(new NodeIO(), draft.projectPath);
	const panel = edit.packages[0].resources.find((r) => r.name === 'NewPanel');
	assert(panel?.kind === 'component');
	panel.component.displayList[0].position.x = 47;
	await writeProjectFromUam(new NodeIO(), edit, draft.projectPath);
	const candidate = path.dirname(draft.projectPath);
	const before = await files(candidate);
	const replay = await runAuthoring(candidate, create, {
		...host,
		allowedProjectRoots: [candidate],
		privateRoot: path.join(base, 'second'),
	});
	t.is(replay.status, 'unchanged', JSON.stringify(replay));
	t.deepEqual(await files(candidate), before);
	const file = path.join(root, 'assets/Main/NewPanel.xml');
	await fs.writeFile(file, 'unowned');
	t.like(await runAuthoring(root, { ...create, mode: 'plan' }, host), {
		status: 'blocked',
		blockers: [{ code: 'source_occupied' }],
	});
	t.is(await fs.readFile(file, 'utf8'), 'unowned');
});

test('only selected source roots are copied; links into storage or source never authorize another project', async (t) => {
	const { root, base, host } = await fixture(t);
	await fs.writeFile(path.join(root, 'Other.fairy'), 'foreign project');
	await fs.writeFile(path.join(root, 'assets-backup'), 'foreign');
	await fs.writeFile(path.join(root, 'plugin.js'), 'foreign');
	const selected = path.join(root, 'Game.fairy');
	const draft = await stageAuthoring(selected, request, host);
	assert('id' in draft, JSON.stringify(draft));
	t.deepEqual((await fs.readdir(path.dirname(draft.projectPath))).sort(), ['Game.fairy', 'assets', 'settings']);
	const link = path.join(base, 'alias');
	await fs.symlink(root, link, 'junction');
	t.is((await runAuthoring(path.join(link, 'Game.fairy'), request, host)).status, 'blocked');
	t.is(
		(await runAuthoring(selected, request, { ...host, privateRoot: path.join(link, 'private') })).status,
		'blocked',
	);
	await t.throwsAsync(fs.stat(path.join(root, 'private')), { code: 'ENOENT' });
});

test('preflight-only never applies, and an incomplete validation or permission drift stops before apply', async (t) => {
	const { root, host } = await fixture(t);
	let applies = 0;
	for (const fault of ['none', 'incomplete', 'changed']) {
		host.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const apply = runtime.applyTransaction.bind(runtime);
			runtime.applyTransaction = (input) => {
				applies++;
				return apply(input);
			};
			const preflight = runtime.preflightTransaction.bind(runtime);
			runtime.preflightTransaction = async (input) => {
				const result = await preflight(input);
				if (fault === 'changed') host.permissionId = 'new';
				return result;
			};
			const validate = runtime.validateSession.bind(runtime);
			runtime.validateSession = (input) => {
				const result = validate(input);
				if (fault === 'incomplete' && result.ok) result.data.complete = false;
				return result;
			};
			return runtime;
		};
		const result = await runAuthoring(root, { ...request, mode: fault === 'none' ? 'plan' : 'draft' }, host);
		t.is(result.status, fault === 'none' ? 'planned' : 'blocked');
		t.is(applies, 0);
	}
});

test('resource-level nine-slice impacts only the descriptor, never the image bytes', async (t) => {
	const { root, host } = await fixture(t);
	const before = await files(root);
	const draft = await stageAuthoring(
		root,
		{
			mode: 'draft',
			component: request.component,
			patch: [
				{
					kind: 'scale9',
					target: 'Main/images/background.png',
					scope: 'resource',
					insets: [0, 0, 0, 0],
					tiles: ['center'],
				},
			],
		},
		host,
	);
	assert('id' in draft, JSON.stringify(draft));
	const after = await files(path.dirname(draft.projectPath));
	t.deepEqual(
		Object.keys(after).filter((name) => !after[name].equals(before[name])),
		['assets/Main/package.xml'],
	);
	t.deepEqual(await files(root), before);
});

test('never call accessors or accept a partial preflight projection', async (t) => {
	const { root, host } = await fixture(t);
	let invokes = 0;
	const data = {
		...request,
		get mode() {
			invokes++;
			return 'draft' as const;
		},
	};
	t.is((await runAuthoring(root, data, host)).status, 'blocked');
	t.is(invokes, 0);
	host.createRuntime = (options) => {
		const runtime = createNodeBackendRuntime(options);
		const preflight = runtime.preflightTransaction.bind(runtime);
		runtime.preflightTransaction = async (input) => {
			const result = await preflight(input);
			if (result.ok)
				result.data.impact.files.push({ path: 'settings/Common.json', kind: 'file', change: 'updated' });
			return result;
		};
		return runtime;
	};
	t.is((await runAuthoring(root, request, host)).blockers[0].code, 'candidate_mismatch');
});

test('example reward panel draft changes only the panel, reopens three native bindings and replays unchanged', async (t) => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-panel-'));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const fairy = await createRewardPanelProject(base);
	const root = path.dirname(fairy);
	const before = await files(root);
	const draft = await stageAuthoring(fairy, rewardPanelRequest, {
		allowedProjectRoots: [root],
		privateRoot: path.join(base, 'private'),
		permissionId: 'test',
	});
	assert('id' in draft, JSON.stringify(draft));
	const candidate = path.dirname(draft.projectPath);
	const after = await files(candidate);
	t.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
	t.deepEqual(
		Object.keys(after).filter((name) => !after[name].equals(before[name])),
		[xml],
	);
	t.deepEqual(await files(root), before);
	const project = await readProjectAsUam(new NodeIO(), draft.projectPath);
	const panel = project.packages.find((pkg) => pkg.name === 'Main')?.resources.find((r) => r.name === 'RewardPanel');
	assert(panel?.kind === 'component');
	const { controllers, displayList, transitions } = panel.component;
	const pages = controllers[0].pages;
	t.is(controllers[0].selectedIndex, 0);
	t.deepEqual(
		pages.map((p) => p.name),
		['Locked', 'Claimable', 'Claimed'],
	);
	const [look, text, display] = displayList.flatMap((node) => node.gears);
	assert(look.kind === 'look' && text.kind === 'text' && display.kind === 'display');
	t.deepEqual(
		displayList.filter((n) => n.gears.length).map((n) => [n.name, n.gears.map((g) => g.kind)]),
		[
			['claimButton', ['look', 'text']],
			['claimedMark', ['display']],
		],
	);
	t.deepEqual(
		look.states.map((s) => [s.value?.touchable, s.value?.grayed]),
		[
			[false, true],
			[true, false],
			[false, true],
		],
	);
	t.deepEqual(
		text.states.map((s) => s.value?.text),
		['未达成', '领取奖励', '已领取'],
	);
	t.deepEqual(display.visibleOnPageIds, [pages[2].id]);
	t.deepEqual(
		transitions[0].items.map((i) => i.duration),
		[12, 12],
	);
	const replay = await runAuthoring(candidate, rewardPanelRequest, {
		allowedProjectRoots: [candidate],
		privateRoot: path.join(base, 'replay'),
		permissionId: 'test',
	});
	t.is(replay.status, 'unchanged', JSON.stringify(replay));
	t.deepEqual(await files(candidate), after);
});

for (const fault of ['duplicate', 'branch', 'favorite', 'atlas'] as const)
	test(`folder comparison rejects reopened ${fault} drift`, async (t) => {
		const { root, host } = await fixture(t);
		host.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const read = runtime.readSessionState.bind(runtime);
			let firstSession: string | undefined;
			runtime.readSessionState = (input) => {
				firstSession ??= input.sessionId;
				const result = read(input);
				if (result.ok && firstSession !== input.sessionId) {
					const folders = result.data.project.packages[0].folders;
					if (fault === 'duplicate') folders.push({ ...folders[0] });
					else if (fault === 'favorite') folders[0].favorite = true;
					else folders[0][fault] = 'other';
				}
				return result;
			};
			return runtime;
		};
		const result = await runAuthoring(root, request, host);
		t.like(result, { status: 'blocked', blockers: [{ code: 'candidate_mismatch', target: 'reopen' }] });
	});

for (const color of ['#ffffff', '#FFFFFFFF'])
	for (const existing of [true, false])
		test(`opaque white ${color} on ${existing ? 'tinted' : 'attached'} image stages and replays unchanged`, async (t) => {
			const { root, host, fairy, base } = await fixture(t);
			const project = await readProjectAsUam(new NodeIO(), fairy);
			const panel = project.packages[0].resources.find((r) => r.kind === 'component');
			const bg = panel?.component.displayList[0];
			assert(bg?.kind === 'image');
			bg.color = '#123456';
			await writeProjectFromUam(new NodeIO(), project, fairy);
			const before = await files(root);
			const input: AuthorRequest = {
				component: request.component,
				mode: 'draft',
				...(!existing
					? {
							children: [
								{ name: 'newIcon', kind: 'image' as const, resource: 'Main/images/background.png' },
							],
						}
					: {}),
				patch: [{ kind: 'set', target: existing ? 'bg' : '@newIcon', props: { color, alpha: 0.5 } }],
			};
			const draft = await stageAuthoring(root, input, host);
			assert('id' in draft, JSON.stringify(draft));
			const candidate = path.dirname(draft.projectPath);
			const reopened = await readProjectAsUam(new NodeIO(), draft.projectPath);
			const owner = reopened.packages[0].resources.find((r) => r.kind === 'component');
			t.like(
				owner?.component.displayList.find((n) => n.name === (existing ? 'bg' : 'newIcon')),
				{ kind: 'image', color: '#FFFFFF', alpha: 0.5 },
			);
			const replay = await runAuthoring(candidate, input, {
				...host,
				allowedProjectRoots: [candidate],
				privateRoot: path.join(base, 'replay'),
			});
			t.is(replay.status, 'unchanged', JSON.stringify(replay));
			t.deepEqual(await files(root), before);
		});

test.serial(
	'scratch cleanup failure preserves each primary outcome and exposes only its own non-plan locator',
	async (t) => {
		const { root, host, base } = await fixture(t);
		const unchanged: AuthorRequest = { component: request.component, mode: 'draft' };
		const blocked = { ...unchanged, component: 'Main/Missing' };
		const before = await files(root);
		const normal = await Promise.all([runAuthoring(root, unchanged, host), runAuthoring(root, blocked, host)]);
		t.deepEqual(
			normal.map((r) => r.status),
			['unchanged', 'blocked'],
		);
		t.true(normal.every((r) => !r.draftId && !r.evidence.includes('scratch_cleanup_failed')));
		t.deepEqual(await fs.readdir(host.privateRoot), []);
		const rm = fs.rm;
		const removal = mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
			if (typeof args[0] === 'string' && path.dirname(args[0]) === host.privateRoot) throw new Error(base);
			return rm(...args);
		});
		try {
			const outcomes = await Promise.all([
				runAuthoring(root, unchanged, host),
				runAuthoring(root, blocked, host),
			]);
			for (const [index, result] of outcomes.entries()) {
				const primary = normal[index];
				const { draftId, ...rest } = result;
				t.deepEqual(rest, { ...primary, evidence: [...primary.evidence, 'scratch_cleanup_failed'] });
				assert(draftId);
				t.regex(draftId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
				t.false(JSON.stringify(result).includes(base));
				t.true((await fs.stat(path.join(host.privateRoot, draftId, 'project', xml))).isFile());
				const reuse = await runAuthoring(root, index === 0 ? unchanged : blocked, { ...host, planId: draftId });
				t.is(reuse.blockers[0].code, 'stale_baseline');
			}
			t.not(outcomes[0].draftId, outcomes[1].draftId);
			t.deepEqual((await fs.readdir(host.privateRoot)).sort(), outcomes.map((r) => r.draftId!).sort());
		} finally {
			removal.mock.restore();
		}
		t.deepEqual(await files(root), before);
	},
);
