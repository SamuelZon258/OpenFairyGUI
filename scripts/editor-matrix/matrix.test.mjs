import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { readJson, ROOT } from '../repo-utils.mjs';
import { buildMatrix } from './matrix.mjs';
import { buildReport, checkCatalogScope, releaseGaps, reviewDigest } from './report.mjs';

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
	assert.deepEqual(Object.keys(report), ['pins', 'unmapped', 'matrices', 'worklist']);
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
	const { matrices } = buildReport({ actions, pins, unmapped: [] }, evidence);
	const cells = matrices.flatMap((matrix) => matrix.cells);
	for (const claim of evidence) {
		assert.ok(claim.reason.trim());
		assert.match(claim.reviewDigest, /^[0-9a-f]{64}$/);
		assert.equal(claim.reviewDigest, reviewDigest(claim), claim.testRef);
		const cell = cells.find(
			({ id, axis, context }) =>
				id === claim.id &&
				axis === claim.axis &&
				context.target === claim.context.target &&
				context.publisher === claim.context.publisher,
		);
		assert.equal(cell.status, claim.status, `${claim.id}/${claim.axis}: ${cell.reason}`);
	}
	for (const area of ['core', 'cli', 'mcp', 'functions']) {
		assert.ok(
			[...refs].some((ref) => ref.startsWith(`packages/${area}/test/`)),
			area,
		);
	}
});

const cocos = { target: 'CocosCreator', publisher: 'native' };
const contexts = [unity, official, laya, cocos];
function catalog() {
	return {
		actions: [
			{ ...action, contexts: structuredClone(contexts) },
			{ ...action, id: 'resource.copy', contexts: [{ ...unity }] },
		],
		pins: { example: 'v1' },
		unmapped: [],
	};
}
function reviewed(record) {
	return { ...record, reviewDigest: reviewDigest(record) };
}

test('no borrowed evidence: exact target, publisher, action and axis; partial remains a gap', () => {
	const input = catalog();
	const evidence = [
		reviewed(proof),
		reviewed({ ...proof, context: official, status: 'partial' }),
		reviewed({ ...proof, axis: 'read', status: 'unsupported' }),
		reviewed({
			...proof,
			axis: 'roundTrip',
			status: 'na',
			testRef: '',
			reason: 'Justified exclusion for this test',
		}),
	];
	const matrices = contexts.map((context) => ({ context, ...buildMatrix(input, evidence, context) }));
	const before = structuredClone(matrices);
	const gaps = releaseGaps(matrices, contexts);
	assert.deepEqual(matrices, before);
	assert.equal(gaps.length, 5 * 7 - 2);
	assert.ok(gaps.some((c) => c.context.publisher === 'official' && c.status === 'unverified'));
	assert.ok(gaps.some((c) => c.context.publisher === 'official' && c.status === 'partial'));
	assert.ok(gaps.some((c) => c.status === 'unsupported'));
	for (const context of [laya, cocos])
		assert.equal(gaps.filter((c) => c.context.target === context.target && c.status === 'unverified').length, 7);
	assert.ok(gaps.some((c) => c.id === 'resource.copy' && c.axis === 'edit'));
	assert.ok(gaps.some((c) => c.id === action.id && c.axis === 'preview' && c.context.publisher === 'native'));
	assert.deepEqual(releaseGaps([...matrices].reverse(), [...contexts].reverse()), gaps);
	gaps[0].status = 'verified';
	assert.deepEqual(matrices, before);
});

test('a changing required-context count cannot skip matrix validation', () => {
	let reads = 0;
	const required = new Proxy([unity], {
		get(target, key, receiver) {
			if (key === 'length') return ++reads === 1 ? 1 : 0;
			return Reflect.get(target, key, receiver);
		},
	});
	assert.throws(() => releaseGaps([], required));
	assert.equal(reads, 1);
});

test('an empty matrix iterator cannot hide a required context', () => {
	const input = { actions: [{ ...action, contexts: [unity] }] };
	const matrices = [buildMatrix(input, [], unity)];
	matrices[Symbol.iterator] = () => [][Symbol.iterator]();
	assert.equal(releaseGaps(matrices, [unity]).length, 7);
});

for (const slot of ['matrix', 'cells']) {
	test(`alternating first ${slot} cannot hide an added official context behind complete native evidence`, () => {
		const input = { actions: [{ ...action, contexts: [unity] }] };
		const evidence = buildMatrix(input, [], unity).cells.map(({ axis }) => reviewed({ ...proof, axis }));
		const old = buildMatrix(input, evidence, unity);
		assert.deepEqual(releaseGaps([old], [unity]), []);
		input.actions[0].contexts.push(official);
		const current = buildMatrix(input, evidence, unity);
		assert.deepEqual(current.gaps, []);
		assert.throws(() => releaseGaps([old], [unity]));
		assert.throws(() => releaseGaps([current], [unity]));
		const matrices = [{ ...current }];
		let reads = 0;
		if (slot === 'matrix') Object.defineProperty(matrices, 0, { get: () => (++reads === 1 ? old : current) });
		else Object.defineProperty(matrices[0], 'cells', { get: () => (++reads === 1 ? old.cells : current.cells) });
		assert.throws(() => releaseGaps(matrices, [unity]));
		assert.ok(reads <= 1);
	});
}

test('an incomplete cell iterator cannot hide gaps in an otherwise intact matrix', () => {
	const matrices = [buildMatrix(index, [], unity), buildMatrix(index, [], official)];
	const { cells } = matrices[1];
	Object.defineProperty(cells, Symbol.iterator, { value: () => [cells[0]][Symbol.iterator]() });
	const gaps = releaseGaps(matrices, [unity, official]);
	assert.equal(gaps.filter((cell) => cell.context.publisher === 'official').length, 7);
});

