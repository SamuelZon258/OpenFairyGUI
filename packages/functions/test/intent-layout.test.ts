import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	Document,
	liftDocumentToUamProject,
	RelationType,
	readProjectAsUam,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, validateTransactionSupport, type UamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import { compileIntent, scale9, type AuthorRequest, type Child, type Patch } from '../src/index.js';

const component = 'Main/Panel';
const create: AuthorRequest['create'] = { size: [300, 240] };
const cell: Child = {
	name: 'cell',
	kind: 'component',
	resource: 'Main/Cell',
	repeat: 3,
	layout: { axis: 'row', anchor: 'center', gap: 16, mode: 'responsive' },
};
const row: AuthorRequest = { component, create, children: [cell] };
const grid: Extract<Patch, { kind: 'scale9' }> = {
	kind: 'scale9',
	target: 'Art/frame.png',
	scope: 'resource',
	insets: [4, 4, 4, 4],
	tiles: ['top', 'bottom', 'left', 'right'],
};
const fade = { target: 'self', alpha: [0, 1] as [number, number], duration: '0.4s', ease: 'QuadOut' };
const popup: AuthorRequest = {
	component,
	create,
	children: [
		cell,
		{ kind: 'component', name: 'claim', resource: 'Main/ClaimButton' },
		{ kind: 'text', name: 'mark' },
	],
	states: {
		reward: {
			Locked: { '@claim.title': 'Wait', '@claim.touchable': false, '@mark.visible': false },
			Ready: { '@claim.title': 'Claim', '@mark.visible': true },
		},
	},
	transitions: { intro: fade },
};
function fixture(existing = false) {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main0001');
	main.addResource(doc.createComponent('Cell').setId('cell').setPath('/').setSize(64, 64));
	const button = doc
		.createComponent('ClaimButton')
		.setId('claim')
		.setPath('/')
		.setExtensionType('Button')
		.setSize(160, 48);
	button.addChild(doc.createGTextField('title').setId('title'));
	main.addResource(button);
	if (existing) {
		const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(300, 240);
		panel.addChild(doc.createGGraph('base').setId('n0').setSize(20, 20));
		panel.addChild(doc.createGTextField('title').setId('n1').setText('Gift').setXY(4, 10));
		main.addResource(panel);
	}
	doc.createPackage('Art')
		.setId('art00001')
		.addResource(
			doc
				.createImageResource('frame')
				.setId('frame')
				.setFileName('frame.png')
				.setPath('/')
				.setWidth(15)
				.setHeight(15)
				.setQualityOption('custom')
				.setQuality(91)
				.setSmoothing(false)
				.setDuplicatePadding(true)
				.setExported(true),
		);
	return liftDocumentToUamProject(doc);
}

function panel(project: UamProject) {
	const result = project.packages.find((p) => p.name === 'Main')!.resources.find((r) => r.name === 'Panel');
	if (result?.kind !== 'component') throw new Error('Missing Panel');
	return result.component;
}

function image(project: UamProject) {
	const asset = project.packages.find((p) => p.name === 'Art')!.resources[0];
	if (asset?.kind !== 'image') throw new Error('Missing frame');
	return asset;
}

function apply(t: ExecutionContext, project: UamProject, request: AuthorRequest) {
	const original = structuredClone({ project, request });
	const plan = compileIntent(project, request);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(validateTransactionSupport(project, plan.operations), []);
	t.deepEqual({ project, request }, original);
	return applyUamTransaction(project, plan.operations);
}

function replay(t: ExecutionContext, project: UamProject, request: AuthorRequest) {
	const plan = compileIntent(project, request);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(plan.operations, []);
	t.deepEqual(plan.affected, []);
	return plan;
}

function refuse(t: ExecutionContext, project: UamProject, request: AuthorRequest, code?: string) {
	const plan = compileIntent(project, request);
	t.deepEqual(plan.operations, []);
	t.deepEqual(plan.affected, []);
	t.true(
		plan.blockers.some((b) => !!b.target && !!b.next && (!code || b.code === code)),
		JSON.stringify(plan.blockers),
	);
	return plan;
}
async function reopen(t: ExecutionContext, project: UamProject) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-layout-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const io = new NodeIO();
	const file = path.join(dir, 'ui.fairy');
	await writeProjectFromUam(io, project, file);
	const xml = await fs.readFile(path.join(dir, 'assets', 'Art', 'package.xml'), 'utf8');
	return { saved: await readProjectAsUam(io, file), xml };
}

test('insets not scale: Unity Image.cs row-major gridTileIndice bits', (t) => {
	t.deepEqual(scale9([80, 60], [8, 6, 12, 4], ['center']), {
		scaleOption: 1,
		scale9Grid: [8, 6, 60, 50],
		tileGridIndice: 16,
	});
	for (const [i, tile] of ['top', 'bottom', 'left', 'right', 'center'].entries())
		t.is(scale9([80, 60], [8, 6, 12, 4], [tile]).tileGridIndice, 1 << i);
	t.throws(() => scale9([20, 60], [8, 6, 12, 4], []));
	t.throws(() => scale9([80, 10], [8, 6, 12, 4], []));
	t.throws(() => scale9([80, 60], [8, -1, 12, 4], []));
	t.throws(() => scale9([80, 60], [8, 0.5, 12, 4], []));
	t.throws(() => scale9([80, 60], [8, 6, 12, 4], ['corner']));
});

test('missing root needs create; no implicit destructive edits or malformed child patches', (t) => {
	const project = fixture();
	refuse(t, project, { component }, 'component_missing');
	const request = { component, create };
	t.is(compileIntent(project, request).operations[0]?.kind, 'addComponent');
	replay(t, apply(t, project, request), request);
	for (const kind of ['insert', 'replace'])
		for (const patch of [
			{ kind, target: 'base' },
			{ kind, target: 'base', child: undefined },
			Object.create(
				{ child: cell },
				{ kind: { value: kind, enumerable: true }, target: { value: 'base', enumerable: true } },
			),
		])
			refuse(t, fixture(true), { ...popup, patch: [patch] }, 'invalid_property');
});

test('three centered children: real parent relations, repeated aliases and manual offsets survive XML and replay', async (t) => {
	const result = apply(t, fixture(), row);
	const { saved } = await reopen(t, result);
	const nodes = panel(saved).displayList;
	t.deepEqual(
		nodes.map((n) => n.name),
		['cell1', 'cell2', 'cell3'],
	);
	t.deepEqual(
		nodes.map((n) => n.position.x),
		[38, 118, 198],
	);
	for (const node of nodes) {
		t.deepEqual(node.relations, [{ targetNodeId: '', type: RelationType.Center_Center, usePercent: false }]);
		t.is(node.size.width, 64);
		t.like(node, { resource: { resourceId: 'cell' } });
	}
	// Unity RelationItem.ApplyOnSizeChanged: non-percent Center_Center against parent adds delta * .5.
	const resized = apply(t, fixture(), { ...row, create: { size: [340, 240] } });
	t.deepEqual(
		panel(resized).displayList.map((n) => n.position.x),
		nodes.map((n) => n.position.x + (340 - 300) * 0.5),
	);
	nodes[1]!.position.x += 9;
	const original = structuredClone(nodes);
	t.true(replay(t, saved, row).warnings.some((w) => w.includes('cell')));
	t.deepEqual(nodes, original);
	nodes[1]!.relations = [];
	refuse(t, saved, row, 'intent_conflict');
});

