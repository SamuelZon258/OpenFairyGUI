import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Blocker, PublishPlan } from '@openfairygui/functions';
import { isVerifiedOutput, recheckVerifiedOutput, type Verification } from '@openfairygui/functions/node';
import type { BackendFileSystem } from '../runtime.js';
import type { Draft } from '../runtime/authoring.js';
import { draftOrigin } from './authoring-draft.js';
import { hash, inventory } from './authoring-storage.js';
import {
	canonical,
	context,
	digest,
	directory,
	disjoint,
	ensure,
	fingerprint,
	grants,
	readEntry,
	readJournal,
	readTransaction,
	relative,
	type CommitHost,
	type Context,
	type Manifest,
	type OutputEntry,
	type Step,
} from './commit-storage.js';

export interface VerifiedPublication {
	plan: PublishPlan;
	verified: Verification;
}
export interface Ownership {
	files: OutputEntry[];
}
export interface ChangeSet {
	changes: Array<{
		root: string;
		path: string;
		role: string;
		kind: 'create' | 'replace' | 'delete';
		before: string | null;
		after: string | null;
	}>;
	blockers: Blocker[];
}
interface Input {
	draft: Draft;
	candidate?: VerifiedPublication;
	unedited?: VerifiedPublication;
	host: CommitHost;
	system: BackendFileSystem;
}

function key(entry: Pick<OutputEntry, 'root' | 'path'>) {
	return `${entry.root}/${entry.path}`;
}
function target(ctx: Context, entry: OutputEntry) {
	const root = entry.root === 'resource' ? ctx.roots.resource : entry.root === 'code' ? ctx.roots.code : undefined;
	ensure(root);
	return `${root}/${entry.path}`;
}
function sameOwner(a: OutputEntry, b: Pick<OutputEntry, 'role' | 'package'>) {
	return a.role === b.role && a.package === b.package;
}

async function publication(job: VerifiedPublication, input: Input, ctx: Context, expected: string) {
	const { plan, verified } = job;
	const { publish, toolchainId } = input.host;
	const snapshot = await recheckVerifiedOutput(verified, plan, expected);
	const { sandbox } = snapshot;
	const project = path.dirname(sandbox.projectPath);
	ensure(
		snapshot.baseline === input.draft.baseline &&
			snapshot.toolchainId === toolchainId &&
			equal(plan.profile, ctx.profile) &&
			equal(snapshot.plugins, publish.plugins) &&
			equal(snapshot.official, publish.official) &&
			plan.publishPackages.every((name) => publish.packages.includes(name)) &&
			(plan.scope !== 'full' || publish.allowFull === true) &&
			path.basename(sandbox.projectPath) === path.basename(ctx.scope.fairyPath) &&
			relative(project, sandbox.resourceRoot) === ctx.roots.resource &&
			(!ctx.roots.code || relative(project, sandbox.codeRoot) === ctx.roots.code),
	);
	disjoint(ctx.root, ctx.journalRoot, path.dirname(draftOrigin(input.draft).draft.projectPath), project);
	const entries = new Map<string, { entry: OutputEntry; bytes: Buffer }>();
	const { dev } = await directory(project);
	for (const file of verified.files) {
		const output = plan.outputs.find(
			(item) => item.root === file.root && item.path === file.path && item.role === file.role,
		);
		ensure(output && (output.package ? plan.publishPackages.includes(output.package) : output.role === 'shared'));
		const entry: OutputEntry = { ...file, ...(output.package && { package: output.package }) };
		const bytes = await readEntry(project, target(ctx, entry), dev);
		ensure(Buffer.isBuffer(bytes) && hash(bytes) === entry.digest);
		entries.set(key(entry), { entry, bytes });
	}
	return entries;
}

function normalized(bytes: Buffer) {
	const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	ensure(!/\r(?!\n)/.test(text) && !(text.includes('\r\n') && /(^|[^\r])\n/.test(text)), 'Mixed line endings.');
	return text.replaceAll('\r\n', '\n');
}
function generated(bytes: Buffer, live: Buffer) {
	if (!normalized(live).includes('\n')) return bytes;
	const crlf = live.includes('\r\n');
	const source = normalized(bytes);
	return Buffer.from(crlf ? source.replaceAll('\n', '\r\n') : source);
}
function current(input: Input) {
	const { draft, candidate, unedited } = input;
	const origin = draftOrigin(draft);
	if (candidate) ensure(isVerifiedOutput(candidate.verified, candidate.plan, draft.digest));
	if (unedited)
		ensure(
			isVerifiedOutput(
				unedited.verified,
				unedited.plan,
				digest({ baseline: draft.baseline, files: [...origin.source] }),
			),
		);
}

async function previousOwnership(ctx: Context, state: Awaited<ReturnType<typeof readJournal>>): Promise<Manifest> {
	const last = state.done.at(-1);
	return last ? (await readTransaction(ctx, last)).ownership : { packages: [], shared: false, files: [] };
}

function outputConflict(target: string): Blocker {
	return {
		code: 'output_conflict',
		target,
		candidates: [],
		next: 'Resolve ownership or choose a separate destination.',
	};
}

