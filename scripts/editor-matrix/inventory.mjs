import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inspectReferences } from '../repo-doctor.mjs';
import { git, nulLines, readJson } from '../repo-utils.mjs';

const builder = 'FairyGUI-Editor/ui/assets/Builder/';
const candidateSpec = 'docs/superpowers/specs/2026-12-29-headless-authoring-design.md';
const candidateVersion = `candidate@${path.basename(candidateSpec)}`;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (values) => Array.isArray(values) && values.every(text);

function sources(root) {
	const references = inspectReferences(root);
	if (!references.ok) {
		const failures = references.submodules.filter((ref) => ref.status !== 'ready');
		throw new Error(`References not ready: ${failures.map((ref) => `${ref.path}: ${ref.status}`).join(', ')}`);
	}
	const pins = {};
	const tracked = new Map();
	for (const ref of references.submodules) {
		const name = path.basename(ref.path);
		if (Object.hasOwn(pins, name)) throw new Error(`Duplicate reference: ${name}`);
		pins[name] = ref.expectedCommit;
		const directory = path.join(root, ref.path);
		for (const file of nulLines(git(directory, ['ls-files', '-z']))) {
			tracked.set(`${name}/${file}`, path.join(directory, file));
		}
	}
	if (git(root, ['ls-files', '--', candidateSpec]).trim() === candidateSpec) {
		tracked.set(candidateSpec, path.join(root, candidateSpec));
	}
	return { pins, tracked };
}

function validateAction(action, editorVersion) {
	const {
		id,
		domain,
		verb,
		subject,
		sourceVersion,
		preconditions,
		contexts,
		operations,
		defaultEvidence,
		counterexample,
	} = action;
	if (
		![id, domain, verb, subject, defaultEvidence, counterexample].every(text) ||
		sourceVersion !== editorVersion ||
		!strings(preconditions) ||
		!strings(operations) ||
		!Array.isArray(contexts) ||
		!contexts.length
	) {
		throw new Error(`Invalid action: ${id}`);
	}
	const seen = new Set();
	for (const { target, publisher } of contexts) {
		const key = `${target}/${publisher}`;
		if (!text(target) || !['native', 'official'].includes(publisher) || seen.has(key)) {
			throw new Error(`Invalid or duplicate context for ${id}: ${key}`);
		}
		seen.add(key);
	}
}

/** File coverage only: a mapped panel is neither an exhaustive list of controls nor proof of support. */
export function inventory(root) {
	const { pins, tracked } = sources(root);
	const panels = [...tracked.keys()].filter((source) => source.startsWith(builder) && source.endsWith('.xml'));
	if (!panels.length) throw new Error(`No tracked UI sources in ${builder}`);
	const directory = path.join(root, 'agent/editor-matrix');
	const catalog = readJson(path.join(directory, 'actions.json'));
	const { editorVersion, editorVersionBasis, surfaces } = readJson(path.join(directory, 'surfaces.json'));
	if (
		!text(editorVersion) ||
		!text(editorVersionBasis) ||
		!Array.isArray(catalog) ||
		!catalog.length ||
		!Array.isArray(surfaces)
	) {
		throw new Error('Invalid editor inventory or missing editor version basis');
	}
	const revisions = new Map();
	for (const action of catalog) {
		validateAction(action, editorVersion);
		if (revisions.has(action.id)) throw new Error(`Duplicate action ID: ${action.id}`);
		revisions.set(action.id, new Set());
	}
	const contents = new Map();
	for (const { source, anchor, actionIds, reason, sourceGap } of surfaces) {
		if (!tracked.has(source)) throw new Error(`Not a tracked reference source: ${source}`);
		if (!contents.has(source)) contents.set(source, readFileSync(tracked.get(source)));
		if (!text(anchor) || !contents.get(source).includes(anchor))
			throw new Error(`Missing anchor in ${source}: ${anchor}`);
		if (!strings(actionIds) || (!actionIds.length && !text(reason)))
			throw new Error(`Missing action IDs or exclusion reason: ${source}`);
		const candidate = source === candidateSpec;
		if (candidate && (sourceGap?.status !== 'unverified' || !text(sourceGap.reason))) {
			throw new Error(`Spec-only candidates require an explicit unverified source gap: ${anchor}`);
		}
		const name = source.split('/')[0];
		for (const id of actionIds) {
			if (!revisions.has(id)) throw new Error(`Unknown action ID in ${source}: ${id}`);
			revisions.get(id).add(candidate ? candidateVersion : `${name}@${pins[name]}`);
		}
	}
	const actions = catalog.map(({ id, domain, verb, subject, sourceVersion, preconditions, contexts, operations }) => {
		const refs = [...revisions.get(id)].sort();
		if (!refs.length) throw new Error(`Action has no source: ${id}`);
		if (refs.includes(candidateVersion) && (refs.length !== 1 || operations.length)) {
			throw new Error(`Spec-only candidate cannot claim fixture sources or operations: ${id}`);
		}
		return {
			id,
			domain,
			verb,
			subject,
			sourceVersion: [sourceVersion, ...refs].join(';'),
			preconditions,
			contexts,
			operations,
		};
	});
	actions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { actions, unmapped: panels.filter((file) => !contents.has(file)).sort(), pins };
}