test('fixed and column layouts distinguish placement and native constraints; unrepresentable layouts block', (t) => {
	for (const mode of ['fixed', 'responsive'] as const) {
		const output = apply(t, fixture(), {
			...row,
			children: [{ ...cell, layout: { axis: 'column', anchor: 'end', mode, gap: 8 } }],
		});
		const nodes = panel(output).displayList;
		t.deepEqual(
			nodes.map((n) => n.position.y),
			[32, 104, 176],
		);
		t.deepEqual(
			nodes[0]!.relations,
			mode === 'fixed' ? [] : [{ type: RelationType.Bottom_Bottom, targetNodeId: '', usePercent: false }],
		);
	}
	refuse(t, fixture(), { ...row, create: { size: [301, 240] } }, 'unsupported_layout');
	refuse(
		t,
		fixture(),
		{ ...row, children: [{ name: 'x', kind: 'text', layout: cell.layout }] },
		'unsupported_layout',
	);
	const project = fixture();
	image(project).dimensions = null;
	refuse(
		t,
		project,
		{ ...row, children: [{ name: 'bg', kind: 'image', resource: 'Art/frame.png', layout: cell.layout }] },
		'unsupported_layout',
	);
});

test('repeat aliases refuse collisions, partial replay and aggregate target; individual aliases are stable', (t) => {
	refuse(t, fixture(), { ...row, children: [cell, { name: 'cell1', kind: 'graph' }] }, 'duplicate_alias');
	refuse(t, fixture(), { ...row, patch: [{ kind: 'set', target: '@cell', props: { visible: false } }] }, 'ambiguous');
	const input: AuthorRequest = { ...row, patch: [{ kind: 'set', target: '@cell2', props: { visible: false } }] };
	const output = apply(t, fixture(), input);
	t.deepEqual(
		panel(output).displayList.map((n) => n.visible),
		[true, false, true],
	);
	replay(t, output, input);
	panel(output).displayList.pop();
	refuse(t, output, input, 'intent_conflict');
});
for (const existing of [false, true])
	test(`T2 aliases on ${existing ? 'existing' : 'new'} panel: support, apply, reopen and no-op`, async (t) => {
		const request = existing
			? popup
			: { ...popup, transitions: { intro: fade, blink: { ...fade, target: '@mark' } } };
		const project = fixture(existing);
		const result = apply(t, project, request);
		const { saved } = await reopen(t, result);
		const body = panel(saved);
		const claim = body.displayList.find((n) => n.name === 'claim')!;
		const mark = body.displayList.find((n) => n.name === 'mark')!;
		t.deepEqual(
			claim.gears.map((g) => g.kind),
			['look', 'text'],
		);
		t.deepEqual(claim.gears, panel(result).displayList.find((n) => n.id === claim.id)!.gears);
		t.like(claim, { resource: { resourceId: 'claim' }, instanceProperties: { extensionType: 'Button' } });
		t.like(mark.gears[0], { kind: 'display', visibleOnPageIds: ['1'] });
		t.is(body.controllers[0]!.name, 'reward');
		t.is(body.transitions[0]!.items[0]!.targetNodeId, '');
		if (!existing) t.is(body.transitions[1]!.items[0]!.targetNodeId, mark.id);
		t.is(new Set(body.displayList.map((n) => n.id)).size, body.displayList.length);
		replay(t, saved, request);
		refuse(t, project, { ...request, states: { s: { p: { '@mark.title': 'oops' } } } }, 'invalid_property');
	});

test('existing-root alias transition sees only an earlier attachment in the same scope and can be undone', async (t) => {
	const project = fixture(true);
	const request: AuthorRequest = {
		component,
		patch: [{ kind: 'insert', target: 'title', child: { name: 'mark', kind: 'text' } }],
		transitions: { blink: { ...fade, target: '@mark' } },
	};
	const [attach, transition] = compileIntent(project, request).operations;
	const next = apply(t, project, request);
	if (attach?.kind !== 'attachDisplayNode' || transition?.kind !== 'addTransition') return t.fail();
	const { saved } = await reopen(t, next);
	t.is(panel(saved).transitions[0].items[0].targetNodeId, attach.node.id);
	replay(t, saved, request);
	const detach = {
		kind: 'detachDisplayNode' as const,
		selector: { ...attach.selector, displayNodeId: attach.node.id },
	};
	for (const ops of [
		[transition, attach],
		[attach, detach, transition],
		[attach, transition, detach],
		[attach, { ...transition, selector: { ...transition.selector, componentResourceId: 'cell' } }],
	]) {
		t.true(validateTransactionSupport(project, ops).some((i) => i.code === 'invalid_display_node_selector'));
		t.throws(() => applyUamTransaction(project, ops));
	}
	const undo = applyUamTransaction(next, [{ kind: 'removeTransition', selector: transition.selector }, detach]);
	t.deepEqual(panel(undo), panel(project));
	const updated = apply(t, next, {
		component,
		children: [{ kind: 'text', name: 'other' }],
		transitions: { blink: { ...fade, target: '@other' } },
	});
	t.is(panel(updated).transitions[0].items.at(-1)?.targetNodeId, panel(updated).displayList.at(-1)?.id);
	const conflict = { ...popup, transitions: { blink: { ...fade, target: '@claim' } } };
	refuse(t, project, conflict, 'gear_conflict');
});

test('mixed detach protects saved transition targets, not unrelated baseline problems or superseded tracks', async (t) => {
	const { saved } = await reopen(
		t,
		apply(t, fixture(true), {
			component,
			transitions: { old: { ...fade, target: 'title' } },
		}),
	);
	const [attach, add] = compileIntent(saved, {
		component,
		children: [{ name: 'mark', kind: 'text' }],
		transitions: { blink: { ...fade, target: '@mark' } },
	}).operations;
	if (attach?.kind !== 'attachDisplayNode' || add?.kind !== 'addTransition') return t.fail();
	const selector = { ...add.selector, transitionName: 'old' };
	const detach = { kind: 'detachDisplayNode' as const, selector: { ...attach.selector, displayNodeId: 'n1' } };
	const old = panel(saved).transitions[0];
	t.is(old.items[0].targetNodeId, 'n1');
	const update = { kind: 'updateTransition' as const, selector, transition: { ...add.transition, name: 'old' } };
	const remove = { kind: 'removeTransition' as const, selector };
	const batch = [attach, add, detach];
	const before = structuredClone(saved);
	for (const ops of [batch, [detach], [attach, add, { ...update, transition: old }, detach]]) {
		t.true(validateTransactionSupport(saved, ops).some((i) => i.code === 'invalid_display_node_selector'));
		t.throws(() => applyUamTransaction(saved, ops));
	}
	t.deepEqual(saved, before);
	for (const change of [remove, update]) {
		for (const ops of [
			[attach, add, change, detach],
			[...batch, change],
		]) {
			t.deepEqual(validateTransactionSupport(saved, ops), []);
			const next = panel(applyUamTransaction(saved, ops));
			t.false(next.displayList.some((n) => n.id === 'n1'));
			t.deepEqual(
				next.transitions.map((tr) => tr.name),
				change === remove ? ['blink'] : ['old', 'blink'],
			);
			t.true(next.transitions.every((tr) => tr.items[0].targetNodeId === attach.node.id));
		}
	}
	old.items[0].targetNodeId = 'alreadyMissing';
	t.deepEqual(validateTransactionSupport(saved, batch), []);
	t.is(panel(applyUamTransaction(saved, batch)).transitions[0].items[0].targetNodeId, 'alreadyMissing');
});

