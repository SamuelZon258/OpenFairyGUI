import { rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeIO } from '@openfairygui/core/node';
import {
	readProjectAsUam,
	writeProjectFromUam,
	Document,
	EaseType,
	liftDocumentToUamProject,
	TransitionActionType,
} from '@openfairygui/core';
import { applyUamTransaction, validateTransactionSupport, type UamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import {
	compileStates,
	compileTransitions,
	type States,
	compileIntent,
	type AuthorRequest,
	type EditPlan,
	type Transitions,
} from '../src/index.js';

const component = 'Main/RewardPanel';
const scope = { packageId: 'main', componentResourceId: 'reward01' };
const request: AuthorRequest = rewardPanelRequest;
const { intro } = rewardPanelRequest.transitions;

function fixture(groups = false) {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main');
	const shared = doc.createPackage('Shared').setId('pkgshare');
	shared.addResource(
		doc.createImageResource('red').setId('red').setPath('/').setFileName('red.png').setExported(true),
	);
	const button = doc
		.createComponent('ClaimButton')
		.setId('claimbtn')
		.setPath('/')
		.setSize(200, 48)
		.setExtensionType('Button');
	button.addChild(doc.createGTextField('title').setId('button-title').setText('领取奖励'));
	main.addResource(button);
	const panel = doc.createComponent('RewardPanel').setId('reward01').setPath('/').setSize(360, 280);
	panel.addChild(doc.createGGraph('background').setId('panel-bg').setSize(360, 280));
	panel.addChild(doc.createGTextField('title').setId('reward-title').setText('每日奖励'));
	panel.addChild(doc.createGImage('rewardIcon').setId('reward-icon').setSrc('red').setPackageId('pkgshare'));
	panel.addChild(
		doc
			.createGComponent('claimButton')
			.setId('claim-button')
			.setSrc('claimbtn')
			.setXY(80, 160)
			.setSize(200, 48)
			.setInstanceExtType('Button')
			.setInstanceTitle('领取奖励'),
	);
	panel.addChild(
		doc.createGTextField('claimedMark').setId('claimed-mark').setText('✓ 奖励已领取').setTouchable(false),
	);
	if (groups) {
		panel.addChild(doc.createGGroup('row').setId('g1').setAdvanced(true));
		panel.addChild(doc.createGGroup('guide').setId('g2'));
	}
	main.addResource(panel);
	return liftDocumentToUamProject(doc);
}

function panel(project: UamProject) {
	const resource = project.packages[0]!.resources.find((r) => r.id === scope.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing reward panel');
	return resource.component;
}

function apply(t: ExecutionContext, project: UamProject, plan: EditPlan) {
	t.deepEqual(plan.blockers, []);
	t.deepEqual(validateTransactionSupport(project, plan.operations), []);
	return applyUamTransaction(project, plan.operations);
}

function seeded(t: ExecutionContext) {
	const project = fixture();
	return apply(t, project, compileIntent(project, request));
}

function blocked(t: ExecutionContext, plan: EditPlan) {
	t.true(plan.blockers.length > 0);
	t.deepEqual(plan.operations, []);
	t.deepEqual(plan.affected, []);
}

test('reward state and intro', (t) => {
	const project = fixture();
	const original = structuredClone({ project, request });
	const plan = compileIntent(project, request);
	t.deepEqual(
		plan.operations.map((op) => op.kind),
		['addController', 'addGear', 'addGear', 'addGear', 'addTransition'],
	);
	t.deepEqual(plan.warnings, []);
	const edited = apply(t, project, plan);
	t.deepEqual({ project, request }, original);
	const model = panel(edited);
	const controller = model.controllers[0]!;
	t.is(controller.selectedIndex, 0);
	t.is(controller.homePageType, 'default');
	t.deepEqual(
		controller.pages.map((page) => page.name),
		['Locked', 'Claimable', 'Claimed'],
	);
	t.is(new Set(controller.pages.map((page) => page.id)).size, 3);
	const button = model.displayList[3]!;
	const [look, text] = button.gears;
	const display = model.displayList[4]!.gears[0];
	if (text?.kind !== 'text' || look?.kind !== 'look' || display?.kind !== 'display')
		return t.fail('Missing reward gears');
	t.deepEqual(
		text.states.map((s) => s.pageId),
		controller.pages.map((page) => page.id),
	);
	t.deepEqual(
		text.states.map((s) => s.value?.text),
		['未达成', '领取奖励', '已领取'],
	);
	t.deepEqual(
		look.states.map((s) => s.value?.touchable),
		[false, true, false],
	);
	t.deepEqual(
		look.states.map((s) => s.value?.grayed),
		[true, false, true],
	);
	t.deepEqual(
		controller.pages.map((p) => display.visibleOnPageIds.includes(p.id)),
		[false, false, true],
	);
	const transition = model.transitions[0]!;
	t.is(transition.fps, 30);
	t.deepEqual(
		transition.items.map((i) => i.duration),
		[12, 12],
	);
	t.true(
		transition.items.every(
			(i) => i.targetNodeId === '' && i.tween && i.time === 0 && i.easeType === EaseType.QuadOut,
		),
	);
	t.like(transition.items[0], { actionType: TransitionActionType.Alpha, startValue: ['0'], endValue: ['1'] });
	t.like(transition.items[1], { actionType: TransitionActionType.XY, startValue: ['-', '24'], endValue: ['-', '0'] });
	button.position = { x: 33, y: 124 };
	const replay = compileIntent(edited, request);
	t.deepEqual(replay.blockers, []);
	t.deepEqual(replay.operations, []);
	t.deepEqual(replay.affected, []);
	t.deepEqual(button.position, { x: 33, y: 124 });
});

test('one page edit preserves look fields, defaults, other pages, sibling gears and intro', (t) => {
	const project = seeded(t);
	const model = panel(project);
	const button = model.displayList[3]!;
	const look = button.gears[0];
	if (look?.kind !== 'look') return t.fail('Missing look gear');
	look.defaultValue = { alpha: 0.6, rotation: 3, grayed: false, touchable: false };
	look.tweenDelay = 0.5;
	look.states[1]!.value!.rotation = 46;
	const original = structuredClone(model);
	const change = {
		component,
		states: { rewardState: { Claimable: { '#claim-button.title': '立刻领取', 'claimButton.touchable': false } } },
	};
	const edit = compileIntent(project, change);
	t.deepEqual(
		edit.operations.map((op) => op.kind),
		['updateGear', 'updateGear'],
	);
	const result = apply(t, project, edit);
	t.deepEqual(model, original);
	const expected = structuredClone(button.gears);
	const [updated, text] = expected;
	if (text?.kind !== 'text' || updated?.kind !== 'look') return t.fail('Missing original gears');
	text.states[1]!.value!.text = '立刻领取';
	updated.states[1]!.value!.touchable = false;
	t.deepEqual(panel(result).displayList[3]!.gears, expected);
	t.deepEqual(panel(result).transitions, original.transitions);
	t.deepEqual(panel(result).controllers, original.controllers);
	t.deepEqual(compileIntent(result, change).operations, []);
});

test('extend an existing controller without changing IDs, actions, remarks, home or selection', (t) => {
	const project = fixture();
	const model = panel(project);
	model.controllers.push({
		name: 'rewardState',
		selectedIndex: 1,
		alias: 'keep',
		exported: false,
		autoRadioGroupDepth: true,
		homePageType: 'specific',
		homePage: '2',
		pages: [
			{ id: '0', name: 'Other', remark: 'untouched' },
			{ id: '2', name: 'Locked', remark: 'locked' },
		],
		actions: [
			{
				name: 'play',
				actionType: 0,
				fromPageIds: ['0'],
				toPageIds: ['2'],
				transitionName: 'intro',
				playTimes: 1,
				delay: 0,
				stopOnExit: true,
				targetNodeId: '',
				controllerName: '',
				targetPage: '',
			},
		],
	});
	model.transitions.push({
		name: 'intro',
		autoPlay: false,
		autoPlayTimes: 1,
		autoPlayDelay: 0,
		options: 0,
		fps: 30,
		items: [],
	});
	const old = structuredClone(model.controllers[0]!);
	const edit = compileIntent(project, request);
	t.is(edit.operations[0]?.kind, 'updateController');
	const result = apply(t, project, edit);
	const controller = panel(result).controllers[0]!;
	t.deepEqual(controller, {
		...old,
		pages: [...old.pages, { id: '1', name: 'Claimable', remark: '' }, { id: '3', name: 'Claimed', remark: '' }],
	});
	t.like(panel(result).displayList[4]!.gears[0], { visibleOnPageIds: ['0', '3'] });
	t.deepEqual(compileIntent(result, request).operations, []);
});

test('actual fps, rounded duration and partial track updates preserve other keys, labels and options', (t) => {
	const project = seeded(t);
	const model = panel(project);
	const transition = model.transitions[0]!;
	transition.fps = 24;
	transition.options = 3;
	transition.autoPlay = true;
	transition.items[0]!.label = 'phase';
	transition.items.push({ ...transition.items[0]!, time: 20, label: 'later' });
	const original = structuredClone(transition);
	const change: Transitions = { intro: { target: 'self', duration: '0.4s', ease: 'Linear', alpha: [0.25, 1] } };
	const edit = compileTransitions(model, change, scope);
	t.deepEqual(
		edit.operations.map((op) => op.kind),
		['updateTransition'],
	);
	t.regex(edit.warnings.join(' '), /24/);
	t.regex(edit.warnings.join(' '), /10/);
	const result = apply(t, project, edit);
	t.deepEqual(transition, original);
	Object.assign(original.items[0]!, { duration: 10, easeType: EaseType.Linear, startValue: ['0.25'] });
	t.deepEqual(panel(result).transitions[0], original);
	t.deepEqual(compileIntent(result, { component, transitions: change }).operations, []);
});

test('public state compiler resolves scoped IDs, sparse look overrides and missing pages from the current snapshot', (t) => {
	const project = fixture();
	const model = panel(project);
	const button = model.displayList[3]!;
	button.rotation = 28;
	button.alpha = 0.5;
	const edit = compileStates(
		model,
		{ foo: { a: {}, b: { '#claim-button.grayed': true, 'title.text': 'Hello' } } },
		scope,
	);
	const result = apply(t, project, edit);
	t.like(panel(result).displayList[3]!.gears[0], {
		kind: 'look',
		defaultValue: null,
		states: [{ pageId: '1', value: { alpha: 0.5, rotation: 28, grayed: true, touchable: true } }],
	});
	t.like(panel(result).displayList[1]!.gears[0], {
		kind: 'text',
		defaultValue: null,
		states: [{ pageId: '1', value: { text: 'Hello' } }],
	});
});

test('controller, page, gear and track conflicts refuse the entire batch', (t) => {
	const project = seeded(t);
	const model = panel(project);
	const transition = model.transitions[0]!;
	const controller = model.controllers[0]!;
	const other = { ...controller, name: 'other' };
	model.controllers.push(other);
	model.displayList[3]!.gears[0]!.controllerName = 'other';
	transition.items.push({ ...transition.items[0]! });
	const conflict = compileIntent(project, request);
	blocked(t, conflict);
	t.deepEqual(conflict.blockers.map((b) => b.code).sort(), ['ambiguous', 'gear_conflict']);
	transition.items.pop();
	model.displayList[3]!.gears[0]!.controllerName = 'rewardState';
	for (const time of [0, 6]) {
		transition.items.push({ ...transition.items[0]!, time });
		blocked(t, compileIntent(project, request));
		transition.items.pop();
	}
	model.controllers.push(controller);
	blocked(t, compileIntent(project, request));
	model.controllers.pop();
	controller.pages.push({ ...controller.pages[0]!, id: 'x' });
	blocked(t, compileIntent(project, request));
	controller.pages.pop();
	model.transitions.push(transition);
	blocked(t, compileIntent(project, request));
});

test('reject competing in-batch look gears, unsupported visibility and incompatible targets', (t) => {
	const project = fixture();
	const invalid: States[] = [
		{ a: { page: { 'claimButton.touchable': true } }, b: { page: { '#claim-button.grayed': true } } },
		{ a: { page: { 'claimButton.touchable': true, '#claim-button.touchable': false } } },
		{ a: { page: { 'claimedMark.visible': false } } },
		{ a: { page: { 'background.title': 'wrong' } } },
		{ a: { page: { 'claimButton.text': 'wrong' } } },
		{ a: { page: { 'claimButton.alpha': 2 } } },
		{ a: { 'bad,page': {} } },
	];
	for (const states of invalid) blocked(t, compileIntent(project, { ...request, states }));
	panel(project).displayList[4]!.visible = false;
	blocked(t, compileIntent(project, request));
});

test('transitions reject invalid durations, non-data fields, unsupported ease, values and child offsets', (t) => {
	const project = fixture();
	for (const input of [
		{ ...intro, duration: '0.001s' },
		{ ...intro, duration: '0.4s + script()' },
		{ ...intro, duration: '-1s' },
		{ ...intro, ease: 'Custom' },
		{ ...intro, ease: 'constructor' },
		{ ...intro, ease: '5' },
		{ ...intro, target: 'claimButton' },
		{ ...intro, alpha: [0, 2] },
		{ ...intro, alpha: [0.555, 1] },
		{ ...intro, offsetY: [0, 1.005] },
		{ ...intro, offsetY: [NaN, 0] },
		{ ...intro, script: 'x' },
		{ target: 'self', duration: '1s', ease: 'Linear' },
		{
			...intro,
			get alpha(): never {
				throw new Error('getter executed');
			},
		},
	])
		blocked(t, compileTransitions(panel(project), { intro: input } as Transitions, scope));
	const edit = compileIntent(project, {
		component,
		transitions: { fade: { target: 'claimButton', duration: '1s', ease: 'Linear', alpha: [0, 1] } },
	});
	const result = apply(t, project, edit);
	t.is(panel(result).transitions[0]?.items[0]?.targetNodeId, 'claim-button');
});

test('mixed unsupported or invalid edits never leak a behavior batch', (t) => {
	const project = fixture();
	const mixed: AuthorRequest = {
		...request,
		children: [{ name: 'label', kind: 'text' }],
		patch: [{ kind: 'set', target: 'claimButton', props: { visible: false } }],
	};
	const result = apply(t, project, compileIntent(project, mixed));
	t.is(panel(result).displayList.at(-1)?.name, 'label');
	t.false(panel(result).displayList[3]!.visible);
	t.is(panel(result).displayList[3]!.gears.length, 2);
	t.is(panel(result).transitions[0]!.name, 'intro');
	t.deepEqual(compileIntent(result, mixed).operations, []);
	for (const extra of [
		{ children: [{ name: 'claimButton', kind: 'text' }] },
		{ patch: [{ kind: 'set', target: 'claimButton', props: { touchable: false } }] },
		{ states: { a: { page: { 'gone.visible': true } } } },
		{ transitions: { intro: { ...intro, ease: 'bad' } } },
	])
		blocked(t, compileIntent(project, { ...request, ...extra } as AuthorRequest));
});

test('a single title update keeps the original slot before look; display updates retain all other pages', (t) => {
	const project = seeded(t);
	const body = panel(project);
	const [title, look] = body.displayList[3]!.gears.reverse();
	if (title?.kind !== 'text') return t.fail('Missing title');
	const change = {
		component,
		states: { rewardState: { Claimable: { 'claimButton.title': '领取！', 'claimedMark.visible': true } } },
	};
	const plan = compileIntent(project, change);
	const result = apply(t, project, plan);
	const expected = structuredClone(title);
	expected.states[1]!.value = { text: '领取！' };
	t.deepEqual(panel(result).displayList[3]!.gears, [expected, look!]);
	t.like(panel(result).displayList[4]!.gears[0], { visibleOnPageIds: ['2', '1'] });
	t.deepEqual(compileIntent(result, change).operations, []);
});

test('combined XY preserves X; paths, percent XY, non-tweens and timing conflicts block', (t) => {
	const project = seeded(t);
	const xy = panel(project).transitions[0]!.items[1]!;
	xy.startValue[0] = '12';
	xy.endValue[0] = '8';
	const change: AuthorRequest = { component, transitions: { intro: { ...intro, offsetY: [11.25, -0.57] } } };
	const result = apply(t, project, compileIntent(project, change));
	t.like(panel(result).transitions[0]!.items[1], { startValue: ['12', '11.25'], endValue: ['8', '-0.57'] });
	for (const extra of [
		{ duration: 10 },
		{ easeType: EaseType.Linear },
		{ path: 'existing' },
		{ startValue: ['1', '2', '0.25', '0.75'] },
		{ tween: false },
	]) {
		const copy = structuredClone(project);
		Object.assign(panel(copy).transitions[0]!.items[1]!, extra);
		blocked(t, compileIntent(copy, change));
	}
});

test('reject lossy look numbers and text gear delimiters before host staging', (t) => {
	const project = fixture();
	for (const [field, value] of [
		['title', 'x|y'],
		['alpha', 0.123],
		['rotation', 1.005],
	] as const)
		blocked(t, compileStates(panel(project), { a: { b: { [`claimButton.${field}`]: value } } }, scope));
});

async function reopen(t: ExecutionContext, project: UamProject) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-intent-panel-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const io = new NodeIO();
	const file = path.join(dir, 'reward.fairy');
	await writeProjectFromUam(io, project, file);
	return readProjectAsUam(io, file);
}

test('reward and fractional endpoints replay after isolated project write and reopen', async (t) => {
	const project = fixture();
	const input: AuthorRequest = {
		...request,
		transitions: { intro, fade: { ...intro, alpha: [0.29, 0.57], offsetY: [-1.25, 0] } },
	};
	const result = apply(t, project, compileIntent(project, input));
	const reopened = await reopen(t, result);
	const replay = compileIntent(reopened, input);
	t.deepEqual(replay.blockers, []);
	t.deepEqual(replay.operations, []);
	t.deepEqual(
		panel(reopened).displayList.map((n) => n.gears),
		panel(result).displayList.map((n) => n.gears),
	);
	t.deepEqual(panel(reopened).controllers, panel(result).controllers);
	t.deepEqual(panel(reopened).transitions, panel(result).transitions);
});

test('child alpha and look conflict in either order, even for a touchability-only change', (t) => {
	const project = fixture();
	const states = { state: { page: { 'claimButton.touchable': false } } };
	const transitions: Transitions = {
		fade: { target: '#claim-button', duration: '1s', ease: 'Linear', alpha: [0, 1] },
	};
	const withLook = apply(t, project, compileIntent(project, { component, states }));
	const withAlpha = apply(t, project, compileIntent(project, { component, transitions }));
	for (const plan of [
		compileIntent(project, { component, states, transitions }),
		compileTransitions(panel(withLook), transitions, scope),
		compileStates(panel(withAlpha), states, scope),
	]) {
		blocked(t, plan);
		t.like(plan.blockers[0], { code: 'gear_conflict', target: '#claim-button.alpha' });
	}
	const independent = compileIntent(withLook, {
		component,
		transitions: { intro, fade: { ...transitions.fade!, target: 'claimedMark' } },
	});
	t.is(panel(apply(t, withLook, independent)).transitions.length, 2);
	// A pre-existing pair on a different track is not a reason to reject a self-only change.
	panel(withLook).transitions.push(panel(withAlpha).transitions[0]!);
	const unrelated = compileIntent(withLook, { component, transitions: { fade: intro } });
	t.deepEqual(unrelated.blockers, []);
	t.is(unrelated.operations[0]?.kind, 'updateTransition');
});

test('groups refuse Look; ordinary groups also refuse display atomically', (t) => {
	const project = fixture(true);
	const model = panel(project);
	for (const [key, value] of [
		['row.grayed', true],
		['#g1.touchable', false],
		['row.rotation', 15],
		['row.alpha', 0.5],
		['guide.visible', true],
		['#g2.grayed', true],
	] as const) {
		const states = { state: { Locked: { [key]: value, 'title.text': 'valid' } } };
		blocked(t, compileStates(model, states, scope));
		blocked(t, compileIntent(project, { ...request, states }));
	}
});

test('ordinary group alpha transitions block the entire batch', (t) => {
	const project = fixture(true);
	const model = panel(project);
	const transitions: Transitions = { intro, fade: { target: '#g2', duration: '1s', ease: 'Linear', alpha: [0, 1] } };
	blocked(t, compileTransitions(model, transitions, scope));
	blocked(t, compileIntent(project, { ...request, transitions }));
});

test('advanced group display and alpha survive save and replay', async (t) => {
	const project = fixture(true);
	const states = { state: { Locked: { 'row.visible': false }, Claimable: { '#g1.visible': true } } };
	const transitions: Transitions = { fade: { target: 'row', duration: '1s', ease: 'Linear', alpha: [0, 1] } };
	const input = { component, states, transitions };
	const result = await reopen(t, apply(t, project, compileIntent(project, input)));
	const model = panel(result);
	t.like(
		model.displayList.find((node) => node.id === 'g1'),
		{ advanced: true, gears: [{ kind: 'display', visibleOnPageIds: ['1'] }] },
	);
	t.is(model.transitions[0]!.items[0]!.targetNodeId, 'g1');
	t.deepEqual(compileIntent(result, input), { operations: [], affected: [], blockers: [], warnings: [] });
});

test('lossy text edges and CR normalization block title and text edits', (t) => {
	const project = fixture();
	for (const text of [' 领取奖励 ', '\u00a0领取', '领取\u3000', 'a\rb', 'a\r\nb', '   ']) {
		for (const key of ['claimButton.title', 'title.text']) {
			const states = { state: { Locked: { [key]: text } } };
			blocked(t, compileStates(panel(project), states, scope));
			blocked(t, compileIntent(project, { ...request, states }));
		}
	}
});

test('lossy text boundaries use merged non-null states and a separate default', (t) => {
	const current = seeded(t);
	const model = panel(current);
	const gear = model.displayList[3]!.gears[1]!;
	if (gear.kind !== 'text') return t.fail('Missing title gear');
	gear.states[0]!.value = null;
	for (const [page, value] of [
		['Claimable', ' 领取'],
		['Claimed', '已领取 '],
		['New', '领取 '],
	] as const) {
		const states = { rewardState: { [page]: { 'claimButton.title': value } } };
		blocked(t, compileStates(model, states, scope));
	}
	gear.defaultValue = { text: ' padded ' };
	blocked(t, compileStates(model, { rewardState: { Claimable: { 'claimButton.title': 'new' } } }, scope));
});

test('lossy behavior names and canonical collisions block without binding a different identity', async (t) => {
	const project = await reopen(t, seeded(t));
	const model = panel(project);
	const invalid: States[] = [
		{ ' rewardState': { Locked: {} } },
		{ rewardState: { 'Claimed ': {} } },
		{ state: { A: {}, 'A ': {} } },
		{ state: { A: {} }, 'state ': { B: {} } },
		{ 'new\rstate': { A: {} } },
		{ state: { 'a\rb': {}, Z: {} } },
	];
	for (const states of invalid) {
		blocked(t, compileStates(model, states, scope));
		blocked(t, compileIntent(project, { component, states, transitions: { valid: intro } }));
	}
});

test('lossy transition names and baseline collisions block the entire batch', async (t) => {
	const project = await reopen(t, seeded(t));
	const model = panel(project);
	for (const name of ['intro ', ' new', 'fa\rde', 'valid\t']) {
		const transitions = { valid: intro, [name]: intro };
		blocked(t, compileTransitions(model, transitions, scope));
		blocked(t, compileIntent(project, { component, transitions, states: { valid: { page: {} } } }));
	}
	// A noncanonical baseline must not be mistaken for a different, free name.
	model.controllers.push({ ...model.controllers[0]!, name: ' state ' });
	model.transitions[0]!.name = ' fade ';
	blocked(t, compileStates(model, { state: { page: {} } }, scope));
	blocked(t, compileTransitions(model, { fade: intro }, scope));
});

test('distinct page names, interior padding, escaped edges and empty text survive partial edit and replay', async (t) => {
	const project = fixture();
	const input: AuthorRequest = {
		component,
		states: {
			'reward state': {
				'A ': { 'claimButton.title': 'first ', 'title.text': '' },
				A: { 'claimButton.title': ' middle ', 'title.text': '  ' },
				' A': { 'claimButton.title': ' last', 'title.text': '\t title \n' },
			},
		},
		transitions: { 'intro fade': intro },
	};
	const result = await reopen(t, apply(t, project, compileIntent(project, input)));
	const model = panel(result);
	t.deepEqual(
		model.controllers[0]!.pages.map((page) => page.name),
		['A ', 'A', ' A'],
	);
	t.deepEqual(compileIntent(result, input), { operations: [], affected: [], blockers: [], warnings: [] });
	const text = model.displayList[1]!.gears.find((gear) => gear.kind === 'text');
	t.deepEqual(
		text?.states.map((state) => state.value?.text),
		['', '  ', '\t title \n'],
	);
	const edit = { component, states: { 'reward state': { A: { 'claimButton.title': '  changed  ' } } } };
	const edited = await reopen(t, apply(t, result, compileIntent(result, edit)));
	const gear = panel(edited).displayList[3]!.gears.find((g) => g.kind === 'text');
	t.deepEqual(
		gear?.states.map((s) => s.value?.text),
		['first ', '  changed  ', ' last'],
	);
	t.deepEqual(compileIntent(edited, edit), { operations: [], affected: [], blockers: [], warnings: [] });
});

test('standalone and combined T2 helpers refuse XML 1.0 forbidden names, page names and text', (t) => {
	const project = fixture();
	const model = panel(project);
	for (const invalid of ['\u0000', '\u001b', '\ufffe', '\uffff', '\ud800', '\udfff']) {
		const value = `x${invalid}y`;
		for (const states of [
			{ [value]: { Ready: { 'title.text': 'title' } } },
			{ s: { [value]: { 'title.text': 'title' } } },
			{ s: { Ready: { 'title.text': value } } },
			{ s: { Ready: { 'claimButton.title': value } } },
		] as States[]) {
			blocked(t, compileStates(model, states, scope));
			blocked(t, compileIntent(project, { ...request, states }));
		}
		const transitions = { [value]: intro };
		blocked(t, compileTransitions(model, transitions, scope));
		blocked(t, compileIntent(project, { ...request, transitions }));
	}
});

test('Unicode controller, page and text Gear values with escaped whitespace survive reopen and replay', async (t) => {
	const project = fixture();
	const input = {
		component,
		states: { '状态🏆': { '就绪💡': { 'claimButton.title': '\t领奖🎁\n', 'title.text': '合法🌏' } } },
		transitions: { '淡入✨': intro },
	};
	const saved = await reopen(t, apply(t, project, compileIntent(project, input)));
	t.deepEqual(compileIntent(saved, input), { operations: [], affected: [], warnings: [], blockers: [] });
});

test('native title comes from a unique definition even without an instance overlay, across packages', async (t) => {
	const project = fixture();
	const instance = panel(project).displayList[3];
	if (instance.kind !== 'component') throw new Error('Missing button');
	delete instance.instanceProperties;
	const saved = await reopen(t, project);
	const result = apply(t, saved, compileIntent(saved, request));
	t.deepEqual(compileIntent(result, request).operations, []);
	const main = project.packages[0];
	const shared = project.packages[1];
	const button = main.resources[0];
	button.exported = true;
	shared.resources.push(structuredClone(button));
	if (button.kind !== 'component') throw new Error('Missing definition');
	button.component.displayList = [];
	instance.resource.packageId = shared.id;
	const cross = apply(t, project, compileIntent(project, request));
	t.deepEqual(compileIntent(cross, request).operations, []);
	delete instance.resource.packageId;
	blocked(t, compileIntent(project, request));
});

for (const issue of ['missing', 'wrong kind', 'duplicate', 'wrong extension'])
	test(`native title refuses ${issue} on saved and newly attached instances`, (t) => {
		const project = fixture();
		const button = project.packages[0].resources[0];
		if (button.kind !== 'component') throw new Error('Missing definition');
		const members = button.component.displayList;
		if (issue === 'missing') members.length = 0;
		if (issue === 'wrong kind') members[0] = { ...panel(project).displayList[0], name: 'title' };
		if (issue === 'duplicate') members.push({ ...members[0], id: 'extra' });
		if (issue === 'wrong extension') button.component.properties.extensionType = 'Slider';
		const original = structuredClone(project);
		for (const plan of [
			compileIntent(project, request),
			compileIntent(project, {
				component,
				children: [{ name: 'extra', kind: 'component', resource: 'Main/ClaimButton' }],
				states: { state: { page: { '@extra.title': 'Claim' } } },
			}),
		]) {
			blocked(t, plan);
			t.is(plan.blockers[0].code, issue === 'duplicate' ? 'ambiguous' : 'invalid_property');
		}
		t.deepEqual(project, original);
	});

for (const [type, field, value, property] of [
	[TransitionActionType.Rotation, 'touchable', false, 'rotation'],
	[TransitionActionType.Text, 'title', 'Ready', 'text'],
] as const)
	test(`changed Gear cannot own ${property} alongside a saved track`, (t) => {
		const project = fixture();
		const withTrack = apply(t, project, compileIntent(project, { component, transitions: { intro } }));
		const track = panel(withTrack).transitions[0].items[0];
		Object.assign(track, {
			targetNodeId: 'claim-button',
			actionType: type,
			tween: false,
			startValue: [type === TransitionActionType.Text ? 'Caption' : '90'],
			endValue: [],
			duration: 0,
		});
		const states = { state: { page: { ['claimButton.' + field]: value } } };
		const plan = compileIntent(withTrack, { component, states });
		blocked(t, plan);
		t.like(plan.blockers[0], { code: 'gear_conflict', target: '#claim-button.' + property });
		track.targetNodeId = 'claimed-mark';
		const independent = apply(t, withTrack, compileIntent(withTrack, { component, states }));
		panel(independent).transitions[0].items[0].targetNodeId = 'claim-button';
		t.deepEqual(compileIntent(independent, { component, states }).blockers, []);
		const change = compileIntent(independent, {
			component,
			states: { state: { page: { 'claimedMark.text': 'Updated' } } },
		});
		t.deepEqual(change.blockers, []);
		t.true(change.operations.length > 0);
	});

for (const kind of ['controller', 'page', 'page ID', 'transition', 'track'])
	test(`duplicate ${kind} candidates distinguish scoped entries by index`, (t) => {
		const project = seeded(t);
		const model = panel(project);
		const controller = model.controllers[0];
		const timeline = model.transitions[0];
		if (kind === 'controller') model.controllers.push(controller);
		if (kind === 'page') controller.pages.push({ ...controller.pages[0], id: 'z' });
		if (kind === 'page ID') controller.pages.push({ ...controller.pages[0], name: 'Other' });
		if (kind === 'transition') model.transitions.push(timeline);
		if (kind === 'track') timeline.items.push(timeline.items[0]);
		const plan = compileIntent(project, request);
		blocked(t, plan);
		const issue = plan.blockers.find((b) => b.code === 'ambiguous')!;
		t.is(issue.candidates.length, 2);
		t.is(new Set(issue.candidates).size, 2);
		for (const candidate of issue.candidates) {
			t.true(candidate.startsWith('main/reward01/'));
			t.true(candidate.includes(kind === 'track' || kind === 'transition' ? 'intro' : 'rewardState'));
			t.regex(candidate, /\[\d+\]/);
		}
	});
