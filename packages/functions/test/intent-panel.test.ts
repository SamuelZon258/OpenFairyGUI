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
const intro: Transitions[string] = {
	target: 'self',
	duration: '0.4s',
	ease: 'QuadOut',
	alpha: [0, 1],
	offsetY: [24, 0],
};
const request: AuthorRequest = {
	component,
	states: {
		rewardState: {
			Locked: {
				'claimButton.title': '未达成',
				'claimButton.touchable': false,
				'claimButton.grayed': true,
				'claimedMark.visible': false,
			},
			Claimable: {
				'claimButton.title': '领取奖励',
				'claimButton.touchable': true,
				'claimButton.grayed': false,
				'claimedMark.visible': false,
			},
			Claimed: {
				'claimButton.title': '已领取',
				'claimButton.touchable': false,
				'claimButton.grayed': true,
				'claimedMark.visible': true,
			},
		},
	},
	transitions: { intro },
};

function fixture() {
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
	const [text, look] = button.gears;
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
	const look = button.gears[1];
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
	const [text, updated] = expected;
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
	for (const extra of [
		{ children: [{ name: 'label', kind: 'text' }] },
		{ patch: [{ kind: 'set', target: 'claimButton', props: { visible: false } }] },
		{ states: { a: { page: { 'gone.visible': true } } } },
		{ transitions: { intro: { ...intro, ease: 'bad' } } },
	])
		blocked(t, compileIntent(project, { ...request, ...extra } as AuthorRequest));
});

test('a single title update keeps the original slot before look; display updates retain all other pages', (t) => {
	const project = seeded(t);
	const body = panel(project);
	const [title, look] = body.displayList[3]!.gears;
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

test('reward and fractional endpoints replay after isolated project write and reopen', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-intent-panel-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const io = new NodeIO();
	const file = path.join(dir, 'reward.fairy');
	const project = fixture();
	const input: AuthorRequest = {
		...request,
		transitions: { intro, fade: { ...intro, alpha: [0.29, 0.57], offsetY: [-1.25, 0] } },
	};
	const result = apply(t, project, compileIntent(project, input));
	await writeProjectFromUam(io, result, file);
	const reopened = await readProjectAsUam(io, file);
	const replay = compileIntent(reopened, input);
	t.deepEqual(replay.blockers, []);
	t.deepEqual(replay.operations, []);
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
