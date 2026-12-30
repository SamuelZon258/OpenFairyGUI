import assert from 'node:assert/strict';
import {
	applyUamTransaction,
	liftDocumentToUamProject,
	materializeUamProject,
	normalizeUamProject,
	type UamComponentSelector,
	type UamProject,
	type UamTransactionOperation,
} from '@openfairygui/core/uam';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import test from 'ava';
import {
	canSaveComponent,
	commitComponentSave,
	type ComponentSaveLedger,
	createComponentSaveLedger,
	isComponentPending,
	recordComponentSaveApply,
} from '../src/services/component-save-ledger.js';

const a = { packageId: 'pkg001', componentResourceId: 'cmp001' };
const b = { ...a, componentResourceId: 'cmp002' };

function fixture() {
	const project = createMinimalUamProject('Ledger');
	const resources = project.packages[0].resources;
	const [image, view] = resources;
	assert(image.kind === 'image' && view.kind === 'component');
	image.sourceBytes = new Uint8Array([0, 42, 255]);
	resources.push({ ...structuredClone(view), id: b.componentResourceId, name: 'Details' });
	return liftDocumentToUamProject(materializeUamProject(project));
}

function nodes(project: UamProject, index = 1) {
	const view = project.packages[0].resources[index];
	assert(view.kind === 'component');
	return view.component.displayList;
}

function edit(component: UamComponentSelector, text: string, displayNodeId = 'n1') {
	return { kind: 'setDisplayNodeProps' as const, selector: { ...component, displayNodeId }, props: { text } };
}

function state(project: UamProject, revision = 0, lastSavedRevision = 0) {
	return { project, revision, lastSavedRevision, dirty: revision !== lastSavedRevision };
}

function apply(
	ledger: ComponentSaveLedger,
	before: UamProject,
	revision: number,
	...operations: UamTransactionOperation[]
) {
	const after = applyUamTransaction(before, operations);
	recordComponentSaveApply(ledger, before, after, operations, revision);
	return after;
}

test('component-save-ledger accepts Core normalization of lifted local references without mutating inputs', (t) => {
	const ledger = createComponentSaveLedger(0);
	const before = fixture();
	const operations = [edit(a, 'Overview')];
	const after = applyUamTransaction(before, operations);
	t.like(nodes(before)[0], { resource: { packageId: '' } });
	t.like(nodes(after)[0], { resource: { packageId: undefined } });
	const snapshot = structuredClone({ before, after, operations });
	recordComponentSaveApply(ledger, before, after, operations, 1);
	t.deepEqual({ before, after, operations }, snapshot);
	t.true(canSaveComponent(ledger, state(after, 1), a));
	t.true(isComponentPending(ledger, a));
	t.false(isComponentPending(ledger, b));
});

test('reverse saves, failed write retry and repeats preserve same-revision dirty accounting', (t) => {
	const ledger = createComponentSaveLedger(0);
	const first = apply(ledger, fixture(), 1, edit(a, 'Overview'));
	const second = apply(ledger, first, 2, edit(b, 'Breakdown'));
	const dirty = state(second, 2);
	// A failed attempt never calls commitComponentSave. Eligibility checks must not consume pending work.
	for (let attempt = 0; attempt < 2; attempt++) {
		t.true(canSaveComponent(ledger, dirty, b));
		t.true(isComponentPending(ledger, b));
	}
	t.true(commitComponentSave(ledger, b));
	t.true(canSaveComponent(ledger, dirty, b));
	t.false(isComponentPending(ledger, b));
	t.true(isComponentPending(ledger, a));
	t.false(canSaveComponent(ledger, state(second, 2, 2), a));
	t.true(canSaveComponent(ledger, dirty, a));
	t.false(commitComponentSave(ledger, a));
	t.false(canSaveComponent(ledger, dirty, b));
	t.true(canSaveComponent(ledger, state(second, 2, 2), b));
	const third = apply(ledger, second, 3, edit(b, 'Again'));
	t.true(canSaveComponent(ledger, state(third, 3, 2), b));
	t.true(isComponentPending(ledger, b));
	t.false(isComponentPending(ledger, a));
});