test('caller maps cannot substitute required contexts or shrink the inventory scope', () => {
	const input = structuredClone(index);
	const matrices = [buildMatrix(input, [], unity), buildMatrix(input, [], official)];
	const duplicates = [unity, unity];
	duplicates.map = (fn) => [unity, official].map(fn);
	assert.throws(() => releaseGaps(matrices, duplicates));
	Object.defineProperty(input.actions[0].contexts, 'map', { value: (fn) => [unity].map(fn) });
	assert.throws(() => releaseGaps([matrices[0]], [unity]));
});

test('release gate requires dense indexed matrices and contexts, not inherited entries', () => {
	const matrices = [buildMatrix(index, [], unity), buildMatrix(index, [], official)];
	const required = [unity, official];
	const inherited = (items) => Object.setPrototypeOf(new Array(items.length), items);
	assert.throws(() => releaseGaps(inherited(matrices), required));
	assert.throws(() => releaseGaps(matrices, inherited(required)));
});

test('release gate refuses missing, duplicate, foreign or incomplete matrices even if totals look complete', () => {
	const make = () => buildReport(catalog(), []).matrices;
	const matrices = make();
	for (const [items, required] of [
		[[], []],
		[[], contexts],
		[matrices, []],
		[matrices.slice(1), contexts],
		[matrices.slice(1), contexts.filter((c) => c !== cocos)],
		[matrices, [...contexts, unity]],
		[[...matrices, matrices[0]], contexts],
		[[...matrices.slice(1), matrices[1]], contexts],
		[matrices, [...contexts.slice(1), official]],
		[structuredClone(matrices), contexts],
		[[make()[0], ...matrices.slice(1)], contexts],
	])
		assert.throws(() => releaseGaps(items, required));
	for (const change of [
		(m) => m.cells.splice(0, 7),
		(m) => m.cells.splice(2, 1),
		(m) => m.cells.push(m.cells[0]),
		(m) => (m.cells[0].axis = 'edit'),
		(m) => (m.cells[0].context.publisher = 'official'),
		(m) => (m.cells[0].status = 'na'),
		(m) => (m.cells[0].status = 'verified'),
		(m) => (m.cells[0].sourceVersion = 'stale'),
		(m) => (m.cells[0].testRef = proof.testRef),
		(m) => (m.cells[0].id = 'other'),
		(m) => (m.gaps.length = 0),
		(m) => (m.totals.read.applicable = 0),
	]) {
		const items = make();
		change(items.find((m) => m.context.target === 'Unity' && m.context.publisher === 'native'));
		assert.throws(() => releaseGaps(items, contexts));
	}
	const input = catalog();
	const current = buildReport(input, []).matrices;
	input.pins.example = 'v2';
	assert.throws(() => releaseGaps(current, contexts));
	assert.throws(() => buildReport({ ...catalog(), actions: [] }, []));
	assert.throws(() => buildReport({ ...catalog(), actions: [action, action] }, []));
	assert.throws(() => releaseGaps([buildMatrix(index, [], laya)], [laya]));
	const empty = { ...catalog(), actions: [{ ...action, contexts: [unity] }] };
	const noCells = buildMatrix(empty, [], unity);
	noCells.cells.length = 0;
	assert.throws(() => releaseGaps([noCells], [unity]));
});

test('review digest rejects re-labelled and stale claims without shrinking denominators', () => {
	const input = catalog();
	const current = reviewed({ ...proof, fixturePins: { example: 'v1' } });
	const otherTest = 'packages/core/test/read-project-package.test.ts#reads project metadata';
	for (const patch of [
		{ context: official },
		{ context: laya },
		{ id: 'resource.copy' },
		{ axis: 'preview' },
		{ status: 'na' },
		{ status: 'partial' },
		{ reason: 'different' },
		{ fixturePins: undefined },
		{ testRef: otherTest },
		{ reviewDigest: undefined },
		{ reviewDigest: '0'.repeat(64) },
	]) {
		const changed = { ...current, ...patch };
		const { matrices } = buildReport(input, [changed]);
		const gaps = releaseGaps(matrices, contexts);
		assert.equal(gaps.length, 35);
		const cell = gaps.find(
			(c) =>
				c.context.target === changed.context.target &&
				c.context.publisher === changed.context.publisher &&
				c.axis === changed.axis &&
				c.id === changed.id,
		);
		assert.equal(cell.status, 'unverified');
		assert.match(cell.reason, /review/i);
	}
	for (const patch of [{ sourceVersion: 'old' }, { fixturePins: { example: 'missing' } }]) {
		const { matrices } = buildReport(input, [reviewed({ ...current, ...patch })]);
		assert.equal(releaseGaps(matrices, contexts).length, 35);
	}
	assert.equal(
		releaseGaps(
			contexts.map((c) => buildMatrix(input, [proof], c)),
			contexts,
		).length,
		35,
	);
});

