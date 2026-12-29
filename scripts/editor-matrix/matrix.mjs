import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { ROOT } from '../repo-utils.mjs';

const axes = ['read', 'edit', 'roundTrip', 'publish', 'preview', 'agent', 'test'];
const statuses = ['verified', 'partial', 'unsupported', 'unverified', 'na'];
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const sameContext = (a, b) => a.target === b?.target && a.publisher === b?.publisher;
const key = (id, { target, publisher }, axis) => JSON.stringify([id, target, publisher, axis]);

// A proof names a top-level test('literal title', ...) in repository source, never a tool or a test module to execute.
function testTitles(file) {
	const titles = new Set();
	const packageTest = /^packages\/[\w-]+\/test\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/;
	const scriptTest = /^scripts\/(?:[\w-]+\/)*[\w.-]+\.test\.mjs$/;
	if ((!packageTest.test(file) && !scriptTest.test(file)) || file.includes('/fixtures/')) return titles;
	const absolute = path.join(realpathSync(ROOT), file);
	try {
		if (realpathSync(absolute) !== absolute) return titles;
		const source = ts.createSourceFile(file, readFileSync(absolute, 'utf8'), ts.ScriptTarget.Latest);
		for (const statement of source.statements) {
			if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
			const { expression, arguments: args } = statement.expression;
			if (
				ts.isIdentifier(expression) &&
				expression.text === 'test' &&
				args.length >= 2 &&
				ts.isStringLiteralLike(args[0])
			)
				titles.add(args[0].text);
		}
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	return titles;
}

function hasTest(testRef, files) {
	const separator = testRef.indexOf('#');
	if (separator < 1) return false;
	const file = testRef.slice(0, separator);
	if (!files.has(file)) files.set(file, testTitles(file));
	return files.get(file).has(testRef.slice(separator + 1));
}

function indexEvidence(actions, evidence) {
	if (!Array.isArray(evidence)) throw new Error('Expected an evidence array');
	const byId = new Map(actions.map((action) => [action.id, action]));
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
	else if (record.status === 'verified' && !hasTest(testRef, files))
		cell.reason = 'Missing or unresolved repository test reference';
	else {
		cell.status = record.status;
		cell.reason = text(record.reason) ? record.reason : `Recorded as ${record.status}`;
	}
	return cell;
}

export function buildMatrix({ actions, pins }, evidence, context) {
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
	return { cells, totals, gaps };
}