test('moving the owner before detach still protects saved transition targets', async (t) => {
	const { saved } = await reopen(
		t,
		apply(t, fixture(true), { component, transitions: { old: { ...fade, target: 'title' } } }),
	);
	const move = {
		kind: 'moveComponent' as const,
		selector: { packageId: 'main0001', componentResourceId: 'panel' },
		toPackageId: 'art00001',
		toIndex: 0,
	};
	const detach = (displayNodeId: string) => ({
		kind: 'detachDisplayNode' as const,
		selector: { packageId: move.toPackageId, componentResourceId: 'panel', displayNodeId },
	});
	const before = structuredClone(saved);
	t.deepEqual(validateTransactionSupport(saved, [move, detach('n0')]), []);
	const batch = [move, detach('n1')];
	t.true(validateTransactionSupport(saved, batch).some((i) => i.code === 'invalid_display_node_selector'));
	t.throws(() => applyUamTransaction(saved, batch));
	t.deepEqual(saved, before);
	panel(saved).transitions[0].items[0].targetNodeId = 'alreadyMissing';
	t.deepEqual(validateTransactionSupport(saved, batch), []);
});

test('shared scale9 snapshot and instance tint are distinct, XML matches pinned Builder highlight_border and replays', async (t) => {
	const project = fixture(true);
	const original = structuredClone(image(project).image);
	const request: AuthorRequest = {
		component,
		children: [{ name: 'bg', kind: 'image', resource: 'Art/frame.png' }],
		patch: [grid, { kind: 'set', target: '@bg', props: { color: '#aa7722' } }],
	};
	const result = apply(t, project, request);
	t.deepEqual(compileIntent(project, request).affected.sort(), ['art00001/frame', 'main0001/panel']);
	const { saved, xml } = await reopen(t, result);
	t.regex(xml, /scale="9grid" scale9grid="4,4,7,7" gridTile="15"/);
	t.deepEqual(image(saved).image, { ...original, scaleOption: 1, scale9Grid: [4, 4, 7, 7], tileGridIndice: 15 });
	const bg = panel(saved).displayList[2]!;
	t.like(bg, { color: '#aa7722', resource: { resourceId: 'frame', packageId: 'art00001' } });
	replay(t, saved, request);
	if (bg.kind !== 'image') return t.fail();
	bg.flip = 2;
	const tint = apply(t, saved, { component, patch: [{ kind: 'set', target: 'bg', props: { color: '#112233' } }] });
	t.deepEqual(panel(tint).displayList[2], { ...bg, color: '#112233' });
	t.deepEqual(image(tint), image(saved));
});

test('new root and approved image grid apply and undo atomically; missing data and wider batches fail', (t) => {
	const project = fixture(true);
	for (const patch of [
		{ ...grid, tiles: ['corner'] },
		{ ...grid, insets: [4, 4, 11, 4] },
		{ ...grid, scope: 'instance' },
	])
		refuse(t, project, { ...popup, patch: [patch as Patch] });
	image(project).dimensions = null;
	refuse(t, project, { component, patch: [grid] });
	const fresh = fixture();
	const request = { ...popup, patch: [grid] };
	const result = apply(t, fresh, request);
	const [add, set] = compileIntent(fresh, request).operations;
	if (add?.kind !== 'addComponent' || set?.kind !== 'setImageResourceProps') return t.fail();
	t.deepEqual(image(result).image.scale9Grid, [4, 4, 7, 7]);
	replay(t, result, request);
	const undo = applyUamTransaction(result, [
		{ ...set, props: image(fresh).image },
		{ kind: 'removeComponent', selector: { ...add.selector, componentResourceId: add.component.id } },
	]);
	t.deepEqual(undo, applyUamTransaction(fresh, []));
	t.throws(() => applyUamTransaction(fresh, [add, { ...set, selector: { ...set.selector, resourceId: 'missing' } }]));
	t.true(
		validateTransactionSupport(fresh, [add, set, { kind: 'addBranch', branch: 'night' }]).some(
			(i) => i.code === 'unsupported_operation_batch',
		),
	);
	refuse(t, fresh, { ...popup, patch: [{ ...grid, scope: 'instance' }] }, 'instance_scope');
	Object.assign(image(fresh).image, { scaleOption: 1, scale9Grid: [4, 4, 7, 7], tileGridIndice: 15 });
	replay(t, apply(t, fresh, request), request);
});

test('explicit insert before forward alias, reorder, set, replace and delete preserve untouched siblings', (t) => {
	const project = fixture(true);
	const original = panel(project).displayList;
	const request: AuthorRequest = {
		component,
		patch: [
			{ kind: 'insert', target: '@a', child: { name: 'b', kind: 'text' } },
			{ kind: 'insert', target: 'title', child: { name: 'a', kind: 'graph' } },
			{ kind: 'set', target: '@b', props: { text: 'OK', color: '#ff0000' } },
		],
	};
	const result = apply(t, project, request);
	const nodes = panel(result).displayList;
	t.deepEqual(
		nodes.map((n) => n.name),
		['base', 'b', 'a', 'title'],
	);
	t.like(nodes[1], { text: 'OK', color: '#ff0000' });
	t.deepEqual(nodes[3], original[1]);
	replay(t, result, request);
	const reorder: AuthorRequest = { component, patch: [{ kind: 'reorder', target: 'title', toIndex: 1 }] };
	const moved = apply(t, result, reorder);
	t.deepEqual(panel(moved).displayList, [nodes[0]!, nodes[3]!, nodes[1]!, nodes[2]!]);
	replay(t, moved, reorder);
	const changes: AuthorRequest = {
		component,
		patch: [
			{ kind: 'replace', target: 'a', child: { kind: 'text', name: 'other' } },
			{ kind: 'delete', target: 'base' },
		],
	};
	const edited = apply(t, moved, changes);
	t.deepEqual(
		panel(edited).displayList.map((n) => n.name),
		['title', 'b', 'other'],
	);
	t.deepEqual(panel(edited).displayList[0], original[1]);
	refuse(t, edited, changes, 'node_missing');
});

