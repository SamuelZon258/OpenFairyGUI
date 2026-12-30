import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, liftDocumentToUamProject, readProjectAsUam, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import {
	suggestScale9,
	composePopup,
	indexProject,
	compileIntent,
	planPublish,
	type AuthorRequest,
	type PopupBinding,
	type DesignLayer,
	type PreparedAsset,
} from '../src/index.js';

function frame(repeated = false) {
	const data = new Uint8Array(80 * 60 * 4);
	for (let y = 0; y < 60; y++)
		for (let x = 0; x < 80; x++) {
			const edge = x < 8 || x >= 68 || y < 6 || y >= 56;
			data.set([edge || (repeated && (x === 13 || y === 11)) ? 80 : 30, 120, 90, 255], 4 * (80 * y + x));
		}
	return data;
}
test('no guessing on ambiguous borders', (t) => {
	const clear = frame();
	t.deepEqual(suggestScale9(clear, 80, 60).insets, [8, 6, 12, 4]);
	const speck = clear.slice();
	speck[4 * (30 * 80 + 51)] = 4;
	for (const bytes of [
		frame(true),
		speck,
		clear.subarray(1),
		new Uint8Array(clear.length).fill(255),
		new Uint8Array(clear.length),
	]) {
		const result = suggestScale9(bytes, 80, 60);
		t.is(result.insets, null);
		t.truthy(result.reason);
	}
	t.is(suggestScale9(clear, 0, 60).insets, null);
});
function project(existing = false) {
	const doc = new Document();
	doc.getRoot().setProjectId('demo');
	const pkg = doc.createPackage('UI').setId('main0001');
	for (const [id, w, h] of [
		['frame', 80, 60],
		['cell', 64, 64],
		['check', 20, 20],
	] as const)
		pkg.addResource(
			doc
				.createImageResource(id)
				.setId(id)
				.setFileName(id + '.png')
				.setPath('/')
				.setWidth(w)
				.setHeight(h),
		);
	const shared = doc.createPackage('Common').setId('other001');
	const button = doc
		.createComponent('Action')
		.setId('button')
		.setPath('/')
		.setSize(140, 40)
		.setExtensionType('Button')
		.setExported(true);
	button.addChild(doc.createGTextField('title').setId('text').setText('OK').setSize(140, 40));
	shared.addResource(button);
	if (existing) pkg.addResource(doc.createComponent('Popup').setId('saved').setPath('/').setSize(300, 200));
	return liftDocumentToUamProject(doc);
}
function input(source = project()) {
	const key = { projectId: 'demo', branch: '', digest: 'current' };
	const index = indexProject(source, key);
	const layer = (id: string, bounds: DesignLayer['bounds'], asset?: string): DesignLayer => ({
		id,
		parentId: 'root',
		version: 'one',
		confidence: 1,
		bounds,
		...(asset && { asset }),
	});
	const layers = [
		layer('bg', [0, 0, 300, 200], 'frame'),
		...['a', 'b', 'c'].map((id, i) => layer(id, [38 + 80 * i, 22, 64, 64], 'cell')),
		{ ...layer('action', [80, 115, 140, 40]), style: { color: '#eeeeee' } },
		layer('mark', [240, 115, 20, 20], 'check'),
	];
	const assets: PreparedAsset[] = ['frame', 'cell', 'check'].map((ref, i) => ({
		ref,
		digest: String(i).repeat(64),
		width: [80, 64, 20][i],
		height: [60, 64, 20][i],
		source: 'project',
	}));
	const reuse = (resourceId: string, packageId = 'main0001') => ({
		query: {
			targetPackageId: 'main0001',
			purpose: packageId === 'main0001' ? ('image' as const) : ('component' as const),
		},
		selection: { key: { ...key }, identity: { packageId, resourceId, branch: '' } },
	});
	const popup: PopupBinding = {
		packageId: 'main0001',
		name: 'Popup',
		roles: { background: 'bg', slots: ['a', 'b', 'c'], claimButton: 'action', claimedMark: 'mark' },
		button: reuse('button', 'other001'),
		images: assets.map(({ ref, digest }) => ({ ref, digest, reuse: reuse(ref) })),
		grid: {
			scope: 'resource',
			ref: 'frame',
			digest: assets[0].digest,
			identity: reuse('frame').selection.identity,
			insets: [8, 6, 12, 4],
		},
	};
	const root = { ...layer('root', [0, 0, 300, 200]), parentId: null, popup };
	return { popup, layers, index, assets, compose: () => composePopup([root, ...layers], assets, index) };
}
function panel(source: UamProject) {
	const resource = source.packages.find((p) => p.id === 'main0001')!.resources.find((r) => r.name === 'Popup');
	if (resource?.kind !== 'component') throw Error('missing Popup');
	return resource;
}
function apply(t: ExecutionContext, source: UamProject, request: AuthorRequest) {
	const plan = compileIntent(source, request);
	t.deepEqual(plan.blockers, []);
	return applyUamTransaction(source, plan.operations);
}

