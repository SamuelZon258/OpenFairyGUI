import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import { ROOT } from '../repo-utils.mjs';

const axes = ['read', 'edit', 'roundTrip', 'publish', 'preview', 'agent', 'test'];
const statuses = ['verified', 'partial', 'unsupported', 'unverified', 'na'];
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const sameContext = (a, b) => a.target === b?.target && a.publisher === b?.publisher;
const key = (id, { target, publisher }, axis) => JSON.stringify([id, target, publisher, axis]);

// A proof names a top-level test('literal title', ...) in repository source, never a tool or a test module to execute.
function testSource(file) {
	const titles = new Map();
	const packageTest = /^packages\/[\w-]+\/test\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/;
	const scriptTest = /^scripts\/(?:[\w-]+\/)*[\w.-]+\.test\.mjs$/;
	if ((!packageTest.test(file) && !scriptTest.test(file)) || file.includes('/fixtures/')) return null;
	const absolute = path.join(realpathSync(ROOT), file);
	try {
		if (realpathSync(absolute) !== absolute) return null;
		const contents = readFileSync(absolute, 'utf8').replaceAll('\r\n', '\n');
		const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest);
		for (const statement of source.statements) {
			if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
			const { expression, arguments: args } = statement.expression;
			if (
				ts.isIdentifier(expression) &&
				expression.text === 'test' &&
				args.length >= 2 &&
				ts.isStringLiteralLike(args[0])
			)
				titles.set(args[0].text, !titles.has(args[0].text));
		}
		return { titles, digest: sha256(contents) };
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	return null;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
function testDigest(testRef, files) {
	const separator = testRef.indexOf('#');
	if (separator < 1) return null;
	const file = testRef.slice(0, separator);
	if (!files.has(file)) files.set(file, testSource(file));
	const source = files.get(file);
	return source?.titles.get(testRef.slice(separator + 1)) ? source.digest : null;
}

// Drift check for a reviewed assertion, not a test result or an authenticity guarantee.
export function reviewDigest(record, files = new Map()) {
	const { id, context, axis, status, sourceVersion, testRef, reason, fixturePins = {} } = record;
	const source = text(testRef) ? testDigest(testRef, files) : null;
	if ((!source && (text(testRef) || status === 'verified' || status === 'partial')) || !text(reason)) return null;
	const pins = Object.keys(fixturePins)
		.sort()
		.map((name) => [name, fixturePins[name]]);
	return sha256(
		JSON.stringify([
			id,
			context.target,
			context.publisher,
			axis,
			status,
			sourceVersion,
			pins,
			testRef,
			reason,
			source,
		]),
	);
}

function indexEvidence(actions, evidence) {
	if (!Array.isArray(evidence)) throw new Error('Expected an evidence array');
	const byId = new Map(actions.map((action) => [action.id, action]));
	if (byId.size !== actions.length) throw new Error('Duplicate action ID');
	const records = new Map();
	for (const record of evidence) {
		const { id, context, axis, status, reason, fixturePins } = record;
		const action = byId.get(id);
		if (!action) throw new Error(`Unknown action: ${id}`);
		if (!action.contexts.some((c) => sameContext(c, context))) throw new Error(`Invalid context for ${id}`);
		if (!axes.includes(axis)) throw new Error(`Invalid axis for ${id}: ${axis}`);
		if (!statuses.includes(status)) throw new Error(`Invalid status for ${id}: ${status}`);
		const recordKey = key(id, context, axis);
		for (const field of ['sourceVersion', 'testRef', 'reason']) {
			if (record[field] != null && typeof record[field] !== 'string')
				throw new Error(`Invalid ${field}: ${recordKey}`);
		}
		if (
			fixturePins !== undefined &&
			(!fixturePins ||
				typeof fixturePins !== 'object' ||
				Array.isArray(fixturePins) ||
				!Object.keys(fixturePins).length ||
				Object.entries(fixturePins).some(([name, revision]) => !text(name) || !text(revision)))
		)
			throw new Error(`Invalid fixturePins: ${recordKey}`);
		if (status === 'na' && !text(reason)) throw new Error(`Missing reason for na: ${recordKey}`);
		if (records.has(recordKey)) throw new Error(`Duplicate evidence: ${recordKey}`);
		records.set(recordKey, record);
	}
	return records;
}

function effectiveCell({ id, sourceVersion }, context, axis, record, files, pins) {
	const testRef = text(record?.testRef) ? record.testRef : '';
	// The test may consume different fixtures from those establishing the action's sourceVersion.
	const staleFixture = Object.keys(record?.fixturePins ?? {}).find(
		(name) => pins?.[name] !== record.fixturePins[name],
	);
	const cell = { id, context, axis, status: 'unverified', sourceVersion, testRef, reason: '' };
	if (!text(sourceVersion)) cell.reason = 'Missing action source version';
	else if (sourceVersion.includes(';candidate@')) cell.reason = 'Spec-only candidate without a fixture source';
	else if (!record) cell.reason = 'No evidence for this action, context and axis';
	else if (record.sourceVersion !== sourceVersion)
		cell.reason = `Missing or stale evidence version: ${record.sourceVersion ?? ''}`;
	else if (staleFixture) cell.reason = `Missing or stale evidence fixture pin: ${staleFixture}`;
	else if (record.status === 'verified' && !testDigest(testRef, files))
		cell.reason = 'Missing or unresolved repository test reference';
	else if (
		record.reviewDigest !== undefined &&
		(!text(record.reviewDigest) || record.reviewDigest !== reviewDigest(record, files))
	)
		cell.reason = reviewProblem;
	else {
		cell.status = record.status;
		cell.reason = text(record.reason) ? record.reason : `Recorded as ${record.status}`;
	}
	return cell;
}

const reviewProblem = 'Missing or stale review digest: rerun the exact test and review its scope and assertions';
// The report wraps buildMatrix with {context, ...matrix}. Bind the array, not the wrapper.
const provenance = new WeakMap();

export function buildMatrix(index, evidence, context) {
	const { actions, pins } = index;
	if (!text(context?.target) || !['native', 'official'].includes(context.publisher))
		throw new Error('Invalid matrix context');
	const records = indexEvidence(actions, evidence);
	const files = new Map();
	const totals = Object.fromEntries(axes.map((axis) => [axis, { verified: 0, applicable: 0 }]));
	const cells = [];
	const gaps = [];
	for (const action of actions) {
		if (!action.contexts.some((c) => sameContext(c, context))) continue;
		for (const axis of axes) {
			const record = records.get(key(action.id, context, axis));
			const cell = effectiveCell(action, context, axis, record, files, pins);
			cells.push(cell);
			if (cell.status === 'na') continue;
			totals[axis].applicable++;
			if (cell.status === 'verified') totals[axis].verified++;
			else gaps.push(cell);
		}
	}
	const matrix = { cells, totals, gaps };
	provenance.set(cells, {
		index,
		context: { ...context },
		snapshot: structuredClone({ actions, pins, matrix }),
		unreviewed: new Set([...records].filter(([, record]) => record.reviewDigest === undefined).map(([k]) => k)),
	});
	return matrix;
}

const contextKey = ({ target, publisher }) => JSON.stringify([target, publisher]);

/** Only current, intact buildMatrix results from the same trusted inventory may supply a denominator. */
export function releaseGaps(matrices, requiredContexts) {
	if (!Array.isArray(matrices) || !Array.isArray(requiredContexts))
		throw new Error('Missing required contexts or matrices');
	// Caller-supplied iterators and map methods must not select which entries count.
	const count = requiredContexts.length;
	if (!Number.isSafeInteger(count) || count < 1 || matrices.length !== count)
		throw new Error('Missing or duplicate required contexts or matrices');
	const required = new Set();
	for (let i = 0; i < count; i++) {
		if (!Object.hasOwn(requiredContexts, i)) throw new Error('Missing required context');
		required.add(contextKey(requiredContexts[i]));
	}
	if (required.size !== count) throw new Error('Duplicate required contexts');
	const byContext = new Map();
	let index;
	for (let i = 0; i < count; i++) {
		const matrix = Object.getOwnPropertyDescriptor(matrices, i)?.value;
		if (!matrix) throw new Error('Missing required matrix');
		const { context, cells, totals, gaps } = matrix;
		const origin = provenance.get(cells);
		if (!origin || !cells.length || (index && origin.index !== index))
			throw new Error('Missing or foreign matrix cells');
		index ??= origin.index;
		const { snapshot, unreviewed } = origin;
		const name = contextKey(origin.context);
		if (
			!required.has(name) ||
			(context !== undefined && !sameContext(origin.context, context)) ||
			!isDeepStrictEqual(snapshot, {
				actions: index.actions,
				pins: index.pins,
				matrix: { cells, totals, gaps },
			})
		)
			throw new Error(`Duplicate, incomplete or changed matrix: ${name}`);
		if (i === 0) {
			const scope = new Set(snapshot.actions.flatMap((action) => action.contexts.map(contextKey)));
			if (!isDeepStrictEqual(required, scope))
				throw new Error('Required contexts do not match the action inventory');
		}
		required.delete(name);
		const missing = [];
		for (const cell of snapshot.matrix.cells) {
			if (cell.status !== 'unverified' && unreviewed.has(key(cell.id, cell.context, cell.axis)))
				missing.push({ ...cell, status: 'unverified', reason: reviewProblem });
			else if (cell.status !== 'verified' && cell.status !== 'na') missing.push(cell);
		}
		byContext.set(
			name,
			missing.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
		);
	}
	if (!index || required.size) throw new Error('Missing required matrices');
	return structuredClone([...byContext.keys()].sort().flatMap((name) => byContext.get(name)));
}