test('structural and ownership conflicts refuse mixed operations, never detach referenced targets', (t) => {
	const project = fixture(true);
	panel(project).displayList[1]!.relations = [
		{ type: RelationType.Left_Left, targetNodeId: 'n0', usePercent: false },
	];
	for (const patch of [
		{ kind: 'delete', target: 'base' },
		{ kind: 'replace', target: 'base', child: { name: 'new', kind: 'text' } },
		{ kind: 'reorder', target: 'base', toIndex: 1 },
		{ kind: 'reorder', target: 'title', toIndex: 99 },
		{ kind: 'set', target: '@claim', props: { touchable: false } },
		{ kind: 'set', target: 'title', props: { position: { x: 0.5, y: 2 } } },
	] as Patch[])
		refuse(t, project, { ...popup, patch: [patch] });
	const result = apply(t, project, popup);
	refuse(
		t,
		result,
		{ component, patch: [{ kind: 'set', target: 'claim', props: { grayed: true } }] },
		'gear_conflict',
	);
});

test('set is sparse and replay compares semantic XML colors, not casing or omitted opaque defaults', async (t) => {
	const project = fixture(true);
	const previous = structuredClone(panel(project).displayList);
	const request: AuthorRequest = {
		component,
		patch: [
			{ kind: 'set', target: '#n1', props: { color: '#AaBbCc', text: 'Next', alpha: 0.75 } },
			{ kind: 'set', target: 'title', props: { position: { x: 13, y: 20 } } },
		],
	};
	const plan = compileIntent(project, request);
	t.is(plan.operations.length, 1);
	t.like(plan.operations[0], { kind: 'setDisplayNodeProps', selector: { displayNodeId: 'n1' } });
	const next = apply(t, project, request);
	t.deepEqual(panel(next).displayList, [
		previous[0]!,
		{ ...previous[1]!, color: '#aabbcc', text: 'Next', alpha: 0.75, position: { x: 13, y: 20 } },
	]);
	const { saved } = await reopen(t, next);
	replay(t, saved, request);
	const black: AuthorRequest = {
		component,
		patch: [{ kind: 'set', target: 'title', props: { color: '#FF000000' } }],
	};
	replay(t, project, black);
	for (const props of [
		{ color: 'blue' },
		{ text: ' padded ' },
		{ alpha: 0.123 },
		{ position: { x: 2147483648, y: 4 } },
	])
		refuse(t, project, { ...popup, patch: [{ kind: 'set', target: 'title', props }] }, 'invalid_property');
});

test('repeat aliases never adopt an existing aggregate name, unrelated resource, or partial expansion', (t) => {
	const project = fixture(true);
	panel(project).displayList[0]!.name = 'cell';
	refuse(t, project, row, 'intent_conflict');
	const next = apply(t, fixture(), row);
	const first = panel(next).displayList[0]!;
	if (first.kind !== 'component') return t.fail();
	first.resource.resourceId = 'claim';
	refuse(t, next, row, 'intent_conflict');
	const alias: AuthorRequest = { ...row, children: [{ name: 'copy', kind: 'component', resource: '@cell2' }, cell] };
	const result = apply(t, fixture(), alias);
	t.like(panel(result).displayList[0], { name: 'copy', resource: { resourceId: 'cell' } });
	replay(t, result, alias);
});

test('block orphaning named, ID, page, timeline and consumer references before structural changes', (t) => {
	const project = fixture(true);
	const input: AuthorRequest = { component, patch: [{ kind: 'delete', target: 'title' }, grid] };
	const body = panel(project);
	body.properties.mask = 'n1';
	refuse(t, project, input, 'node_referenced');
	body.properties.mask = '';
	body.properties.hitTest = 'n1';
	refuse(t, project, input, 'node_referenced');
	body.properties.hitTest = '';
	body.properties.customProperties = [{ target: 'title', propertyId: 0, label: 'Caption' }];
	refuse(t, project, input, 'node_referenced');
	body.properties.customProperties = [];
	const animated = apply(t, project, { component, transitions: { intro: { ...fade, target: 'title' } } });
	refuse(t, animated, input, 'node_referenced');
	const controlled = apply(t, project, { component, states: { s: { a: { 'title.text': 'Controlled' } } } });
	refuse(t, controlled, input, 'node_referenced');
	const used = apply(t, project, {
		component: 'Main/Cell',
		children: [{ kind: 'component', name: 'instance', resource: component }],
	});
	const host = used.packages[0]!.resources[0]!;
	if (host.kind !== 'component') return t.fail();
	const instance = host.component.displayList[0]!;
	if (instance.kind !== 'component') return t.fail();
	instance.propertyOverrides = [{ target: 'title', propertyId: 0, value: 'Caption' }];
	refuse(t, used, input, 'node_referenced');
});

test('same-name explicit replacement retains slot; insert aliases and controller pages use the new identity', async (t) => {
	const project = fixture(true);
	const request: AuthorRequest = {
		component,
		patch: [
			{ kind: 'replace', target: 'base', child: { name: 'base', kind: 'text' } },
			{ kind: 'insert', target: '@base', child: { name: 'before', kind: 'text' } },
		],
		states: { s: { p: { '@base.text': 'Hello' } } },
	};
	const result = apply(t, project, request);
	const nodes = panel(result).displayList;
	t.deepEqual(
		nodes.map((n) => n.name),
		['before', 'base', 'title'],
	);
	t.not(nodes[1]!.id, 'n0');
	t.like(nodes[1]!.gears[0], { kind: 'text', controllerName: 's' });
	replay(t, (await reopen(t, result)).saved, request);
});

test('image-only changes report just the asset, and mixed behavior + image edits survive the Document transaction', async (t) => {
	const project = fixture(true);
	t.deepEqual(compileIntent(project, { component, patch: [grid] }).affected, ['art00001/frame']);
	const request: AuthorRequest = { ...popup, patch: [grid] };
	const result = apply(t, project, request);
	const { saved } = await reopen(t, result);
	replay(t, saved, request);
	t.is(image(saved).image.tileGridIndice, 15);
	t.is(panel(saved).controllers[0]!.pages.length, 2);
});

test('creation does not target descriptor paths, case aliases or a pending self dependency', (t) => {
	for (const path of ['Main/package', 'Main/Panel.xml', 'Main/panel', 'Main/../Bad'])
		refuse(t, fixture(true), { ...popup, component: path });
	refuse(
		t,
		fixture(),
		{ ...row, children: [{ kind: 'component', name: 'recursive', resource: component }] },
		'cycle',
	);
	const nested = { component: 'Main/Dialogs/Panel', create };
	const result = apply(t, fixture(), nested);
	replay(t, result, nested);
});

test('native group and list nodes persist; unsupported derived controls never silently become graphs', async (t) => {
	const project = fixture(true);
	const children: Child[] = [
		{ name: 'hint', kind: 'richText' },
		{ name: 'input', kind: 'textInput' },
		{ name: 'group', kind: 'group' },
		{ name: 'items', kind: 'list' },
		{ name: 'resources', kind: 'tree' },
		{ name: 'thumb', kind: 'loader' },
		{ name: 'model', kind: 'loader3D' },
	];
	const request = { component, children };
	const { saved } = await reopen(t, apply(t, project, request));
	t.deepEqual(
		panel(saved)
			.displayList.slice(2)
			.map((n) => n.kind),
		children.map((n) => n.kind),
	);
	replay(t, saved, request);
	const unsupported = refuse(
		t,
		project,
		{ ...popup, children: [...popup.children!, { name: 'derived', kind: 'button' }] },
		'unsupported_edit',
	);
	t.is(unsupported.blockers[0]?.target, 'derived');
});