/** Reject known conflicts against the very bytes pinned for this run. This grants no first adoption. */
export async function ownedOutputConflicts(
	ctx: Context,
	state: Awaited<ReturnType<typeof readJournal>>,
	plan: PublishPlan,
	files: ReadonlyMap<string, string | null>,
) {
	const previous = await previousOwnership(ctx, state);
	const owned = new Map(previous.files.map((entry) => [key(entry), entry]));
	const blockers: Blocker[] = [];
	for (const output of plan.outputs) {
		if (!output.required) continue;
		const id = key(output);
		const prior = owned.get(id);
		if (prior && (!sameOwner(prior, output) || prior.digest !== files.get(target(ctx, prior))))
			blockers.push(outputConflict(id));
	}
	return blockers;
}

/** Advisory only. prepare() rechecks actual ownership against the journal under the commit lease. */
export async function needsUneditedPublication(ctx: Context, candidate: VerifiedPublication) {
	const state = await readJournal(ctx);
	ensure(!state.pending);
	const previous = await previousOwnership(ctx, state);
	return (
		candidate.plan.publishPackages.some((name) => !previous.packages.includes(name)) ||
		(!previous.shared && candidate.verified.files.some((file) => file.role === 'shared'))
	);
}

/** All paths and bytes come from host grants, the original draft and authenticated T3 jobs. */
async function prepare(input: Input) {
	const { host, draft, system, candidate, unedited } = input;
	current(input);
	const origin = draftOrigin(draft);
	const ctx = await context(host, system, Boolean(candidate));
	const state = await readJournal(ctx);
	ensure(!state.pending, 'Recovery required.');
	const previous = await previousOwnership(ctx, state);
	const project = path.dirname(origin.draft.projectPath);
	const { dev } = await directory(project);
	ensure(
		equal(origin.scope, ctx.scope) &&
			equal(origin.source, await inventory(ctx.root, path.basename(ctx.scope.fairyPath))) &&
			equal(origin.files, await inventory(project)),
	);
	const packages = candidate?.plan.publishPackages ?? [];
	const fresh = candidate
		? await publication(candidate, input, ctx, draft.digest)
		: new Map<string, { entry: OutputEntry; bytes: Buffer }>();
	const first = (entry: OutputEntry) =>
		entry.package ? !previous.packages.includes(entry.package) : !previous.shared;
	const adoption =
		packages.some((name) => !previous.packages.includes(name)) ||
		[...fresh.values()].some(({ entry }) => first(entry));
	ensure(!adoption || unedited, 'Verified unedited publication required.');
	const baseline = unedited
		? await publication(unedited, input, ctx, digest({ baseline: draft.baseline, files: [...origin.source] }))
		: new Map<string, { entry: OutputEntry; bytes: Buffer }>();
	if (unedited)
		ensure(equal(unedited.plan.publishPackages, packages) && unedited.plan.scope === candidate?.plan.scope);
	const owned = new Map(previous.files.map((entry) => [key(entry), entry]));
	const changes: ChangeSet = { changes: [], blockers: [] };
	const steps: Step[] = [];
	const targets = new Map<string, string | null>();
	const blobs = new Map<string, Buffer>();
	const paths = new Map<string, string>();
	function reserve(name: string) {
		const alias = canonical(name);
		ensure(!paths.has(alias) || paths.get(alias) === name);
		paths.set(alias, name);
	}
	async function change(
		root: string,
		name: string,
		role: string,
		dest: string,
		before: Buffer | null,
		after: Buffer | null,
	) {
		const old = fingerprint(before),
			next = fingerprint(after);
		if (old === next) return;
		for (const bytes of [before, after]) if (bytes) blobs.set(hash(bytes), bytes);
		changes.changes.push({
			root,
			path: name,
			role,
			kind: !before ? 'create' : !after ? 'delete' : 'replace',
			before: old,
			after: next,
		});
		const parts = dest.split('/');
		for (let i = 1; i < parts.length; i++) {
			const ancestor = parts.slice(0, i).join('/');
			reserve(ancestor);
			if (targets.has(ancestor)) continue;
			const entry = await readEntry(ctx.root, ancestor, ctx.dev);
			ensure(entry === null || entry === 'directory');
			targets.set(ancestor, entry);
			if (!entry) steps.push({ target: ancestor, before: null, after: 'directory' });
		}
		steps.push({ target: dest, before: old, after: next });
	}
	for (const [name, sum] of origin.files) {
		if (sum === 'directory' || origin.source.get(name) === sum) continue;
		ensure(
			!candidate || packages.includes(name.split('/')[1]),
			'Edited package is outside the verified publication.',
		);
		reserve(name);
		const before = await readEntry(ctx.root, name, ctx.dev);
		const after = await readEntry(project, name, dev);
		ensure(
			before !== 'directory' &&
				fingerprint(before) === (origin.source.get(name) ?? null) &&
				Buffer.isBuffer(after) &&
				hash(after) === sum,
		);
		await change('source', name, 'source', name, before, after);
	}
	const obsolete = (entry: OutputEntry) =>
		entry.package &&
		packages.includes(entry.package) &&
		host.obsolete?.some(
			(item) =>
				item.path === entry.path &&
				item.root === entry.root &&
				item.role === entry.role &&
				item.package === entry.package,
		);
	const entries = new Map([
		...owned,
		...[...baseline].map(([k, v]) => [k, v.entry] as const),
		...[...fresh].map(([k, v]) => [k, v.entry] as const),
	]);
	for (const entry of entries.values()) reserve(target(ctx, entry));
	for (const root of ['resource', 'code'])
		for (const [id, entry] of entries) {
			if (entry.root !== root) continue;
			const next = fresh.get(id);
			if (!next && !obsolete(entry)) continue;
			const dest = target(ctx, entry);
			try {
				const live = await readEntry(ctx.root, dest, ctx.dev);
				ensure(live !== 'directory');
				targets.set(dest, fingerprint(live));
				const prior = owned.get(id);
				if (prior) ensure(sameOwner(prior, entry) && prior.digest === fingerprint(live));
				else if (live) {
					const base = baseline.get(id);
					ensure(
						first(entry) &&
							base &&
							sameOwner(base.entry, entry) &&
							(root === 'code' ? normalized(live) === normalized(base.bytes) : live.equals(base.bytes)),
					);
					owned.set(id, { ...entry, digest: hash(live) });
				}
				if (!next && !live) continue;
				const bytes = next ? (root === 'code' && live ? generated(next.bytes, live) : next.bytes) : null;
				await change(root, entry.path, entry.role, dest, live, bytes);
			} catch {
				changes.blockers.push(outputConflict(id));
			}
		}
	const ownership: Ownership = { files: [...owned.values()] };
	for (const [id, { entry }] of fresh) {
		const dest = target(ctx, entry);
		const sum = steps.find((step) => step.target === dest)?.after ?? targets.get(dest);
		if (sum) owned.set(id, { ...entry, digest: sum });
	}
	for (const [id, entry] of owned) if (!fresh.has(id) && obsolete(entry)) owned.delete(id);
	const manifest: Manifest = !candidate
		? previous
		: {
				packages: [...new Set([...previous.packages, ...packages])].sort(),
				shared: previous.shared || [...fresh.values()].some(({ entry }) => !entry.package),
				files: [...owned.values()],
			};
	current(input);
	ensure(ctx.grant === grants(host));
	return {
		ctx,
		state,
		changes,
		ownership,
		manifest,
		steps,
		blobs,
		targets: [...targets],
		sources: [...origin.source],
		packages: [...packages],
	};
}