test('preserve manual edits: three native slots, one shared button and only Claimed title color after reopen', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-popup-'));
	t.teardown(() => fs.rm(dir, { force: true, recursive: true }));
	const io = new NodeIO(),
		file = path.join(dir, 'test.fairy');
	async function reopen(source: UamProject) {
		await writeProjectFromUam(io, source, file);
		return readProjectAsUam(io, file);
	}
	const source = project();
	const { request, blockers } = input(source).compose();
	t.deepEqual(blockers, []);
	t.deepEqual(request.create, { size: [300, 200] });
	const plan = compileIntent(source, request);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(
		plan.operations.map((o) => o.kind),
		['addComponent', 'setImageResourceProps'],
	);
	const saved = await reopen(applyUamTransaction(source, plan.operations));
	t.like(saved.packages.find((p) => p.id === 'main0001')!.resources.find((r) => r.id === 'frame')!, {
		image: { scale9Grid: [8, 6, 60, 50], tileGridIndice: 16 },
	});
	const body = panel(saved).component;
	t.deepEqual(
		body.displayList.filter((n) => n.name.startsWith('slot')).map((n) => n.position),
		[
			{ x: 38, y: 22 },
			{ x: 118, y: 22 },
			{ x: 198, y: 22 },
		],
	);
	t.deepEqual(
		body.transitions.map((tr) => [
			tr.name,
			tr.items.map((i) => [i.targetNodeId, i.duration, i.startValue, i.endValue]),
		]),
		[
			[
				'intro',
				[
					['', 12, ['0'], ['1']],
					['', 12, ['-', '24'], ['-', '0']],
				],
			],
			[
				'outro',
				[
					['', 12, ['1'], ['0']],
					['', 12, ['-', '0'], ['-', '24']],
				],
			],
		],
	);
	t.deepEqual(
		body.controllers[0].pages.map((p) => p.name),
		['Locked', 'Claimable', 'Claimed'],
	);
	const manual = await reopen(
		apply(t, saved, {
			component: 'UI/Popup',
			patch: [
				{
					kind: 'set',
					target: 'claimButton',
					props: { position: { x: 97, y: 119 }, size: { width: 145, height: 41 } },
				},
			],
		}),
	);
	t.like(compileIntent(manual, request), { operations: [], blockers: [] });
	const patch: AuthorRequest = {
		component: 'UI/Popup',
		states: { rewardState: { Claimed: { 'claimButton.titleColor': '#888888' } } },
	};
	const change = compileIntent(manual, patch);
	t.deepEqual(change.blockers, []);
	t.deepEqual(
		change.operations.map((o) => o.kind),
		['updateGear'],
	);
	const result = await reopen(applyUamTransaction(manual, change.operations));
	const expected = structuredClone(manual);
	const button = panel(expected).component.displayList.find((n) => n.name === 'claimButton')!;
	const gear = button.gears.find((g) => g.kind === 'color')!;
	t.deepEqual(
		gear.states.map((s) => s.value?.color),
		['#eeeeee', '#eeeeee', '#eeeeee'],
	);
	gear.states[2].value!.color = '#888888';
	t.like(button, {
		position: { x: 97, y: 119 },
		size: { width: 145, height: 41 },
		resource: { packageId: 'other001', resourceId: 'button' },
	});
	t.is(result.packages.find((p) => p.id === 'other001')!.resources.length, 1);
	t.deepEqual(result, expected);
	t.like(compileIntent(result, patch), { operations: [], blockers: [] });
});
test('no implicit grid approval, stale selection, ambiguous layer, placeholder, or conflicting existing root', (t) => {
	const f = input();
	delete f.popup.grid;
	f.popup.button.selection.key.digest = 'old';
	f.assets[1].source = 'placeholder';
	f.layers[5].asset = 'wrong';
	const result = f.compose();
	t.is(result.request.component, '');
	t.true(result.blockers.some((b) => b.code === 'shared_scope' && b.candidates.length > 0));
	for (const target of ['action', 'a', 'mark']) t.true(result.blockers.some((b) => b.target === target));
	for (const mutate of [
		(v: typeof f) => {
			v.popup.roles.slots[0] = 'b';
		},
		(v: typeof f) => {
			v.popup.grid!.identity.resourceId = 'cell';
		},
		(v: typeof f) => {
			v.assets[0].digest = 'a'.repeat(64);
		},
		(v: typeof f) => {
			v.assets.push(v.assets[0]);
		},
		(v: typeof f) => {
			v.layers[2].bounds[0]++;
		},
		(v: typeof f) => {
			v.popup.images[1].reuse.selection.identity.resourceId = 'frame';
		},
		(v: typeof f) => {
			v.popup.grid!.insets = [40, 2, 40, 2];
		},
	]) {
		const data = input();
		mutate(data);
		t.true(data.compose().blockers.length > 0);
		t.is(data.compose().request.component, '');
	}
	const source = project(true),
		existing = input(source);
	t.true(existing.compose().blockers.length > 0);
	existing.popup.resourceId = 'saved';
	const ready = existing.compose();
	t.deepEqual(ready.blockers, []);
	t.is(ready.request.create, undefined);
	const next = apply(t, source, ready.request);
	t.is(panel(next).id, 'saved');
	const replay = input(next);
	replay.popup.resourceId = 'saved';
	t.true(replay.compose().blockers.length > 0);
	replay.popup.childIds = Object.fromEntries(panel(next).component.displayList.map((n) => [n.name, n.id]));
	const again = replay.compose();
	t.deepEqual(again.blockers, []);
	t.like(compileIntent(next, again.request), { operations: [], blockers: [] });
	replay.popup.childIds!.claimButton = 'other';
	t.true(replay.compose().blockers.length > 0);
});