test('multiple explicit insertions before the same sibling apply and replay as a unit', (t) => {
	const request: AuthorRequest = {
		component,
		patch: [
			{ kind: 'insert', target: 'title', child: { name: 'a', kind: 'text' } },
			{ kind: 'insert', target: 'title', child: { name: 'b', kind: 'text' } },
		],
	};
	const result = apply(t, fixture(true), request);
	t.deepEqual(
		panel(result).displayList.map((n) => n.name),
		['base', 'a', 'b', 'title'],
	);
	replay(t, result, request);
});

test('contradictory reorder endpoints or removing an insertion anchor block instead of changing the final order', (t) => {
	const project = fixture(true);
	refuse(
		t,
		project,
		{
			component,
			patch: [
				{ kind: 'reorder', target: 'base', toIndex: 0 },
				{ kind: 'reorder', target: 'title', toIndex: 0 },
			],
		},
		'intent_conflict',
	);
	refuse(
		t,
		project,
		{
			component,
			patch: [
				{ kind: 'insert', target: 'title', child: { name: 'label', kind: 'text' } },
				{ kind: 'delete', target: 'title' },
			],
		},
		'intent_conflict',
	);
});

test('nested property override paths guard the referenced definition, not every same-named child', (t) => {
	const project = fixture(true);
	const inner = apply(t, project, {
		component: 'Main/Cell',
		children: [
			{ kind: 'component', name: 'panel', resource: component },
			{ kind: 'text', name: 'title' },
		],
	});
	const outer = apply(t, inner, {
		component: 'Main/Wrapper',
		create,
		children: [{ kind: 'component', name: 'instance', resource: 'Main/Cell' }],
	});
	const root = outer.packages[0]!.resources.find((r) => r.name === 'Wrapper');
	if (root?.kind !== 'component') return t.fail();
	const instance = root.component.displayList[0];
	if (instance?.kind !== 'component') return t.fail();
	instance.propertyOverrides = [{ target: 'panel.title', propertyId: 0, value: 'Caption' }];
	const patch: Patch[] = [{ kind: 'delete', target: 'title' }];
	refuse(t, outer, { component, patch }, 'node_referenced');
	const updated = apply(t, outer, { component: 'Main/Cell', patch });
	t.deepEqual(panel(updated), panel(outer));
});

test('independent asset blockers do not mask scoped declaration conflicts or invalid T2 alias bindings', (t) => {
	const project = fixture(true);
	const plan = refuse(t, project, {
		component,
		children: [
			{ name: 'base', kind: 'text' },
			{ name: 'lost', kind: 'image', resource: 'Art/missing' },
			{ name: 'box', kind: 'graph' },
		],
		states: { s: { p: { '@box.title': 'not a button' } } },
	});
	t.deepEqual(plan.blockers.map((b) => b.code).sort(), ['asset_missing', 'intent_conflict', 'invalid_property']);
});

function definition(project: UamProject, name: string) {
	const resource = project.packages.find((pkg) => pkg.name === 'Main')!.resources.find((r) => r.name === name);
	if (resource?.kind !== 'component') throw new Error(`Missing ${name}`);
	return resource.component;
}

function collection(
	project: UamProject,
	owner: string,
	kind: 'list' | 'tree',
	defaultItem: string,
	urls: (string | null)[],
	autoClearItems = false,
) {
	const doc = new Document();
	const model = doc.createComponent();
	doc.createPackage().addResource(model);
	const items = kind === 'list' ? doc.createGList('items') : doc.createGTree('items');
	items
		.setId('items')
		.setDefaultItem(defaultItem)
		.setAutoClearItems(autoClearItems)
		.setListItems(
			urls.map((url) => ({
				url,
				title: null,
				icon: null,
				name: null,
				selectedTitle: null,
				selectedIcon: null,
				level: 0,
				isFolder: false,
			})),
		);
	model.addChild(items);
	const resource = liftDocumentToUamProject(doc).packages[0]!.resources[0]!;
	if (resource.kind !== 'component') throw new Error('Missing collection');
	definition(project, owner).displayList.push(...resource.component.displayList);
}

for (const kind of ['list', 'tree'] as const) {
	test(`instantiated ${kind} items resolve explicit URLs, null/empty defaults, later items and pending roots`, (t) => {
		for (const [fallback, urls] of [
			['', ['ui://Main/ClaimButton', 'ui://main0001panel']],
			['ui://Main/Panel', [null]],
			['ui://Main/Panel', ['']],
		] as const) {
			const project = fixture(true);
			collection(project, 'Cell', kind, fallback, [...urls]);
			refuse(t, project, popup, 'cycle');
		}
		const pending = fixture();
		collection(pending, 'Cell', kind, 'ui://Main/Panel', [null]);
		refuse(t, pending, row, 'cycle');
	});
	test(`unused ${kind} defaults, overridden defaults and auto-cleared items do not instantiate components`, (t) => {
		for (const [urls, cleared] of [
			[[], false],
			[['ui://Main/ClaimButton'], false],
			[[null, 'ui://main0001panel'], true],
		] as const) {
			const project = fixture(true);
			collection(project, 'Cell', kind, 'ui://Main/Panel', [...urls], cleared);
			replay(t, apply(t, project, row), row);
		}
	});
}

test('transitive list and tree consumers propagate only reachable cycles and ambiguous item identities', (t) => {
	const project = fixture(true);
	collection(project, 'Cell', 'list', '', ['ui://main0001claim']);
	collection(project, 'ClaimButton', 'tree', 'ui://Main/Panel', [null]);
	refuse(t, project, row, 'cycle');
	const main = project.packages[0]!;
	main.resources.push({ ...main.resources.find((r) => r.name === 'Panel')!, id: 'otherpanel', path: '/other/' });
	const issue = refuse(t, project, row, 'ambiguous');
	t.like(issue.blockers[0], { target: 'ui://Main/Panel' });
	t.is(issue.blockers[0]!.candidates.length, 2);
	const unrelated: AuthorRequest = {
		component,
		children: [{ kind: 'component', name: 'other', resource: 'Main/other/Panel' }],
	};
	replay(t, apply(t, project, unrelated), unrelated);
});

test('ComboBox creates its dropdown and requires the native list only in that definition', (t) => {
	const project = fixture(true);
	const combo = definition(project, 'Cell');
	combo.properties.extensionType = 'ComboBox';
	combo.properties.dropdown = 'ui://Main/Panel';
	for (const name of ['Panel', 'ClaimButton']) {
		collection(project, name, 'list', '', []);
		definition(project, name).displayList.at(-1)!.name = 'list';
	}
	refuse(t, project, row, 'cycle');
	const patch: Patch[] = [{ kind: 'delete', target: 'list' }];
	refuse(t, project, { component, patch }, 'node_referenced');
	const result = apply(t, project, { component: 'Main/ClaimButton', patch });
	t.is(definition(result, 'ClaimButton').displayList.length, 1);
	combo.properties.dropdown = 'ui://main0001panel';
	refuse(t, project, { component, patch }, 'node_referenced');
});