test('worklist v1 pins the current action scope, names existing owner paths and separates pending authorizations', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	checkCatalogScope(actions);
	assert.throws(() => checkCatalogScope(actions.slice(1)));
	assert.throws(() => checkCatalogScope(actions.map((a, i) => (i ? a : { ...a, id: 'replacement' }))));
	assert.throws(() => checkCatalogScope(actions.map((a, i) => (i ? a : { ...a, contexts: a.contexts.slice(1) }))));
	const { matrices, worklist } = buildReport({ actions, pins: {}, unmapped: [] }, []);
	assert.deepEqual(
		matrices.map((m) => [m.context.target, m.context.publisher, m.cells.length]),
		[
			['CocosCreator', 'native', 14],
			['Layabox', 'native', 21],
			['Unity', 'native', 1960],
			['Unity', 'official', 1960],
		],
	);
	assert.equal(worklist.version, 1);
	assert.equal(worklist.release, 'blocked');
	assert.equal(worklist.authorizationRequired.t3b, 'unverified');
	assert.deepEqual(worklist.authorizationRequired.project.packages, ['single', 'multiple', 'all']);
	assert.deepEqual(worklist.authorizationRequired.project.faults, [
		'unknown-package',
		'output-file-collision',
		'missing-plugin-dependency',
		'missing-generator-module',
	]);
	for (const [scope, publisher, count] of [
		[worklist.public, 'native', 1995],
		[worklist.authorizationRequired, 'official', 1960],
	]) {
		assert.equal(scope.publisher, publisher);
		assert.deepEqual(scope.unverifiedUnityScenarios, ['reward-panel', 'reward-popup']);
		assert.equal(scope.gaps.length, count);
		for (const gap of scope.gaps) {
			assert.equal(gap.context.publisher, publisher);
			assert.ok(Object.hasOwn(worklist.owners, gap.owner), gap.id);
		}
	}
	const gaps = [...worklist.public.gaps, ...worklist.authorizationRequired.gaps];
	assert.deepEqual(
		gaps.map(({ owner, ...cell }) => cell),
		releaseGaps(matrices, contexts),
	);
	assert.deepEqual([...new Set(gaps.map((gap) => worklist.owners[gap.owner].plan))].sort(), [
		'P1',
		'P2',
		'P3',
		'P4',
		'P5',
	]);
	for (const { files } of Object.values(worklist.owners)) {
		assert.ok(files.some((file) => file.includes('/src/')) && files.some((file) => file.includes('/test/')));
		for (const file of files) assert.ok(existsSync(path.join(ROOT, file)), file);
	}
});

test('save and single replacement gaps route to persistence and the binary transaction, not settings or import', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const { worklist } = buildReport({ actions, pins: {}, unmapped: [] }, []);
	for (const lane of [worklist.public, worklist.authorizationRequired]) {
		for (const [id, source] of [
			['project.save', 'packages/backend/src/services/persistence-service.ts'],
			['project.saveAll', 'packages/backend/src/services/persistence-service.ts'],
			['resource.update.single', 'packages/core/src/uam/transaction-document-apply.ts'],
		]) {
			for (const axis of ['read', 'edit', 'roundTrip', 'test']) {
				const gap = lane.gaps.find((cell) => cell.id === id && cell.axis === axis);
				const owner = worklist.owners[gap.owner];
				assert.equal(owner.plan, 'P1');
				assert.ok(owner.files.includes(source), `${id}/${axis} routed to ${gap.owner}`);
			}
		}
	}
});

test('history gaps point to project journal recovery without replacing publisher or preview owners', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const { worklist } = buildReport({ actions, pins: {}, unmapped: [] }, []);
	for (const lane of [worklist.public, worklist.authorizationRequired]) {
		for (const gap of lane.gaps.filter(({ id }) => id === 'history.undo' || id === 'history.redo')) {
			if (gap.axis === 'publish') assert.equal(gap.owner, lane.publisher);
			else if (gap.axis === 'preview') assert.equal(gap.owner, 'preview');
			else {
				const owner = worklist.owners[gap.owner];
				assert.equal(owner.plan, 'P3', `${gap.id}/${gap.axis} routed to ${gap.owner}`);
				assert.ok(owner.files.includes('packages/backend/src/services/commit-journal.ts'));
				assert.ok(owner.files.includes('packages/backend/test/unity-history.integration.test.ts'));
			}
		}
	}
});

test('Unity native project journal evidence leaves both document history actions partial', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	const file = 'packages/backend/test/unity-history.integration.test.ts';
	for (const [id, title] of [
		['history.undo', 'recover undoes only the latest Unity source commit, not a selected earlier document'],
		[
			'history.redo',
			'recover reapplies the latest Unity source commit once and rejects stale redo after a new edit',
		],
	]) {
		const claims = evidence.filter((record) => record.id === id);
		assert.deepEqual(claims.map((record) => record.axis).sort(), ['edit', 'roundTrip'], id);
		for (const claim of claims) {
			assert.deepEqual(claim.context, unity);
			assert.equal(claim.status, 'partial');
			assert.equal(claim.testRef, `${file}#${title}`);
			assert.equal(claim.reviewDigest, reviewDigest(claim));
		}
	}
});

test('only same-project selective saves verify the Unity native project.save axes', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	const claims = evidence.filter((record) => record.id === 'project.save');
	const file = 'packages/backend/test/unity-save-component.integration.test.ts';
	const save = `${file}#saveComponent writes only the second dirty Unity component, skips its repeat and saves the last pending component`;
	const failure = `${file}#saveComponent preserves external Unity XML changes and both pending edits on failure`;
	const agent =
		'packages/mcp/test/unity-save-component.integration.test.ts#MCP save_component persists only the authorized Unity component and keeps the other edit pending';
	assert.deepEqual(claims.map((record) => record.axis).sort(), ['agent', 'edit', 'read', 'roundTrip', 'test']);
	for (const claim of claims) {
		assert.deepEqual(claim.context, unity);
		assert.equal(claim.status, 'verified');
		assert.equal(claim.testRef, claim.axis === 'agent' ? agent : claim.axis === 'test' ? failure : save);
		assert.ok(claim.reviewDigest);
		assert.equal(claim.reviewDigest, reviewDigest(claim));
	}
	const sessionOnly =
		'packages/backend/test/unity-persistence.integration.test.ts#saveSession commits only the selected dirty Unity project after a staged write failure';
	assert.ok(
		!evidence.some(
			(record) => ['project.save', 'project.saveAll'].includes(record.id) && record.testRef === sessionOnly,
		),
	);
});

test('only the Unity native multi-document regressions verify saveAll', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	const claims = evidence.filter((record) => record.id === 'project.saveAll');
	const file = 'packages/backend/test/unity-save-all.integration.test.ts';
	const save = `${file}#saveSession persists both dirty components in one Unity project with a single save`;
	const failure = `${file}#saveSession retains both Unity edits if staging the second dirty component fails`;
	assert.deepEqual(claims.map((record) => record.axis).sort(), ['edit', 'read', 'roundTrip', 'test']);
	for (const claim of claims) {
		assert.deepEqual(claim.context, unity);
		assert.equal(claim.status, 'verified');
		assert.equal(claim.testRef, claim.axis === 'test' ? failure : save);
		assert.ok(claim.reviewDigest);
		assert.equal(claim.reviewDigest, reviewDigest(claim));
	}
});