test('new export is opt-in; omitted exports survive replay and existing visibility changes are blocked both ways', (t) => {
	for (const exported of [true, false]) {
		const f = input();
		f.popup.exported = exported;
		const { request, blockers } = f.compose();
		t.deepEqual(blockers, []);
		t.is(request.create?.exported, exported);
		const result = apply(t, project(), request);
		t.is(panel(result).exported, exported);
		const impact = planPublish(result, [`type:main0001/${panel(result).id}`], {
			publisher: 'native',
			target: 'Unity',
			branch: '',
			requiredPlugins: [],
			preview: 'none',
			outputs: [
				{ role: 'resource', owner: 'package', template: '{publishName}_fui.bytes', required: true },
				{
					role: 'atlas',
					owner: 'package',
					template: '{publishName}_atlas0.png',
					required: true,
					packages: ['UI'],
				},
			],
		});
		if (exported) {
			t.deepEqual(impact.blockers, []);
			t.deepEqual(impact.publishPackages, ['UI']);
			t.deepEqual(impact.loadPackages, ['Common', 'UI']);
			t.true(impact.resources.some((r) => r.id === panel(result).id));
		} else t.is(impact.scope, 'unknown');
		t.like(compileIntent(result, { ...request, create: { size: [300, 200] } }), { operations: [], blockers: [] });
		const next = compileIntent(result, { ...request, create: { size: [300, 200], exported: !exported } });
		t.is(next.blockers[0]?.code, 'intent_conflict');
		t.deepEqual(next.operations, []);
		const existing = input(project(true));
		existing.popup.resourceId = 'saved';
		existing.popup.exported = true;
		t.true(existing.compose().blockers.length > 0);
	}
	t.false(panel(apply(t, project(), input().compose().request)).exported);
});