test('inherited anchor pivots offset both raw coordinates without changing resource or native parent relation', async (t) => {
	const project = fixture();
	const source = definition(project, 'Cell');
	source.properties.pivot = { x: 0.5, y: 0.25 };
	source.properties.pivotAsAnchor = true;
	const { saved } = await reopen(t, apply(t, project, row));
	const nodes = panel(saved).displayList;
	t.deepEqual(
		nodes.map((n) => n.position),
		[
			{ x: 70, y: 16 },
			{ x: 150, y: 16 },
			{ x: 230, y: 16 },
		],
	);
	const { pivot, pivotAsAnchor } = definition(saved, 'Cell').properties;
	t.true(pivotAsAnchor);
	t.deepEqual(pivot, source.properties.pivot);
	t.deepEqual(
		nodes.map((n) => n.position.x - n.size.width * pivot.x),
		[38, 118, 198],
	);
	for (const n of nodes)
		t.deepEqual(n.relations, [{ type: RelationType.Center_Center, targetNodeId: '', usePercent: false }]);
	replay(t, saved, row);
	const column: AuthorRequest = {
		...row,
		children: [{ ...cell, layout: { axis: 'column', anchor: 'end', gap: 8, mode: 'fixed' } }],
	};
	t.deepEqual(
		panel(apply(t, project, column)).displayList.map((n) => n.position),
		[
			{ x: 32, y: 48 },
			{ x: 32, y: 120 },
			{ x: 32, y: 192 },
		],
	);
	source.properties.pivotAsAnchor = false;
	t.is(panel(apply(t, project, row)).displayList[0]!.position.x, 38);
	source.properties.pivotAsAnchor = true;
	source.properties.pivot.y = 0.1;
	refuse(t, project, popup, 'unsupported_layout');
});

test('native Button title used by T2 survives deletion or replacement attempts after reopening', async (t) => {
	const { saved } = await reopen(t, apply(t, fixture(), popup));
	const button = panel(saved).displayList.find((n) => n.name === 'claim')!;
	t.true(button.gears.some((g) => g.kind === 'text'));
	for (const patch of [
		{ kind: 'delete', target: 'title' },
		{ kind: 'replace', target: '#title', child: { kind: 'graph', name: 'title' } },
	] as Patch[])
		refuse(t, saved, { component: 'Main/ClaimButton', patch: [grid, patch] }, 'node_referenced');
	replay(t, saved, popup);
});

test('native extension member names are protected only in the corresponding control', (t) => {
	for (const [extension, member] of [
		['Button', 'icon'],
		['Label', 'title'],
		['ComboBox', 'icon'],
		['ProgressBar', 'ani'],
		['ProgressBar', 'bar_v'],
		['Slider', 'grip'],
		['ScrollBar', 'arrow2'],
	] as const) {
		const project = fixture(true);
		const root = panel(project);
		root.properties.extensionType = extension;
		root.displayList[1]!.name = member;
		const change: AuthorRequest = { component, patch: [{ kind: 'delete', target: member }] };
		refuse(t, project, change, 'node_referenced');
		root.properties.extensionType = '';
		t.is(panel(apply(t, project, change)).displayList.length, 1);
	}
});

test('replacement cannot silently detach a separately declared or inserted identity', (t) => {
	const project = fixture(true);
	const base: Child = { name: 'base', kind: 'graph' };
	for (const target of ['base', '#n0']) {
		const replace: Patch = { kind: 'replace', target, child: { kind: 'text', name: 'other' } };
		refuse(t, project, { ...popup, children: [...popup.children!, base], patch: [replace] }, 'intent_conflict');
		refuse(
			t,
			project,
			{ component, patch: [{ kind: 'insert', target: 'title', child: base }, replace] },
			'intent_conflict',
		);
	}
});

const invalidXml = ['\0', '\u0001', '\u000b', '\u000c', '\u001f', '\ufffe', '\uffff', '\ud800', '\udfff'];
test('XML 1.0 forbidden code points cannot enter component paths, names or text patches', (t) => {
	for (const invalid of invalidXml) {
		const value = `x${invalid}y`;
		const project = fixture(true);
		for (const request of [
			{ ...popup, component: `Main/${value}/New` },
			{ ...popup, component: `Main/${value}` },
			{ ...popup, children: [{ kind: 'graph', name: value }] },
			{ ...popup, patch: [{ kind: 'set', target: 'title', props: { text: value } }] },
		] as AuthorRequest[])
			refuse(t, project, request, 'invalid_property');
	}
});

test('XML legal Unicode, surrogate pairs and escaped whitespace survive creation, patch, states and replay', async (t) => {
	const label = '奖励🎉';
	const text = '\t领取🙂 & <OK>\n';
	const request: AuthorRequest = {
		component: 'Main/窗口🎁/Panel',
		create,
		children: [{ kind: 'text', name: label }],
		patch: [{ kind: 'set', target: `@${label}`, props: { text } }],
		states: { '状态🚀': { '页🌱': { [`@${label}.visible`]: true } } },
		transitions: { '淡入😀': fade },
	};
	const { saved } = await reopen(t, apply(t, fixture(), request));
	t.like(panel(saved).displayList[0], { name: label, text });
	replay(t, saved, request);
});

test('ambiguous ComboBox dropdown blocks only candidate definitions and their consumers', (t) => {
	const project = fixture(true);
	const combo = definition(project, 'Cell');
	combo.properties.extensionType = 'ComboBox';
	combo.properties.dropdown = 'ui://Main/Panel';
	for (const name of ['Panel', 'ClaimButton']) {
		collection(project, name, 'list', '', []);
		definition(project, name).displayList.at(-1)!.name = 'list';
	}
	const main = project.packages[0]!;
	const copy = structuredClone(main.resources.find((r) => r.name === 'Panel')!);
	main.resources.push({ ...copy, id: 'otherpanel', path: '/other/' });
	const patch: Patch[] = [{ kind: 'replace', target: 'list', child: { name: 'other', kind: 'graph' } }];
	for (const name of [component, 'Main/other/Panel']) refuse(t, project, { component: name, patch }, 'ambiguous');
	refuse(t, project, row, 'ambiguous');
	const result = apply(t, project, { component: 'Main/ClaimButton', patch });
	t.is(definition(result, 'ClaimButton').displayList.at(-1)!.name, 'other');
});

for (const owner of ['component', 'list', 'tree'] as const)
	test(`recursive scroll resources respect active ${owner} pane and axes`, (t) => {
		const project = fixture(true);
		const body = definition(project, 'Cell');
		if (owner !== 'component') collection(project, 'Cell', owner, '', [], true);
		const pane = owner === 'component' ? body.properties : body.displayList[0];
		if (!('overflow' in pane)) throw new Error('Missing pane');
		const url = 'ui://Main/Panel';
		pane.headerRes = url;
		replay(t, apply(t, project, row), row);
		pane.overflow = 2;
		pane.scrollBarDisplay = 3;
		refuse(t, project, row, 'cycle');
		pane.headerRes = '';
		pane.footerRes = url;
		refuse(t, project, row, 'cycle');
		pane.footerRes = '';
		pane.vtScrollBarRes = url;
		pane.scrollType = 1;
		replay(t, apply(t, project, row), row);
		pane.scrollBarDisplay = 1;
		refuse(t, project, row, 'cycle');
		pane.scrollType = 0;
		replay(t, apply(t, project, row), row);
		pane.vtScrollBarRes = '';
		pane.hzScrollBarRes = url;
		refuse(t, project, row, 'cycle');
		pane.scrollType = 1;
		replay(t, apply(t, project, row), row);
		pane.scrollType = 2;
		refuse(t, project, row, 'cycle');
	});

