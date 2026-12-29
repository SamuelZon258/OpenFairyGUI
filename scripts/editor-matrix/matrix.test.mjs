import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { readJson, ROOT } from '../repo-utils.mjs';
import { buildMatrix } from './matrix.mjs';
import { buildReport } from './report.mjs';

const unity = { target: 'Unity', publisher: 'native' };
const official = { target: 'Unity', publisher: 'official' };
const laya = { target: 'Layabox', publisher: 'native' };
const sourceVersion = '6.1.4;FairyGUI-Editor@fixture';
const action = {
	id: 'resource.rename',
	contexts: [unity, official],
	sourceVersion,
	operations: ['renameResource'],
};
const index = { actions: [action] };
const proof = {
	id: action.id,
	context: unity,
	axis: 'edit',
	status: 'verified',
	sourceVersion,
	testRef:
		'packages/core/test/uam-transaction-apply.test.ts#binary resource transactions require hydrated source bytes and survive write/reload',
	reason: 'Checks the renamed image name and file name after a UAM transaction.',
};

function editCell(inventory, evidence, context = unity) {
	return buildMatrix(inventory, evidence, context).cells.find((cell) => cell.axis === 'edit');
}

test('declaration is not evidence', () => {
	const tile = { ...action, id: 'image.scale9.tile', operations: ['setImageResourceProps'] };
	const report = buildMatrix({ actions: [tile] }, [], unity);
	const preview = report.cells.find((cell) => cell.axis === 'preview');
	assert.equal(preview.status, 'unverified');
	assert.ok(preview.reason.trim());
	assert.deepEqual(
		report.cells.map((cell) => cell.axis),
		['read', 'edit', 'roundTrip', 'publish', 'preview', 'agent', 'test'],
	);
	assert.deepEqual(report.gaps, report.cells);
});

test('independent denominators', () => {
	const ids = [action.id, 'resource.remove', 'resource.copy', 'resource.search', 'project.open'];
	const index = { actions: ids.map((id) => ({ ...action, id })) };
	const evidence = ['verified', 'partial', 'unsupported', 'unverified', 'na'].map((status, i) => ({
		...proof,
		id: ids[i],
		status,
		reason: status === 'na' ? 'Opening a project is a read-only action.' : proof.reason,
	}));
	const report = buildMatrix(index, evidence, unity);
	assert.deepEqual(report.totals.edit, { verified: 1, applicable: 4 });
	assert.deepEqual(report.totals.read, { verified: 0, applicable: 5 });
	assert.deepEqual(
		report.gaps
			.filter((cell) => cell.axis === 'edit')
			.map((cell) => cell.status)
			.sort(),
		['partial', 'unsupported', 'unverified'],
	);
	const unjustifiedNA = [{ ...evidence[4], reason: '  ' }];
	assert.throws(() => buildMatrix(index, unjustifiedNA, unity), /reason/);
});

test('no applicable actions or justified na are 0/0, not verified', () => {
	const empty = buildMatrix(index, [], laya);
	assert.deepEqual(empty.cells, []);
	assert.deepEqual(empty.totals.publish, { verified: 0, applicable: 0 });
	const na = { ...proof, status: 'na', reason: 'Outside this workflow', testRef: '' };
	assert.deepEqual(buildMatrix(index, [na], unity).totals.edit, { verified: 0, applicable: 0 });
});

test('evidence is scoped to both target and publisher', () => {
	const crossTarget = { actions: [{ ...action, contexts: [official, laya, unity] }] };
	assert.equal(editCell(crossTarget, [proof], unity).status, 'verified');
	assert.equal(editCell(crossTarget, [proof], official).status, 'unverified');
	assert.equal(editCell(crossTarget, [proof], laya).status, 'unverified');
	const partial = { ...proof, context: official, status: 'partial' };
	assert.equal(editCell(crossTarget, [partial, proof], official).status, 'partial');
});

test('missing or stale versions cannot verify or exclude an action', () => {
	for (const version of [undefined, '', '6.1.3;FairyGUI-Editor@fixture', '6.1.4;FairyGUI-Editor@old']) {
		for (const status of ['verified', 'na']) {
			const record = { ...proof, status, sourceVersion: version };
			const cell = editCell(index, [record]);
			assert.equal(cell.status, 'unverified');
			assert.match(cell.reason, /version/i);
			assert.deepEqual(buildMatrix(index, [record], unity).totals.edit, { verified: 0, applicable: 1 });
		}
	}
});

test('changing only the Unity sample pin invalidates gear tween read and project open read/test', () => {
	const cells = ['gear.tween.set/read', 'project.open/read', 'project.open/test'];
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json')).filter(
		({ id, axis, context }) =>
			context.target === unity.target && context.publisher === unity.publisher && cells.includes(`${id}/${axis}`),
	);
	assert.equal(evidence.length, cells.length);
	const actions = ['gear.tween.set', 'project.open'].map((id) => ({
		id,
		contexts: [unity],
		sourceVersion: evidence.find((record) => record.id === id).sourceVersion,
	}));
	const pins = Object.assign({}, ...evidence.map((record) => record.fixturePins));
	const current = buildMatrix({ actions, pins }, evidence, unity);
	assert.deepEqual(current.totals.read, { verified: 2, applicable: 2 });
	assert.deepEqual(current.totals.test, { verified: 1, applicable: 2 });
	const { 'FairyGUI-unity': unityPin, ...withoutUnity } = pins;
	assert.ok(unityPin);
	for (const changed of [{ ...pins, 'FairyGUI-unity': 'changed' }, withoutUnity]) {
		const report = buildMatrix({ actions, pins: changed }, evidence, unity);
		for (const { id, axis } of evidence) {
			const cell = report.cells.find((item) => item.id === id && item.axis === axis);
			assert.equal(cell.status, 'unverified', `${id}/${axis}`);
			assert.match(cell.reason, /missing or stale.*FairyGUI-unity/i);
			assert.ok(report.gaps.includes(cell));
		}
		assert.deepEqual(report.totals.read, { verified: 0, applicable: 2 });
		assert.deepEqual(report.totals.test, { verified: 0, applicable: 2 });
	}
});