test('Unity native single replacement claims name the reviewed file-backed regression', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	const testRef =
		'packages/backend/test/unity-persistence.integration.test.ts#replaceResourceBytes updates one existing Unity PNG and rejects invalid bytes without a commit';
	for (const axis of ['read', 'edit', 'test']) {
		const claim = evidence.find(
			(record) =>
				record.id === 'resource.update.single' &&
				record.axis === axis &&
				record.context.target === 'Unity' &&
				record.context.publisher === 'native',
		);
		assert.equal(claim?.status, 'verified', `resource.update.single/${axis}`);
		assert.equal(claim.testRef, testRef);
		assert.ok(claim.reviewDigest);
		assert.equal(claim.reviewDigest, reviewDigest(claim));
	}
});

test('Unity native gear evidence stops at saved state and published data, not runtime behavior', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	for (const [id, title, existingAxis] of [
		['gear.text.set', 'Text gear distinguishes an empty page title from the default', 'edit'],
		['gear.display.set', 'Display gear restricts the mark to the Claimed page', 'edit'],
		['gear.look.set', 'Look gear preserves alpha, rotation and touchability when grayed'],
		['gear.color.set', 'Color gear changes one fill without losing its outline', 'roundTrip'],
	]) {
		const claims = evidence.filter((record) => record.id === id);
		assert.deepEqual(claims.map((r) => r.axis).sort(), ['edit', 'publish', 'read', 'roundTrip', 'test'], id);
		for (const claim of claims) {
			assert.deepEqual(claim.context, unity);
			assert.equal(claim.status, 'verified');
			if (claim.axis !== existingAxis)
				assert.equal(claim.testRef, `packages/functions/test/unity-gears.integration.test.ts#${title}`);
			assert.equal(claim.reviewDigest, reviewDigest(claim));
		}
	}
});

const registeredEvidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
function unityClaims(id, verified, partial = []) {
	const claims = registeredEvidence.filter((record) => record.id === id);
	assert.deepEqual(claims.map((r) => r.axis).sort(), [...verified, ...partial].sort(), id);
	for (const claim of claims) {
		assert.deepEqual(claim.context, unity);
		assert.equal(claim.status, partial.includes(claim.axis) ? 'partial' : 'verified', `${id}/${claim.axis}`);
	}
	return Object.fromEntries(claims.map((r) => [r.axis, r]));
}

test('Unity controller creation requires a committed controller and an independently reread name', () => {
	const created = unityClaims('controller.create', ['read', 'edit', 'roundTrip', 'test']);
	const transaction =
		'packages/core/test/uam-transaction-apply.test.ts#behavior operations add and update controllers, transitions, and look gears through the full transaction API';
	assert.equal(created.roundTrip.testRef, transaction);
	assert.equal(created.test.testRef, transaction);
	assert.deepEqual(Object.keys(created.read.fixturePins), ['FairyGUI-unity']);
	unityClaims('controller.page.add', ['edit', 'test']);
	unityClaims('controller.export', ['read', 'edit', 'roundTrip', 'test']);
	unityClaims('controller.remove', ['edit', 'test']);
	for (const id of ['controller.action.delay', 'controller.action.repeat'])
		unityClaims(id, ['read', 'roundTrip', 'test']);
});

test('Unity component insertion uses an actual attachment; mask and margin proofs do not imply edits', () => {
	const inserted = unityClaims('component.instance.insert', ['read', 'edit', 'roundTrip', 'test']);
	for (const axis of ['edit', 'roundTrip', 'test']) {
		assert.equal(
			inserted[axis].testRef,
			'packages/core/test/uam-transaction-lifecycle.test.ts#component lifecycle atomically rewrites inbound display references',
		);
	}
	for (const id of ['component.mask.set', 'component.mask.reverse']) {
		const mask = unityClaims(id, ['read', 'roundTrip', 'test']);
		for (const claim of Object.values(mask)) {
			assert.equal(
				claim.testRef,
				'packages/core/test/write-project-display.test.ts#round-trip: component scrollpane/mask/hittest and image fill attrs survive write→read',
			);
		}
	}
	unityClaims('component.size.set', ['read', 'edit', 'roundTrip', 'test']);
	unityClaims('component.margin.set', ['test']);
	const hits = unityClaims('component.hitTest.pixel', ['test'], ['publish']);
	for (const claim of Object.values(hits)) assert.deepEqual(Object.keys(claim.fixturePins), ['FairyGUI-unity']);
});

test('Unity image snapshots and retargeting leave the missing fill, flip and insertion preconditions open', () => {
	unityClaims('image.instance.fill', ['read', 'edit', 'roundTrip', 'test']);
	for (const id of ['image.instance.fillAmount', 'image.instance.fillOrigin']) {
		unityClaims(id, ['read', 'roundTrip', 'test'], ['edit']);
	}
	unityClaims('image.instance.fillDirection', ['read', 'roundTrip', 'test']);
	const flip = unityClaims('image.instance.flip', ['read', 'test'], ['roundTrip']);
	for (const claim of [flip.read, flip.test]) assert.deepEqual(Object.keys(claim.fixturePins), ['FairyGUI-unity']);
	unityClaims('image.instance.insert', [], ['read', 'edit', 'roundTrip', 'publish', 'test']);
});

test('Unity export of both resources lacks an unselected control and no toggle is published', () => {
	const flags = unityClaims('resource.export.set', ['read', 'test'], ['edit', 'roundTrip']);
	for (const claim of Object.values(flags)) assert.deepEqual(Object.keys(claim.fixturePins), ['FairyGUI-layabox']);
	unityClaims('resource.move.crossPackage', ['read', 'edit', 'roundTrip', 'publish', 'test']);
	unityClaims('resource.move.withinPackage', ['read', 'edit', 'roundTrip', 'test']);
	unityClaims('resource.reference.find', ['read', 'test']);
});