function loaderProject(t: ExecutionContext, owner = 'Cell') {
	const project = apply(t, fixture(true), {
		component: 'Main/' + owner,
		children: [{ kind: 'loader', name: 'icon' }],
		states: { mode: { initial: {}, later: {} } },
	});
	const loader = definition(project, owner).displayList.at(-1)!;
	if (loader.kind !== 'loader') throw new Error('Missing Loader');
	return { project, loader };
}

test('recursive Loader base is cleared independently of selectable Icon Gear pages and fallback', (t) => {
	const { project, loader } = loaderProject(t);
	const url = 'ui://main0001panel';
	loader.url = url;
	refuse(t, project, row, 'cycle');
	loader.clearOnPublish = true;
	replay(t, apply(t, project, row), row);
});
for (const pageId of ['0', '1', 'default'])
	test(`recursive Loader Icon Gear ${pageId} survives clearOnPublish; unused default does not load`, (t) => {
		const { project, loader } = loaderProject(t);
		const icon = 'ui://Main/Panel';
		loader.clearOnPublish = true;
		loader.gears.push({
			kind: 'icon',
			name: '',
			controllerName: 'mode',
			states: pageId === 'default' ? [] : [{ pageId, value: { icon } }],
			defaultValue: pageId === 'default' ? { icon } : null,
			condition: '',
			positionsInPercent: false,
			tween: false,
			tweenDuration: 0.3,
			tweenDelay: 0,
			easeType: 5,
			customEasePath: '',
		});
		refuse(t, project, row, 'cycle');
		const gear = loader.gears[0];
		if (gear.kind !== 'icon') throw new Error('Missing Gear');
		gear.defaultValue = { icon };
		gear.states = ['0', '1'].map((pageId) => ({ pageId, value: { icon: '' } }));
		replay(t, apply(t, project, row), row);
		gear.states[1].value = null;
		refuse(t, project, row, 'cycle');
	});

test('recursive nested Icon overrides target actual Loaders, including cleared ones and forwarding Buttons', (t) => {
	const { project, loader } = loaderProject(t, 'ClaimButton');
	loader.clearOnPublish = true;
	const nested = apply(t, project, {
		component: 'Main/Cell',
		children: [{ name: 'button', kind: 'component', resource: 'Main/ClaimButton' }],
	});
	const instance = definition(nested, 'Cell').displayList[0];
	if (instance.kind !== 'component' || instance.instanceProperties?.extensionType !== 'Button')
		throw new Error('Missing button');
	const value = 'ui://Main/Panel';
	instance.propertyOverrides = [{ target: 'icon', propertyId: 1, value }];
	refuse(t, nested, row, 'cycle');
	instance.propertyOverrides = [{ target: 'title', propertyId: 0, value }];
	replay(t, apply(t, nested, row), row);
	instance.instanceProperties.icon = value;
	refuse(t, nested, row, 'cycle');
});

test('recursive transitive list override follows the component path but ignores cleared items', (t) => {
	const { project } = loaderProject(t, 'ClaimButton');
	const nested = apply(t, project, {
		component: 'Main/Cell',
		children: [{ name: 'button', kind: 'component', resource: 'Main/ClaimButton' }],
	});
	const doc = new Document();
	doc.createPackage('Main').addResource(doc.createComponent('Host').setId('host').setPath('/'));
	nested.packages[0].resources.push(liftDocumentToUamProject(doc).packages[0].resources[0]);
	collection(nested, 'Host', 'list', 'ui://Main/Cell', [null]);
	const list = definition(nested, 'Host').displayList[0];
	if (list.kind !== 'list') throw new Error('Missing list');
	list.listItems[0].propertyOverrides = [{ target: 'button.icon', propertyId: 1, value: 'ui://Main/Panel' }];
	const input: AuthorRequest = { component, children: [{ name: 'host', kind: 'component', resource: 'Main/Host' }] };
	refuse(t, nested, input, 'cycle');
	list.autoClearItems = true;
	replay(t, apply(t, nested, input), input);
});

test('recursive scroll header on a transitive dependency blocks only its consumers', (t) => {
	const project = fixture(true);
	collection(project, 'Cell', 'list', 'ui://Main/ClaimButton', [null]);
	const pane = definition(project, 'ClaimButton').properties;
	pane.overflow = 2;
	pane.headerRes = 'ui://Main/Panel';
	refuse(t, project, row, 'cycle');
	pane.overflow = 1;
	replay(t, apply(t, project, row), row);
});

test('forward resource aliases preserve sibling insertion order and replay', async (t) => {
	const input: AuthorRequest = {
		component,
		patch: [
			{ kind: 'insert', target: 'title', child: { name: 'a', kind: 'image', resource: '@b' } },
			{ kind: 'insert', target: 'title', child: { name: 'b', kind: 'image', resource: 'Art/frame.png' } },
		],
	};
	const result = apply(t, fixture(true), input);
	t.deepEqual(
		panel(result).displayList.map((node) => node.name),
		['base', 'a', 'b', 'title'],
	);
	replay(t, result, input);
	const { saved } = await reopen(t, result);
	replay(t, saved, input);
});

test('opposite resource and anchor edges are independent, not an insertion cycle', (t) => {
	const input: AuthorRequest = {
		component,
		patch: [
			{ kind: 'insert', target: '@b', child: { name: 'a', kind: 'image', resource: 'Art/frame.png' } },
			{ kind: 'insert', target: 'title', child: { name: 'b', kind: 'image', resource: '@a' } },
		],
	};
	const result = apply(t, fixture(true), input);
	t.deepEqual(
		panel(result).displayList.map((node) => node.name),
		['base', 'a', 'b', 'title'],
	);
	replay(t, result, input);
});

for (const kind of ['list', 'tree'] as const)
	test(`nested Icon override traverses named ${kind} items and rejects ambiguous targets`, (t) => {
		const { project } = loaderProject(t, 'ClaimButton');
		const doc = new Document();
		doc.createPackage('Main').addResource(doc.createComponent('Host').setId('host').setPath('/'));
		project.packages[0].resources.push(liftDocumentToUamProject(doc).packages[0].resources[0]);
		const nested = apply(t, project, {
			component: 'Main/Host',
			children: [{ name: 'cell', kind: 'component', resource: 'Main/Cell' }],
		});
		const instance = definition(nested, 'Host').displayList[0];
		if (instance.kind !== 'component') throw new Error('Missing Cell');
		instance.propertyOverrides = [{ target: 'items.entry.icon', propertyId: 1, value: 'ui://Main/Panel' }];
		collection(nested, 'Cell', kind, 'ui://Main/ClaimButton', [null]);
		const list = definition(nested, 'Cell').displayList[0];
		if (list.kind !== kind) throw new Error('Missing items');
		const entry = list.listItems[0];
		entry.name = 'entry';
		const input: AuthorRequest = {
			component,
			children: [{ name: 'host', kind: 'component', resource: 'Main/Host' }],
		};
		refuse(t, nested, input, 'cycle');
		entry.url = list.defaultItem;
		list.defaultItem = '';
		refuse(t, nested, input, 'cycle');
		list.listItems.push(structuredClone(entry));
		refuse(t, nested, input, 'ambiguous');
		list.autoClearItems = true;
		replay(t, apply(t, nested, input), input);
	});