test('every declared fixture pin must match, unrelated pins do not affect a claim', () => {
	const record = { ...proof, fixturePins: { first: 'a', second: 'b' } };
	const pins = { first: 'a', second: 'b', unrelated: 'changed' };
	assert.equal(editCell({ ...index, pins }, [record]).status, 'verified');
	assert.equal(editCell(index, [record]).status, 'unverified');
	assert.equal(editCell({ ...index, pins: { ...pins, second: 'c' } }, [record]).status, 'unverified');
	for (const fixturePins of [null, [], 'invalid', {}, { first: 1 }]) {
		assert.throws(() => buildMatrix(index, [{ ...proof, fixturePins }], unity), /fixturePins/);
	}
});

test('matching evidence cannot verify a spec-only candidate', () => {
	const candidate = {
		...action,
		id: 'resource.update.batch',
		operations: [],
		sourceVersion: '6.1.4;candidate@spec.md',
	};
	const record = { ...proof, id: candidate.id, sourceVersion: candidate.sourceVersion };
	const cell = editCell({ actions: [candidate] }, [record]);
	assert.equal(cell.status, 'unverified');
	assert.match(cell.reason, /candidate/i);
});

test('verification requires an existing repository test and its exact title', () => {
	for (const testRef of [
		undefined,
		' ',
		'renameResource',
		'packages/core/test/no-such.test.ts#missing',
		proof.testRef.split('#')[0],
		proof.testRef.slice(0, -1),
		`../${proof.testRef}`,
		`scripts/../${proof.testRef}`,
	]) {
		const cell = editCell(index, [{ ...proof, testRef }]);
		assert.equal(cell.status, 'unverified', testRef);
		assert.match(cell.reason, /test/i);
	}
});

test('duplicate keys and invalid evidence fail even outside the selected context', () => {
	const other = { ...proof, context: official };
	assert.throws(() => buildMatrix(index, [other, { ...other, status: 'partial' }], unity), /duplicate/i);
	assert.throws(() => buildMatrix(index, [{ ...other, id: 'unknown' }], unity), /unknown/i);
	assert.throws(() => buildMatrix(index, [{ ...proof, context: laya }], unity), /context/i);
	assert.throws(() => buildMatrix(index, [{ ...proof, axis: 'render' }], unity), /axis/i);
	assert.throws(() => buildMatrix(index, [{ ...proof, status: 'ok' }], unity), /status/i);
	assert.throws(() => buildMatrix(index, {}, unity), /evidence/i);
	for (const field of ['sourceVersion', 'testRef', 'reason']) {
		assert.throws(() => buildMatrix(index, [{ ...proof, [field]: {} }], unity), /invalid/i);
	}
});

test('report sorts contexts and pins and does not multiply actions by the number of evidence records', () => {
	const input = {
		actions: [{ ...action, contexts: [official, unity, laya] }],
		pins: { z: '2', a: '1' },
		unmapped: ['new.xml'],
	};
	const evidence = [proof, { ...proof, axis: 'test' }];
	const report = buildReport(input, evidence);
	assert.deepEqual(Object.keys(report), ['pins', 'unmapped', 'matrices']);
	assert.deepEqual(Object.keys(report.pins), ['a', 'z']);
	assert.deepEqual(report.unmapped, ['new.xml']);
	assert.deepEqual(
		report.matrices.map((matrix) => matrix.context),
		[laya, unity, official],
	);
	for (const matrix of report.matrices) assert.equal(matrix.cells.length, 7);
	assert.equal(JSON.stringify(report), JSON.stringify(buildReport(input, evidence.reverse())));
});

test('checked-in evidence points to named tests for applicable actions without loading external fixtures', () => {
	const directory = path.join(ROOT, 'agent/editor-matrix');
	const evidence = readJson(path.join(directory, 'evidence.json'));
	const actions = readJson(path.join(directory, 'actions.json'));
	// T1 checks real pins at report time. Isolate title, context and duplicate checks from submodules.
	for (const action of actions) {
		const record = evidence.find(({ id }) => id === action.id);
		if (!record) continue;
		assert.ok(record.sourceVersion.startsWith(`${action.sourceVersion};`));
		action.sourceVersion = record.sourceVersion;
	}
	const claims = evidence.filter(({ status }) => status === 'verified' || status === 'partial');
	const refs = new Set(claims.map(({ testRef }) => testRef));
	const pins = Object.assign({}, ...claims.map((record) => record.fixturePins));
	const { matrices } = buildReport(
		{ actions, pins, unmapped: [] },
		claims.map((record) => ({ ...record, status: 'verified' })),
	);
	const verified = matrices.flatMap(({ cells }) => cells.filter(({ status }) => status === 'verified'));
	assert.equal(verified.length, claims.length);
	for (const claim of claims) assert.ok(claim.reason.trim());
	for (const area of ['core', 'cli', 'mcp', 'functions']) {
		assert.ok(
			[...refs].some((ref) => ref.startsWith(`packages/${area}/test/`)),
			area,
		);
	}
});