test('one batch tracks distinct qualified components, repeated targets, multiple nodes and reverted text', (t) => {
	const ledger = createComponentSaveLedger(0);
	const project = fixture();
	nodes(project).push({ ...structuredClone(nodes(project)[1]), id: 'n2', name: 'subtitle' });
	const other = { ...a, packageId: 'pkg002' };
	project.packages.push({ ...structuredClone(project.packages[0]), id: other.packageId, name: 'Other' });
	const after = apply(ledger, project, 1, edit(a, 'One'), edit(a, 'Title'), edit(a, '', 'n2'), edit(other, 'Two'));
	t.true(canSaveComponent(ledger, state(after, 1), other));
	t.true(isComponentPending(ledger, a));
	t.true(isComponentPending(ledger, other));
	t.false(isComponentPending(ledger, b));
	t.true(commitComponentSave(ledger, a));
	t.false(commitComponentSave(ledger, other));
});

test('no-op and change-back transactions remain touched, even after a partial save', (t) => {
	const ledger = createComponentSaveLedger(0);
	const project = fixture();
	// Core currently rejects unchanged fields. Simulate a successful no-op to pin the ledger's contract.
	const first = applyUamTransaction(project, [edit(b, 'Changed')]);
	recordComponentSaveApply(ledger, project, first, [edit(a, 'Title'), edit(b, 'Changed')], 1);
	t.true(isComponentPending(ledger, a));
	t.true(commitComponentSave(ledger, a));
	const second = apply(ledger, first, 2, edit(b, 'Title'), edit(a, 'Changed again'));
	t.true(canSaveComponent(ledger, state(second, 2), a));
	t.true(isComponentPending(ledger, a));
	t.true(isComponentPending(ledger, b));
});

test('missing ledger, stale or inconsistent state, revision gaps and duplicate applies fail closed', (t) => {
	const project = fixture();
	const ledger = createComponentSaveLedger(4);
	const clean = state(project, 4, 4);
	t.true(canSaveComponent(ledger, clean, a));
	t.false(canSaveComponent(undefined, clean, a));
	t.false(canSaveComponent(ledger, { ...clean, dirty: true }, a));
	t.false(canSaveComponent(ledger, state(project, 5, 5), a));
	t.false(canSaveComponent(ledger, clean, { ...a, componentResourceId: 'missing' }));
	t.false(canSaveComponent(ledger, clean, { ...a, componentResourceId: 'img001' }));
	const applied = apply(ledger, project, 5, edit(a, 'Ok'));
	t.false(canSaveComponent(ledger, state(applied, 5, 3), a));
	t.true(canSaveComponent(ledger, state(applied, 5, 4), a));
	for (const revision of [4, 6]) {
		const invalid = createComponentSaveLedger(4);
		const result = apply(invalid, project, revision, edit(a, 'Skipped or duplicate'));
		const next = apply(invalid, result, revision + 1, edit(a, 'Next'));
		t.false(canSaveComponent(invalid, state(next, revision + 1, 4), a));
	}
});

test('empty, mixed, unknown and non-text props block the whole ledger until a new trusted baseline', (t) => {
	const project = fixture();
	const op = edit(a, 'New');
	const after = applyUamTransaction(project, [op]);
	for (const operations of [
		[],
		[op, { kind: 'setComponentProps', selector: b, props: { size: { width: 320, height: 180 } } }],
		[op, { kind: 'futureOperation' }],
		[{ ...op, props: {} }],
		[{ ...op, props: { text: 1 } }],
		[{ ...op, props: { ...op.props, visible: true } }],
		[{ ...op, props: { ...op.props, future: undefined } }],
		[{ ...op, props: Object.defineProperty({ ...op.props }, 'extra', { value: true }) }],
		[{ ...op, props: null }],
	]) {
		const ledger = createComponentSaveLedger(0);
		recordComponentSaveApply(ledger, project, after, operations as UamTransactionOperation[], 1);
		t.false(isComponentPending(ledger, a));
		const next = apply(ledger, after, 2, edit(b, 'Later'));
		t.false(canSaveComponent(ledger, state(next, 2), b));
		t.false(canSaveComponent(ledger, state(next, 2), a));
	}
	t.true(canSaveComponent(createComponentSaveLedger(2), state(after, 2, 2), a));
});

test('undoing an unsupported mixed apply cannot re-enable selective saves for already pending components', (t) => {
	const ledger = createComponentSaveLedger(0);
	const first = apply(ledger, fixture(), 1, edit(a, 'Pending'));
	const target = edit(b, 'Mixed');
	const mixed = apply(ledger, first, 2, target, { ...target, props: { visible: false } });
	t.false(canSaveComponent(ledger, state(mixed, 2), a));
	t.true(isComponentPending(ledger, a));
	t.false(isComponentPending(ledger, b));
	const reverted = apply(ledger, mixed, 3, { ...target, props: { visible: true } }, edit(b, 'Title'));
	t.deepEqual(reverted, first);
	const last = apply(ledger, reverted, 4, edit(a, 'Later'));
	t.false(canSaveComponent(ledger, state(last, 4), a));
});