test('Unity XY, Size, FontSize and Icon gears bind ordered page values through native publication', () => {
	for (const [id, title] of [
		['gear.xy.set', 'XY gear binds absolute and percentage positions to the same ordered pages'],
		['gear.size.set', 'Size gear keeps distinct dimensions and nonuniform scales on both pages and the default'],
		['gear.fontSize.set', 'FontSize gear changes the page font size without replacing the text scale'],
		['gear.icon.set', 'Icon gear keeps distinct loader page URLs and their published image pixels'],
	]) {
		const ref = `packages/functions/test/unity-gear-values.integration.test.ts#${title}`;
		const claims = assertUnityProofs(id, { read: ref, edit: ref, roundTrip: ref, publish: ref, test: ref });
		for (const claim of Object.values(claims)) assert.equal(claim.fixturePins, undefined);
	}
});

test('Unity tween and list rereads do not prove edits', () => {
	const tween = unityClaims('gear.tween.set', ['read', 'roundTrip', 'test']);
	assert.equal(
		tween.read.testRef,
		'packages/core/test/read-project-package.test.ts#Basics samples preserve gear tween attrs and text demoText',
	);
	unityClaims('list.item.title', ['read', 'roundTrip']);
	unityClaims('list.selection.set', ['read', 'roundTrip']);
	unityClaims('list.layout.set', ['read', 'roundTrip', 'test']);
});

test('Unity native transition proofs name the specific edit and decoded data, not playback', () => {
	for (const [id, title] of [
		['transition.keyframe.add', 'insert a prize key at frame 90 beside the existing border key'],
		['transition.keyframe.value', 'change only the frame 60 alpha value, not the static prize alpha'],
		['transition.keyframe.remove', 'remove only frame 75 between surviving keys on the prize alpha track'],
		['transition.tween.set', 'join the frame 60 and 75 steps into one half-second alpha tween'],
		['transition.ease.set', 'switch the opening tween from Cubic.Out to Cubic.In'],
		['transition.label.set', 'rename both opening tween labels without moving the next frame label'],
		['transition.autoplay.set', 'enable pulse autoplay without changing its count or delay'],
		['transition.loop.set', 'increase the opening segment repeat without changing timeline repetition'],
		['transition.yoyo.set', 'enable yoyo on the already repeating opening segment'],
	]) {
		const claims = unityClaims(id, ['read', 'edit', 'roundTrip', 'publish', 'test']);
		for (const claim of Object.values(claims)) {
			if (id === 'transition.ease.set' && claim.axis === 'edit') continue;
			assert.equal(claim.testRef, `packages/functions/test/unity-transition-matrix.test.ts#${title}`);
			assert.equal(claim.fixturePins, undefined);
		}
	}
});

test('Unity text content separates single-line MCP editing from multiline reread and native publication', () => {
	const mcp =
		'packages/mcp/test/safe-editing.integration.test.ts#MCP queries, previews, applies and saves with generated schemas and revision checks';
	const lines =
		'packages/functions/test/unity-text-lines.integration.test.ts#Unity native publish preserves an empty line and XML characters in edited plain text';
	assertUnityProofs('text.content.set', {
		read: lines,
		edit: mcp,
		roundTrip: lines,
		publish: lines,
		agent: mcp,
		test: mcp,
	});
});

test('Unity text proofs distinguish plain text attachment, sizing and visible strokes', () => {
	const stroke = unityClaims('text.stroke.set', ['read', 'edit', 'roundTrip', 'test']);
	for (const claim of Object.values(stroke)) {
		assert.equal(
			claim.testRef,
			'packages/core/test/uam-transaction-apply.test.ts#text color snapshots canonicalize before save and reload',
		);
	}
	const created = unityClaims('text.create', ['read', 'edit', 'test'], ['roundTrip']);
	assert.deepEqual(Object.keys(created.read.fixturePins), ['FairyGUI-unity']);
	assert.equal(
		created.read.testRef,
		'packages/core/test/read-project-component.test.ts#TreeView package resolves default tree item template semantics',
	);
	for (const claim of [created.edit, created.test]) {
		assert.equal(
			claim.testRef,
			'packages/core/test/uam-transaction-apply.test.ts#resource and display-list operations respect the frozen Phase A contracts',
		);
	}
	const sizing = unityClaims('text.autoSize.set', [], ['read', 'edit', 'roundTrip', 'test']);
	assert.equal(
		sizing.read.testRef,
		'packages/core/test/write-project-display.test.ts#round-trip: text shadow attrs survive write→read',
	);
	for (const claim of [created.roundTrip, sizing.edit, sizing.roundTrip, sizing.test]) {
		assert.equal(
			claim.testRef,
			'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe sessions materialize package and component lifecycle operations through inverse reloads',
		);
	}
});

test('Unity synthetic regressions back only the reviewed native cells', () => {
	for (const [file, ids, count] of [
		['core/test/unity-collision', ['branch.create', 'folder.create'], 3],
		['functions/test/unity-pivot', ['node.pivot.set'], 5],
		['functions/test/unity-loader-source', ['loader.create', 'loader.source.set'], 7],
		['functions/test/unity-loader-rejection', ['loader.source.set'], 1],
		['functions/test/unity-button-instance', ['button.title.override'], 5],
		['functions/test/unity-button-mode', ['button.mode.set'], 2],
		['functions/test/unity-graph-create', ['graph.create'], 3],
		['functions/test/unity-graph-vertex', ['graph.vertices.set'], 4],
		['functions/test/unity-relation-remove', ['relation.remove'], 5],
		['functions/test/unity-text-lines', ['text.content.set'], 3],
	]) {
		const claims = registeredEvidence.filter((r) => r.testRef?.startsWith(`packages/${file}.integration.test.ts#`));
		assert.equal(claims.length, count, file);
		for (const claim of claims) {
			assert.ok(ids.includes(claim.id), claim.id);
			assert.equal(claim.fixturePins, undefined);
			assert.ok(claim.reviewDigest);
			assert.equal(claim.reviewDigest, reviewDigest(claim));
		}
	}
});