for (const owner of ['instance', 'list'] as const)
	test(`only selectable Buttons activate ${owner} selectedIcon; ordinary icon remains active`, (t) => {
		let { project } = loaderProject(t, 'ClaimButton');
		function overlay() {
			if (owner === 'instance') {
				project = apply(t, project, {
					component: 'Main/Cell',
					children: [{ name: 'button', kind: 'component', resource: 'Main/ClaimButton' }],
				});
				const instance = definition(project, 'Cell').displayList[0];
				if (instance.kind !== 'component' || instance.instanceProperties?.extensionType !== 'Button')
					throw new Error('Missing Button');
				return instance.instanceProperties;
			}
			collection(project, 'Cell', 'list', 'ui://Main/ClaimButton', [null]);
			const list = definition(project, 'Cell').displayList[0];
			if (list.kind !== 'list') throw new Error('Missing list');
			return list.listItems[0];
		}
		const item = overlay();
		item.selectedIcon = 'ui://Main/Panel';
		replay(t, apply(t, project, row), row);
		const properties = definition(project, 'ClaimButton').properties;
		for (const mode of [1, 2]) {
			properties.buttonMode = mode;
			refuse(t, project, row, 'cycle');
		}
		properties.buttonMode = 0;
		item.icon = item.selectedIcon;
		refuse(t, project, row, 'cycle');
	});

test('mixed alias dependencies preserve declared sibling groups through reopen and replay', async (t) => {
	const input: AuthorRequest = {
		component,
		patch: [
			{ kind: 'insert', target: '@b', child: { name: 'x', kind: 'image', resource: 'Art/frame.png' } },
			{ kind: 'insert', target: 'title', child: { name: 'a', kind: 'image', resource: '@b' } },
			{ kind: 'insert', target: 'title', child: { name: 'b', kind: 'image', resource: '@x' } },
		],
	};
	const result = apply(t, fixture(true), input);
	t.deepEqual(
		panel(result).displayList.map((n) => n.name),
		['base', 'a', 'x', 'b', 'title'],
	);
	const { saved } = await reopen(t, result);
	replay(t, saved, input);
	const list = panel(saved).displayList;
	list.splice(3, 0, ...list.splice(1, 1));
	refuse(t, saved, input, 'intent_conflict');
});

test('creation-only initial and crossOffset account for pivots and preserve manual geometry on replay', async (t) => {
	const project = fixture();
	const source = definition(project, 'Cell');
	source.properties.pivotAsAnchor = true;
	source.properties.pivot = { x: 0.5, y: 0.25 };
	const initial = { position: { x: 10, y: 12 }, size: { width: 80, height: 40 } };
	const child: Child = { kind: 'component', name: 'single', resource: 'Main/Cell', initial };
	const request: AuthorRequest = {
		...row,
		children: [child, { ...cell, layout: { ...cell.layout!, crossOffset: 20 } }],
	};
	const { saved } = await reopen(t, apply(t, project, request));
	t.deepEqual(
		panel(saved).displayList.map((n) => n.position),
		[
			{ x: 50, y: 22 },
			{ x: 70, y: 36 },
			{ x: 150, y: 36 },
			{ x: 230, y: 36 },
		],
	);
	const manual = apply(t, saved, {
		component,
		patch: [
			{ kind: 'set', target: 'single', props: { position: { x: 97, y: 98 }, size: { width: 66, height: 70 } } },
		],
	});
	replay(t, manual, request);
	for (const invalid of [
		{ layout: cell.layout },
		{ initial: { position: { x: 1.5, y: 0 } } },
		{ initial: { size: { width: 0, height: 4 } } },
		{ initial: { position: { x: 2147483647, y: 10 } } },
		{ initial: { size: { width: 80, height: 41 }, position: { x: 10, y: 12 } } },
	])
		refuse(t, manual, { component, children: [{ ...child, ...invalid }] });
	for (const crossOffset of [0.5, 2147483648, NaN])
		refuse(t, manual, { component, children: [{ ...cell, layout: { ...cell.layout!, crossOffset } }] });
});

test('scale down-effect overrides an anchored Button pivot in both initial and layout placement', async (t) => {
	const source = fixture();
	const button = definition(source, 'ClaimButton');
	button.size = { width: 140, height: 40 };
	Object.assign(button.properties, { pivot: { x: 0.25, y: 0.5 }, pivotAsAnchor: true, downEffect: 2 });
	const base = { kind: 'component' as const, resource: 'Main/ClaimButton' };
	const request: AuthorRequest = {
		component,
		create,
		children: [
			{ ...base, name: 'first', initial: { position: { x: 80, y: 12 } } },
			{
				...base,
				name: 'second',
				layout: { axis: 'row', mode: 'fixed', anchor: 'center', gap: 0, crossOffset: 70 },
			},
		],
	};
	const { saved } = await reopen(t, apply(t, source, request));
	t.deepEqual(
		panel(saved).displayList.map((n) => n.position),
		[
			{ x: 150, y: 32 },
			{ x: 150, y: 90 },
		],
	);
	replay(t, saved, request);
	button.properties.pivotAsAnchor = false;
	t.deepEqual(
		panel(apply(t, source, request)).displayList.map((n) => n.position),
		[
			{ x: 80, y: 12 },
			{ x: 80, y: 70 },
		],
	);
});

test('inherited min and max reject clamped initial sizes and layout geometry on either axis', (t) => {
	const source = fixture();
	const cellDef = definition(source, 'Cell');
	const initial: AuthorRequest = {
		component,
		create,
		children: [
			{
				name: 'one',
				kind: 'component',
				resource: 'Main/Cell',
				initial: { position: { x: 80, y: 12 }, size: { width: 80, height: 40 } },
			},
		],
	};
	for (const [limit, size] of [
		['minSize', { width: 100, height: 0 }],
		['minSize', { width: 0, height: 70 }],
		['maxSize', { width: 60, height: 0 }],
		['maxSize', { width: 0, height: 36 }],
	] as const) {
		cellDef.properties[limit] = { ...size };
		for (const request of [initial, row]) refuse(t, source, request, 'unsupported_layout');
		cellDef.properties[limit] = { width: 0, height: 0 };
	}
	cellDef.properties.minSize = { width: 64, height: 40 };
	cellDef.properties.maxSize = { width: 80, height: 64 };
	for (const request of [initial, row]) replay(t, apply(t, source, request), request);
});