interface Binding {
	input: Input;
	prepared: Awaited<ReturnType<typeof prepare>>;
}
const baselines = new WeakMap<Ownership, Binding>();
const plans = new WeakMap<ChangeSet, Binding>();
export async function prepareNodeOwnership(
	draft: Draft,
	candidate: VerifiedPublication,
	host: CommitHost,
	unedited: VerifiedPublication | undefined,
	system: BackendFileSystem,
) {
	const copy = ({ plan, verified }: VerifiedPublication) => ({ plan: structuredClone(plan), verified });
	const input = { draft, candidate: copy(candidate), host, unedited: unedited && copy(unedited), system };
	const prepared = await prepare(input);
	const baseline = structuredClone(prepared.ownership);
	baselines.set(baseline, { input, prepared });
	return baseline;
}
/** Internal only: same source checks and journal, no output mutations or ownership changes. */
export async function planSourceCommit(draft: Draft, host: CommitHost, system: BackendFileSystem) {
	const input = { draft, host, system };
	const prepared = await prepare(input);
	const changes = structuredClone(prepared.changes);
	ensure(changes.changes.length && changes.changes.every((change) => change.root === 'source'));
	plans.set(changes, { input, prepared });
	return changes;
}
export function planCommit(draft: Draft, verified: Verification, baseline: Ownership): ChangeSet {
	const binding = baselines.get(baseline);
	ensure(
		binding &&
			draft === binding.input.draft &&
			binding.input.candidate &&
			verified === binding.input.candidate.verified &&
			equal(baseline, binding.prepared.ownership),
	);
	current(binding.input);
	const changes = structuredClone(binding.prepared.changes);
	plans.set(changes, binding);
	return changes;
}
export function checkPlanAuthority(changes: ChangeSet, host: CommitHost) {
	const binding = plans.get(changes);
	ensure(
		binding && host === binding.input.host && !changes.blockers.length && equal(changes, binding.prepared.changes),
	);
	ensure(binding.prepared.ctx.grant === grants(host));
	current(binding.input);
	return binding;
}
export async function recheckPlan(changes: ChangeSet, host: CommitHost) {
	const binding = checkPlanAuthority(changes, host);
	const checked = await prepare(binding.input);
	ensure(equal(checked, binding.prepared));
	const { id: draftId, baseline, digest } = binding.input.draft;
	return {
		...checked,
		draftId,
		baseline,
		digest,
		current: () => current(binding.input),
		async confirm() {
			// Staging can take time. Recheck both authenticated inventories, grant and raw inputs before the first intent.
			ensure(equal(checked, await prepare(binding.input)));
			checkPlanAuthority(changes, host);
		},
	};
}