const loaderKind = 'packages/backend/test/xml-fidelity.integration.test.ts#loader group survives a sibling edit';
const loaderBinding =
	'packages/functions/test/unity-loader-source.integration.test.ts#Unity attaches a Loader and rebinds only its source through XML and native atlas sprites';

test('Unity attaches and publishes an ordinary Loader, not a Loader3D', () => {
	assertUnityProofs('loader.create', {
		read: loaderKind,
		edit: loaderBinding,
		roundTrip: loaderBinding,
		publish: loaderBinding,
		test: loaderBinding,
	});
});

test('Unity Loader source requires separate proofs for same-package rebinding and missing-package rejection', () => {
	const source = assertUnityProofs('loader.source.set', {
		read: 'packages/core/test/read-project-component.test.ts#FairyGUI-Editor samples preserve component root scroll/restrict attrs and loader/richtext display attrs',
		edit: loaderBinding,
		roundTrip: loaderBinding,
		publish: loaderBinding,
		test: 'packages/functions/test/unity-loader-rejection.integration.test.ts#Unity Loader source edit rejects an absent package without changing the input',
	});
	assert.deepEqual(Object.keys(source.read.fixturePins), ['FairyGUI-Editor']);
});

test('Unity ordinary Loader proofs do not extend to Loader3D edits or fill', () => {
	assertUnityProofs('loader3D.create', { read: loaderKind });
	const skeleton = unityClaims('loader3D.source.set', [], ['publish']);
	assert.equal(
		skeleton.publish.testRef,
		'packages/functions/test/publish.test.ts#publish: exports loader skeleton resources and dependency closure with editor-aligned naming',
	);
	unityClaims('loader.group.set', ['read', 'edit', 'roundTrip', 'test']);
	for (const id of ['loader.fill.set', 'loader3D.animation.set', 'loader3D.loop.set', 'loader3D.skin.set'])
		unityClaims(id, []);
});

test('Unity parent relations on new children do not prove editing existing links or toggling percent', () => {
	const added = unityClaims('relation.add', ['read', 'roundTrip', 'test'], ['edit']);
	for (const claim of [added.read, added.roundTrip]) {
		assert.equal(
			claim.testRef,
			'packages/functions/test/intent-layout.test.ts#inherited anchor pivots offset both raw coordinates without changing resource or native parent relation',
		);
	}
	for (const claim of [added.edit, added.test]) {
		assert.equal(
			claim.testRef,
			'packages/functions/test/intent-layout.test.ts#fixed and column layouts distinguish placement and native constraints; unrepresentable layouts block',
		);
	}
	const percent = unityClaims('relation.percent.set', [], ['test']);
	assert.deepEqual(Object.keys(percent.test.fixturePins), ['FairyGUI-unity']);
	assert.equal(
		percent.test.testRef,
		'packages/core/test/write-project-behavior.test.ts#behavior XML keeps tag filtering, sparse Gear pages and relation target order',
	);
	unityClaims('relation.suspend', []);
});

test('Unity relation removal by owner replacement leaves the edit cell partial', () => {
	const ref =
		'packages/functions/test/unity-relation-remove.integration.test.ts#Unity removes one relation target by replacing the owner snapshot and keeps other percent flags through native publish';
	assertUnityProofs('relation.remove', { read: ref, roundTrip: ref, publish: ref, test: ref }, { edit: ref });
});

function assertUnityProofs(id, verified, partial = {}) {
	const claims = unityClaims(id, Object.keys(verified), Object.keys(partial));
	for (const [axis, testRef] of Object.entries({ ...verified, ...partial })) {
		assert.equal(claims[axis].testRef, testRef, `${id}/${axis}`);
	}
	return claims;
}

test('Unity Button title overrides isolate same-source siblings through native publication', () => {
	const ref =
		'packages/functions/test/unity-button-instance.integration.test.ts#Unity overrides one Button title without changing its sibling or shared definition through native publish';
	assertUnityProofs('button.title.override', { read: ref, edit: ref, roundTrip: ref, publish: ref, test: ref });
});

test('Unity Button mode edits and publication do not prove ComboBox edits or popup resolution', () => {
	const mode =
		'packages/functions/test/unity-button-mode.integration.test.ts#Unity changes one existing Button definition from Check to Radio through XML and native publish';
	const extensions =
		'packages/core/test/write-project-behavior.test.ts#round-trip: component extension definition and instance extension attrs survive write→read';
	const binary =
		'packages/functions/test/publish.test.ts#publish: binary output excludes unpublished image resources and preserves component extension type';
	const items =
		'packages/core/test/read-project-component.test.ts#Builder package preserves ComboBox static item collection from source XML';
	const roundTrip = { read: extensions, roundTrip: extensions, test: extensions };
	assertUnityProofs('button.create', { read: extensions, roundTrip: extensions, publish: binary, test: binary });
	assertUnityProofs('button.mode.set', { ...roundTrip, edit: mode, publish: mode });
	assertUnityProofs('comboBox.direction.set', roundTrip);
	assertUnityProofs('comboBox.dropdown.set', {}, roundTrip);
	const options = assertUnityProofs('comboBox.item.add', { read: items, roundTrip: extensions, test: items });
	for (const claim of [options.read, options.test]) {
		assert.deepEqual(Object.keys(claim.fixturePins), ['FairyGUI-Editor']);
	}
	for (const id of [
		'button.icon.create',
		'button.relations.create',
		'button.stateImages.set',
		'comboBox.button.set',
		'comboBox.create',
		'comboBox.item.set',
		'label.create',
		'label.icon.override',
	])
		unityClaims(id, []);
});