test('dependency additions, removals and even transient ui:// references block selective saves', (t) => {
	const reference = 'Icon: [img]ui://pkg001img001[/img]';
	for (const [original, ...changes] of [
		['Title', reference],
		[reference, 'Title'],
		['Title', reference, 'Title'],
	]) {
		const project = fixture();
		const title = nodes(project)[1];
		assert(title.kind === 'text');
		title.text = original;
		const ledger = createComponentSaveLedger(0);
		const after = apply(ledger, project, 1, ...changes.map((text) => edit(a, text)));
		t.false(canSaveComponent(ledger, state(after, 1), a));
	}
});

test('branched projects and ambiguous qualified selectors are ineligible even for clean saves', (t) => {
	const cases: Array<(project: UamProject) => void> = [
		(p) => p.branches.push('Dev'),
		(p) => p.packages[0].branchNames.push('Dev'),
		(p) => Object.assign(p.packages[0].folders[0], { branch: 'Dev' }),
		(p) => Object.assign(p.packages[0].resources[2], { branch: 'Dev' }),
		(p) => p.packages[0].resources[1].branchItemIds.push('variant'),
		(p) => p.packages.push(structuredClone(p.packages[0])),
		(p) => Object.assign(p.packages[0].resources[0], { id: a.componentResourceId }),
	];
	for (const change of cases) {
		const project = fixture();
		change(project);
		const ledger = createComponentSaveLedger(0);
		t.false(canSaveComponent(ledger, state(project), a));
		const after = normalizeUamProject(project);
		recordComponentSaveApply(ledger, project, after, [edit(a, 'Title')], 1);
		t.false(isComponentPending(ledger, a));
	}
});

test('only unique existing plain text nodes qualify', (t) => {
	for (const kind of ['richText', 'textInput', 'image', 'duplicate', 'missing']) {
		const project = fixture();
		const list = nodes(project);
		if (kind === 'duplicate') list[0].id = 'n1';
		else if (kind === 'missing') list.pop();
		else if (kind === 'image') list[1] = { ...structuredClone(list[0]), id: 'n1' };
		else Object.assign(list[1], { kind });
		const ledger = createComponentSaveLedger(0);
		const after = normalizeUamProject(project);
		recordComponentSaveApply(ledger, project, after, [edit(a, 'Title')], 1);
		t.false(canSaveComponent(ledger, state(after, 1), a));
	}
});

test('unexpected implicit changes outside the asserted text values block the entire apply', (t) => {
	const project = fixture();
	const op = edit(a, 'Expected');
	const cases: Array<(project: UamProject) => void> = [
		(p) => Object.assign(nodes(p)[1], { text: 'Unexpected' }),
		(p) => Object.assign(nodes(p, 2)[1], { text: 'Unexpected' }),
		(p) => Object.assign(nodes(p)[1], { fontSize: 29 }),
		(p) => Object.assign(nodes(p)[1], { id: 'moved' }),
		(p) => nodes(p).push(structuredClone(nodes(p)[1])),
		(p) => Object.assign(p.packages[0], { name: 'Renamed' }),
		(p) => Object.assign(p.packages[0].resources[1], { path: '/moved/' }),
		(p) => Object.assign(p.packages[0].resources[1], { name: 'Other' }),
		(p) => Object.assign(p.settings, { publish: { path: 'elsewhere' } }),
		(p) => Object.assign(p.packages[0].resources[0], { sourceBytes: new Uint8Array([0, 41, 255]) }),
		(p) => Object.assign(p.packages[0].resources[0], { sourceBytes: { 0: 0, 1: 42, 2: 255 } }),
		(p) => Object.assign(p, { unexpected: undefined }),
	];
	for (const change of cases) {
		const ledger = createComponentSaveLedger(0);
		const after = applyUamTransaction(project, [op]);
		change(after);
		recordComponentSaveApply(ledger, project, after, [op], 1);
		t.false(canSaveComponent(ledger, state(after, 1), a), change.toString());
		t.false(isComponentPending(ledger, a));
	}
});