test('titleColor preserves other Gear fields and refuses competing native tracks or another controller', (t) => {
	const added = apply(t, project(), input().compose().request);
	const body = panel(added).component;
	const button = body.displayList.find((n) => n.name === 'claimButton')!;
	const gear = button.gears.find((g) => g.kind === 'color')!;
	gear.states.reverse();
	gear.states[0].value!.outlineColor = '#abcdef';
	gear.defaultValue = { color: '#112233', outlineColor: '#778899' };
	const patch = {
		component: 'UI/Popup',
		states: { rewardState: { Claimed: { 'claimButton.titleColor': '#888888' } } },
	};
	const plan = compileIntent(added, patch);
	const update = plan.operations[0];
	if (update?.kind !== 'updateGear') return t.fail();
	const expected = structuredClone(gear);
	expected.states[0].value!.color = '#888888';
	t.deepEqual(update.gear, expected);
	const another = compileIntent(added, { ...patch, states: { other: patch.states.rewardState } });
	t.true(another.blockers.some((b) => b.code === 'gear_conflict'));
	t.deepEqual(another.operations, []);
	const track = { ...body.transitions[0].items[0], targetNodeId: button.id, actionType: 6 };
	body.transitions[0].items.push(track);
	t.true(compileIntent(added, patch).blockers.some((b) => b.code === 'gear_conflict'));
	body.transitions[0].items.pop();
	const shared = added.packages.find((pkg) => pkg.id === 'other001')!.resources[0];
	if (shared.kind !== 'component') return t.fail();
	shared.component.transitions.push({ ...body.transitions[0], items: [{ ...track, targetNodeId: 'text' }] });
	t.deepEqual(compileIntent(added, patch).operations, []);
	const source = project();
	const definition = source.packages.find((pkg) => pkg.id === 'other001')!.resources[0];
	if (definition.kind !== 'component') return t.fail();
	definition.component.transitions = shared.component.transitions;
	t.true(
		input(source)
			.compose()
			.blockers.some((b) => b.target === 'action'),
	);
});

test('role and identity guards refuse duplicate instance IDs, reordered drawing, ambiguous sources and accessors', (t) => {
	const fresh = project();
	const source = apply(t, fresh, input(fresh).compose().request);
	const body = panel(source).component;
	const replay = () => {
		const f = input(source);
		f.popup.resourceId = panel(source).id;
		f.popup.childIds = Object.fromEntries(body.displayList.map((n) => [n.name, n.id]));
		return f.compose();
	};
	t.deepEqual(replay().blockers, []);
	body.displayList.reverse();
	t.true(replay().blockers.length > 0);
	body.displayList.reverse();
	body.displayList[1].id = body.displayList[2].id;
	t.true(replay().blockers.length > 0);
	const bad = input();
	let reads = 0;
	Object.defineProperty(bad.popup.grid!, 'insets', {
		get() {
			reads++;
			return [8, 6, 12, 4];
		},
	});
	t.true(bad.compose().blockers.length > 0);
	t.is(reads, 0);
	const ambiguous = input();
	ambiguous.popup.images.push(ambiguous.popup.images[0]);
	t.true(ambiguous.compose().blockers.length > 0);
});

test('the preset cannot claim an existing component via an alternate root-folder spelling', (t) => {
	const source = project(true);
	panel(source).path = '';
	const f = input(source);
	t.true(f.compose().blockers.some((b) => b.code === 'intent_conflict'));
	f.popup.resourceId = 'saved';
	t.deepEqual(f.compose().blockers, []);
});