test('Unity existing text pivots and anchors vary independently through native publication', () => {
	const ref =
		'packages/functions/test/unity-pivot.integration.test.ts#Unity native publish keeps pivot coordinates independent of anchor-only edits on existing text nodes';
	assertUnityProofs('node.pivot.set', { read: ref, edit: ref, roundTrip: ref, publish: ref, test: ref });
});

test('Unity node edits distinguish size, visibility, filters and group removal', () => {
	const group =
		'packages/core/test/uam-transaction-support.test.ts#group references validate against the projected component display list';
	const filter =
		'packages/core/test/uam-transaction-support.test.ts#common display and group properties survive transaction, save/reload, inverse, and invalid target checks';
	const sizeXml =
		'packages/core/test/write-project-display-metadata.test.ts#round-trip: tag-scoped size survive write→read';
	const sizeEdit =
		'packages/core/test/uam-transaction-support.test.ts#Phase A transactions support common FairyGUI display node kinds for common props';
	const visibility =
		'packages/core/test/uam-transaction-parity.test.ts#both routes clear instance overlays and preserve explicit empty, false and zero values';
	unityClaims('group.create', []);
	assertUnityProofs('group.remove', { edit: group, test: group });
	assertUnityProofs('node.filter.set', { read: filter, edit: filter, roundTrip: filter, test: filter });
	assertUnityProofs('node.size.set', { read: sizeXml, edit: sizeEdit, roundTrip: sizeXml, test: sizeEdit });
	assertUnityProofs('node.visible.set', { edit: visibility, test: visibility });
});

test('Unity bitmap font and input proofs stop short of resolving texture IDs or rejecting keystrokes', () => {
	const font =
		'packages/core/test/write-project-package.test.ts#round-trip: font fileName and textureId survive package.xml write→read';
	const glyphs =
		'packages/functions/test/publish-fonts.test.ts#official Unity font pairs retain glyph textures and engine font names when republished';
	const xml =
		'packages/core/test/write-project-display.test.ts#writer: uses canonical XML attr names for component root, loader, text nodes, loader3D, group, and list nodes';
	const bitmap = assertUnityProofs('font.bitmap.create', { read: font, publish: glyphs, test: font });
	assert.deepEqual(Object.keys(bitmap.publish.fixturePins), ['FairyGUI-unity']);
	assertUnityProofs('font.bitmap.texture', {}, { read: font, roundTrip: font, test: font });
	assertUnityProofs('input.create', { read: xml, test: xml });
	assertUnityProofs('input.prompt.set', { read: xml, roundTrip: xml, test: xml });
	assertUnityProofs('input.restrict.set', { read: xml, roundTrip: xml });
	assertUnityProofs('richText.create', { test: xml });
});

test('Unity MovieClip smoothing requires framed clips; whole-file replacement cannot prove isolated edits or looping', () => {
	const framed =
		'packages/core/test/uam-transaction-apply.test.ts#ProjectReader and MovieClip replacement hydrate the complete typed JTA model with inverse support';
	const replacement =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe MovieClip replacement, save, inverse, and invalid JTA keep session and storage atomic';
	const published =
		'packages/functions/test/publish-verification.test.ts#JTA timeline and repeated texture coverage come from saved bytes, not the binary';
	assertUnityProofs(
		'movieClip.create',
		{ read: framed, edit: framed, test: framed },
		{ roundTrip: framed, publish: published },
	);
	assertUnityProofs(
		'movieClip.delay.set',
		{ read: replacement, publish: published, test: replacement },
		{ roundTrip: replacement },
	);
	const timing = { read: replacement, roundTrip: replacement, test: replacement };
	assertUnityProofs('movieClip.repeatDelay.set', {}, timing);
	assertUnityProofs('movieClip.smoothing.set', { read: framed, roundTrip: framed, test: framed });
	assertUnityProofs('movieClip.speed.set', timing);
	for (const id of [
		'movieClip.frames.export',
		'movieClip.frames.import',
		'movieClip.instance.frame',
		'movieClip.instance.insert',
		'movieClip.sheet.import',
		'movieClip.swing.set',
		'sound.import',
		'sound.preview',
	])
		unityClaims(id, []);
});

test('Unity branch creation rejects an existing name without proving editor branch switching', () => {
	const collision =
		'packages/core/test/unity-collision.integration.test.ts#Unity addBranch rejects an existing name and saves a distinct sibling';
	const branch =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe empty branches survive save, reload, cleanup, and inverse operations';
	const merged =
		'packages/functions/test/publish.test.ts#publish: Branch package merges active branch resources onto main ids';
	assertUnityProofs('branch.create', { read: branch, edit: collision, roundTrip: branch, test: collision });
	assertUnityProofs('branch.select', {}, { publish: merged });
});

test('Unity folder creation rejects duplicate siblings but allows namesakes under different parents', () => {
	const collision =
		'packages/core/test/unity-collision.integration.test.ts#Unity addResourceFolder rejects duplicate siblings but allows namesakes under different parents';
	const folders =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe empty resource folders survive lifecycle saves and reloads';
	const favorite =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe resource folder favorite transactions survive atomic save, reload, and inverse';
	assertUnityProofs('folder.create', { read: folders, edit: collision, roundTrip: folders, test: folders });
	assertUnityProofs('folder.favorite.set', { read: favorite, edit: favorite, roundTrip: favorite, test: favorite });
	assertUnityProofs('folder.remove', { read: folders, edit: folders, roundTrip: folders, test: folders });
	unityClaims('package.remove', []);
});

test('Unity graph insertion and vertex movement need distinct proofs; tree hierarchy is not rendered indentation', () => {
	const move =
		'packages/functions/test/unity-graph-vertex.integration.test.ts#Unity moves one existing polygon vertex without translating either graph in XML or native output';
	const insert =
		'packages/functions/test/unity-graph-create.integration.test.ts#Unity inserts a polygon between existing text siblings and publishes a native graph, not a bitmap';
	const polygon =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe project session saves through injected async storage';
	const tags =
		'packages/core/test/write-project-display-metadata.test.ts#round-trip: tag-scoped xy survive write→read';
	const tree =
		'packages/core/test/write-project-display.test.ts#round-trip: tree view list attrs and static item hierarchy survive write→read';
	assertUnityProofs('graph.create', { read: polygon, edit: insert, roundTrip: insert, publish: insert, test: tags });
	assertUnityProofs('graph.vertices.set', { read: polygon, edit: move, roundTrip: move, publish: move, test: move });
	const hierarchy = { read: tree, roundTrip: tree, test: tree };
	for (const claims of [
		assertUnityProofs('tree.enable', hierarchy),
		assertUnityProofs('tree.indent.set', { read: tree, roundTrip: tree }, { test: tree }),
		assertUnityProofs('tree.level.set', hierarchy),
	]) {
		for (const claim of Object.values(claims)) assert.deepEqual(Object.keys(claim.fixturePins), ['FairyGUI-unity']);
	}
	unityClaims('progressBar.value.set', []);
});

test('Unity full publish verifies both packages; atlas settings and exclusions have narrower controls', () => {
	const slots =
		'packages/core/test/uam-transaction-apply.test.ts#resource folder atlas supports projected slots, inverse, both apply paths, and strict preflight';
	const settings =
		'packages/core/test/uam-transaction-apply.test.ts#package settings transactions replace one complete snapshot and support an explicit inverse';
	const size =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe project settings transactions survive save, reload, inverse, and optional sidecar removal';
	const edit =
		'packages/core/test/uam-transaction-apply.test.ts#project settings transactions validate, detach, preserve unknown JSON, and support an explicit inverse';
	const all =
		'packages/functions/test/publish-verification.test.ts#full rebuild checks second binary and cross-package resource references; preserve raw CRLF digests';
	const global =
		'packages/core/test/web-io.test.ts#all project settings sidecars survive detached UAM round-trip and independent write';
	const switches =
		'packages/functions/test/publish.test.ts#publish: code generation gates on global allowGenCode and package genCode';
	const exclusions =
		'packages/backend/test/browser-safe-project-session.integration.test.ts#browser-safe package settings transactions survive save, reload, inverse, and invalid preflight';
	const output =
		'packages/functions/test/publish.test.ts#publish: package exclusions remove exported resources from runtime output';
	assertUnityProofs('atlas.index.set', { test: settings }, { edit: slots });
	assertUnityProofs('atlas.size.set', { read: size, edit, roundTrip: size, test: size });
	assertUnityProofs('publish.all.run', { publish: all, test: all });
	assertUnityProofs('publish.code.allow', { read: global, roundTrip: global, test: switches });
	assertUnityProofs(
		'publish.package.exclude',
		{ read: exclusions, edit: settings, roundTrip: exclusions, test: settings },
		{ publish: output },
	);
	unityClaims('publish.branch.set', []);
});

test('public regressions distinguish native edit, reread and package tests from end-to-end acceptance', () => {
	const evidence = readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json'));
	const claim = (target, id, axis) =>
		evidence.find(
			(record) =>
				record.context.target === target &&
				record.context.publisher === 'native' &&
				record.id === id &&
				record.axis === axis,
		);
	for (const [id, axis, file] of [
		['controller.create', 'edit', 'intent-panel'],
		['controller.page.add', 'edit', 'intent-panel'],
		['gear.text.set', 'edit', 'intent-panel'],
		['gear.display.set', 'edit', 'intent-panel'],
		['transition.ease.set', 'edit', 'intent-panel'],
		['image.scale9.set', 'roundTrip', 'authoring-recipes'],
		['gear.color.set', 'roundTrip', 'authoring-recipes'],
		['transition.create', 'roundTrip', 'authoring-recipes'],
	]) {
		const record = claim('Unity', id, axis);
		assert.equal(record?.status, 'verified', `${id}/${axis}`);
		assert.ok(record.testRef.startsWith(`packages/functions/test/${file}.test.ts#`));
	}
	assert.equal(
		claim('Unity', 'transition.ease.set', 'edit').testRef,
		'packages/functions/test/intent-panel.test.ts#actual fps, rounded duration and partial track updates preserve other keys, labels and options',
	);
	for (const target of ['CocosCreator', 'Layabox']) {
		assert.equal(claim(target, 'publish.package.run', 'test').status, 'verified');
		assert.equal(claim(target, 'publish.package.run', 'publish').status, 'partial');
		assert.equal(claim(target, 'publish.extension.set', 'publish').status, 'partial');
	}
	assert.equal(claim('Layabox', 'publish.resolution.set', 'publish').status, 'partial');
	assert.ok(
		!evidence.some((r) => r.status === 'verified' && (r.axis === 'preview' || r.context.publisher === 'official')),
	);
});

test('P0 records remain usable for analysis but unreviewed claims cannot clear the release gate', () => {
	const input = { actions: [{ ...action, contexts: [unity] }], pins: {}, unmapped: [] };
	for (const status of ['verified', 'partial', 'na']) {
		const matrix = buildMatrix(input, [{ ...proof, status }], unity);
		assert.equal(matrix.cells.find((c) => c.axis === 'edit').status, status);
		const cell = releaseGaps([matrix], [unity]).find((c) => c.axis === 'edit');
		assert.equal(cell.status, 'unverified');
		assert.match(cell.reason, /review/i);
	}
});

test('even a complete synthetic matrix cannot produce a model result or release authorization', () => {
	const input = { actions: [{ ...action, contexts: [unity] }], pins: {}, unmapped: [] };
	const evidence = buildMatrix(input, [], unity).cells.map(({ axis }) => reviewed({ ...proof, axis }));
	const report = buildReport(input, evidence);
	assert.deepEqual(releaseGaps(report.matrices, [unity]), []);
	assert.equal(report.worklist.authorizationRequired.t3b, 'unverified');
	assert.equal(report.worklist.release, 'blocked');
});
