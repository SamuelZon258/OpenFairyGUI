import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { normalizeComparablePath } from '../path-policy.js';
import type { BackendFileSystem } from '../runtime.js';
import { hash, inventory } from './authoring-storage.js';
import {
	bootstrapRevision,
	encodeJournal,
	context,
	digest,
	directory,
	ensure,
	fingerprint,
	grants,
	readEntry,
	readJournal,
	readTransaction,
	uuid,
	type Context,
	type CommitHost,
	type Journal,
	type Pending,
	type RecoveryAction,
	type Reference,
	type Transaction,
} from './commit-storage.js';
import { type ChangeSet, checkPlanAuthority, recheckPlan } from './output-ownership.js';
import { SessionOperationQueue } from './session-operation-queue.js';

const queue = new SessionOperationQueue();
type Guard = () => void;
const outcomes = { commit: 'committed', rollback: 'rolledBack', undo: 'undone', redo: 'redone' } as const;
type InstalledOutcome = (typeof outcomes)[keyof typeof outcomes];
/** The operation rejected. A known outcome describes the installed head, not durability or successful release. */
export class CommitOutcomeError extends Error {
	releaseError?: unknown;
	recoveryError?: unknown;
	constructor(
		readonly id: string,
		readonly outcome: InstalledOutcome | 'unknown',
		cause: unknown,
		readonly unrecovered: string[] = [],
	) {
		super(
			outcome === 'unknown'
				? 'Recovery required. Retain the draft and private transaction directory.'
				: 'Operation failed; journal outcome installed.',
			{ cause },
		);
	}
}
export class CommitInterruptedError extends CommitOutcomeError {
	constructor(id: string, unrecovered: string[], cause: unknown) {
		super(id, 'unknown', cause, unrecovered);
	}
}
async function exclusive(
	host: CommitHost,
	id: string,
	action: 'commit' | RecoveryAction,
	work: (guard: Guard) => Promise<InstalledOutcome>,
) {
	ensure(uuid(id) && typeof host.acquireExclusive === 'function');
	const grant = grants(host);
	return queue.run(normalizeComparablePath(host.publish.projectRoot), async () => {
		const lease = await host.acquireExclusive(id, action);
		ensure(typeof lease?.release === 'function');
		let lost = false;
		function guard() {
			ensure(!lost);
			lost = true;
			ensure(lease.current() === true && grants(host) === grant, 'Exclusive commit authorization lost.');
			lost = false;
		}
		let outcome: InstalledOutcome | undefined;
		let primary: unknown;
		try {
			guard();
			outcome = await work(guard);
		} catch (error) {
			primary = error;
		}
		try {
			await lease.release();
		} catch (error) {
			const failure =
				primary instanceof CommitOutcomeError
					? primary
					: new CommitOutcomeError(id, outcome ?? 'unknown', outcome ? error : primary);
			failure.releaseError = error;
			throw failure;
		}
		if (!outcome) throw primary;
		return id;
	});
}
async function syncDirectory(dir: string) {
	// Node cannot open Windows directory handles for fsync. File handles are flushed on both platforms.
	if (process.platform === 'win32') return;
	const handle = await fs.open(dir, 'r');
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}
async function create(file: string, data: Buffer | string, guard: Guard) {
	guard();
	await fs.writeFile(file, data, { flag: 'wx', mode: 0o600, flush: true });
}
async function persist(ctx: Context, state: Journal, guard: Guard) {
	const bootstrap = state.revision ? undefined : await bootstrapRevision(ctx);
	state.revision = bootstrap ?? randomUUID();
	const temp = path.join(ctx.journalRoot, state.revision + '.tmp');
	if (bootstrap) {
		// A crash may have left complete bytes before the original flush. Discovery itself never writes.
		guard();
		const handle = await fs.open(temp, 'r+');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} else await create(temp, encodeJournal(state), guard);
	guard();
	await fs.rename(temp, path.join(ctx.journalRoot, 'state.json'));
	await syncDirectory(ctx.journalRoot);
}
async function stage(ctx: Context, tx: Transaction, blobs: Map<string, Buffer>, guard: Guard) {
	const dir = path.join(ctx.journalRoot, tx.id);
	guard();
	await fs.mkdir(dir, { mode: 0o700 });
	for (const [sum, bytes] of blobs) {
		ensure(hash(bytes) === sum);
		await create(path.join(dir, sum), bytes, guard);
	}
	const data = JSON.stringify(tx);
	await create(path.join(dir, 'transaction.json'), data, guard);
	await syncDirectory(dir);
	await syncDirectory(ctx.journalRoot);
	return { id: tx.id, digest: hash(data) };
}
async function blob(ctx: Context, id: string, sum: string) {
	ensure(uuid(id) && /^[a-f0-9]{64}$/.test(sum));
	const bytes = await readEntry(ctx.journalRoot, `${id}/${sum}`, ctx.dev);
	ensure(Buffer.isBuffer(bytes) && hash(bytes) === sum, 'Missing or stale backup.');
	return bytes;
}
async function validateBlobs(ctx: Context, tx: Transaction) {
	for (const step of tx.steps)
		for (const sum of [step.before, step.after]) if (sum && sum !== 'directory') await blob(ctx, tx.id, sum);
}
function forward(pending: Pending) {
	return (pending.action !== 'undo') !== pending.reverting;
}
async function actual(ctx: Context, target: string) {
	return fingerprint(await readEntry(ctx.root, target, ctx.dev));
}

/** Count is the installed prefix. Only the one intent durably recorded before a mutation can be ambiguous. */
async function reconcile(ctx: Context, tx: Transaction, pending: Pending, terminal = false) {
	const { steps } = tx;
	let { count } = pending;
	ensure(Number.isInteger(count) && count >= 0 && count <= steps.length);
	if (pending.inFlight) {
		const offset = forward(pending) ? count : count - 1;
		const step = steps[offset];
		ensure(step);
		const value = await actual(ctx, step.target);
		if (value === step.after) count = offset + 1;
		else if (value === step.before) count = offset;
	}
	const expected = new Map([...tx.sources, ...tx.targets]);
	for (const [index, step] of steps.entries()) expected.set(step.target, index < count ? step.after : step.before);
	const sources = await inventory(ctx.root, path.basename(ctx.scope.fairyPath));
	const conflicts = new Set<string>();
	for (const name of sources.keys()) if (!expected.has(name)) conflicts.add(name);
	for (const [name, sum] of expected) {
		const value = sources.get(name) ?? (await actual(ctx, name));
		if (value !== sum) conflicts.add(name);
	}
	for (const step of steps.slice(0, count))
		if (step.after === 'directory' && !conflicts.has(step.target)) {
			for (const item of await fs.readdir(path.join(ctx.root, step.target))) {
				const child = `${step.target}/${item}`;
				if (!expected.get(child)) conflicts.add(child);
			}
		}
	if (conflicts.size) {
		const cause = new Error('Conflicting live contents.');
		// With no pending action, count is the installed terminal head. Nothing is being
		// compensated; only differences from that head are unrecovered.
		if (terminal) throw new CommitInterruptedError(tx.id, [...conflicts].sort(), cause);
		throw await interrupted(ctx, tx, pending.action, cause, undefined, conflicts);
	}
	pending.count = count;
	pending.inFlight = false;
}
async function apply(ctx: Context, tx: Transaction, index: number, install: boolean, guard: Guard) {
	const step = tx.steps[index];
	const [from, to] = install ? [step.before, step.after] : [step.after, step.before];
	const file = path.join(ctx.root, step.target);
	let temp: string | undefined;
	if (to && to !== 'directory') {
		const name = `${tx.id}/${randomUUID()}.tmp`;
		temp = path.join(ctx.journalRoot, name);
		await create(temp, await blob(ctx, tx.id, to), guard);
		ensure(fingerprint(await readEntry(ctx.journalRoot, name, ctx.dev)) === to);
	}
	ensure((await actual(ctx, step.target)) === from);
	guard();
	if (temp) await fs.rename(temp, file);
	else if (to === 'directory') await fs.mkdir(file);
	else if (from === 'directory') await fs.rmdir(file);
	else await fs.unlink(file);
	await syncDirectory(path.dirname(file));
	ensure((await actual(ctx, step.target)) === to, 'Promotion readback failed.');
}
function finish(state: Journal, pending: Pending) {
	const { ref, action, reverting } = pending;
	if (!reverting) {
		if (action === 'commit') {
			state.done.push(ref);
			state.undone = [];
		}
		if (action === 'undo') {
			state.done.pop();
			state.undone.push(ref);
		}
		if (action === 'redo') {
			state.undone.pop();
			state.done.push(ref);
		}
	}
	state.last = { ref, action: reverting ? 'rollback' : action };
	delete state.pending;
}
async function replay(ctx: Context, state: Journal, tx: Transaction, guard: Guard, rollback = false) {
	const pending = state.pending!;
	await reconcile(ctx, tx, pending);
	if (rollback) pending.reverting = true;
	const install = forward(pending);
	const end = install ? tx.steps.length : 0;
	while (pending.count !== end) {
		const index = install ? pending.count : pending.count - 1;
		pending.inFlight = true;
		await persist(ctx, state, guard);
		await apply(ctx, tx, index, install, guard);
		pending.count += install ? 1 : -1;
		pending.inFlight = false;
	}
	await reconcile(ctx, tx, pending);
	finish(state, pending);
	const outcome = outcomes[state.last!.action];
	try {
		await persist(ctx, state, guard);
	} catch (error) {
		// A rejected sync does not imply the head rename failed. Only this exact revision proves installation.
		let head: Journal;
		try {
			head = await readJournal(ctx);
		} catch (readError) {
			throw await interrupted(ctx, tx, pending.action, error, readError);
		}
		if (equal(head, state)) throw new CommitOutcomeError(tx.id, outcome, error);
		if (!equal(head.pending?.ref, pending.ref)) throw await interrupted(ctx, tx, pending.action, error);
		throw error;
	}
	return outcome;
}
async function interrupted(
	ctx: Context,
	tx: Transaction,
	action: Pending['action'],
	cause: unknown,
	recoveryError?: unknown,
	names = new Set<string>(),
) {
	for (const failure of [cause, recoveryError])
		if (failure instanceof CommitInterruptedError) for (const name of failure.unrecovered) names.add(name);
	for (const step of tx.steps) {
		const expected = action === 'undo' ? step.after : step.before;
		if ((await actual(ctx, step.target).catch(() => undefined)) !== expected) names.add(step.target);
	}
	const failure = new CommitInterruptedError(tx.id, [...names].sort(), cause);
	failure.recoveryError = recoveryError;
	return failure;
}
async function run(ctx: Context, state: Journal, tx: Transaction, guard: Guard, current?: Guard) {
	const pending = state.pending!;
	try {
		return await replay(ctx, state, tx, () => {
			current?.();
			guard();
		});
	} catch (error) {
		if (error instanceof CommitOutcomeError) throw error;
		// A step's rename may have succeeded before the failure was reported.
		let restored: InstalledOutcome | undefined;
		try {
			guard();
			const stored = await readJournal(ctx);
			if (equal(stored.pending?.ref, pending.ref)) restored = await replay(ctx, stored, tx, guard, true);
		} catch (recoveryError) {
			if (recoveryError instanceof CommitOutcomeError && recoveryError.outcome !== 'unknown') {
				const failure = new CommitOutcomeError(tx.id, recoveryError.outcome, error);
				failure.recoveryError = recoveryError;
				throw failure;
			}
			throw await interrupted(ctx, tx, pending.action, error, recoveryError);
		}
		if (restored) throw new CommitOutcomeError(tx.id, restored, error);
		throw error;
	}
}
export async function commitChanges(changes: ChangeSet, host: CommitHost): Promise<string> {
	checkPlanAuthority(changes, host);
	const id = randomUUID();
	return exclusive(host, id, 'commit', async (guard) => {
		const {
			ctx,
			state,
			draftId,
			baseline,
			digest,
			packages,
			sources,
			targets,
			steps,
			manifest,
			blobs,
			current,
			confirm,
		} = await recheckPlan(changes, host);
		const tx: Transaction = {
			id,
			grant: ctx.grant,
			...(!packages.length && { sourceOnly: true as const }),
			draftId,
			baseline,
			digest,
			packages,
			sources,
			targets,
			steps,
			ownership: manifest,
		};
		if (!state.revision) await persist(ctx, state, guard);
		const ref = await stage(ctx, tx, blobs, guard);
		await validateBlobs(ctx, tx);
		ensure(equal(state, await readJournal(ctx)) && equal(tx, await readTransaction(ctx, ref)));
		await confirm();
		state.pending = { ref, action: 'commit', count: 0, inFlight: false, reverting: false };
		return run(ctx, state, tx, guard, current);
	});
}
function repeated(state: Journal, id: string, action: RecoveryAction) {
	return (
		state.last?.ref.id === id &&
		(state.last.action === action || (action === 'resume' && state.last.action !== 'rollback'))
	);
}
function select(state: Journal, id: string, action: RecoveryAction) {
	if (state.pending) {
		ensure(
			state.pending.ref.id === id &&
				(action === 'rollback' ||
					(!state.pending.reverting && (action === 'resume' || action === state.pending.action))),
		);
		return state.pending.ref;
	}
	let ref: Reference | undefined;
	if (repeated(state, id, action)) ref = state.last!.ref;
	else if (action === 'undo') ref = state.done.at(-1);
	else if (action === 'redo') ref = state.undone.at(-1);
	ensure(ref?.id === id, 'Not the current transaction.');
	return ref;
}
export async function pendingNodeCommit(host: CommitHost, system: BackendFileSystem) {
	const ctx = await context(host, system, false);
	const { pending } = await readJournal(ctx);
	if (!pending) return;
	ensure(uuid(pending.ref.id));
	return pending.ref.id;
}
export async function recoverNode(id: string, action: RecoveryAction, host: CommitHost, system: BackendFileSystem) {
	ensure(['resume', 'rollback', 'undo', 'redo'].includes(action));
	await exclusive(host, id, action, async (guard) => {
		const ctx = await context(host, system, false);
		const state = await readJournal(ctx);
		const ref = select(state, id, action);
		const tx = await readTransaction(ctx, ref);
		ensure(tx.grant === ctx.grant);
		if (!tx.sourceOnly) ensure(equal(ctx, await context(host, system)));
		if (state.pending) {
			const pendingAction = state.pending.action;
			try {
				await validateBlobs(ctx, tx);
				if (action === 'rollback') return await replay(ctx, state, tx, guard, true);
				if (pendingAction === 'commit') {
					ensure(uuid(tx.draftId));
					const project = path.join(ctx.scope.privateRoot, tx.draftId, 'project');
					await directory(project);
					const files = await inventory(project);
					ensure(digest({ baseline: tx.baseline, files: [...files] }) === tx.digest, 'Stale draft.');
				}
			} catch (error) {
				if (error instanceof CommitOutcomeError) throw error;
				throw await interrupted(ctx, tx, pendingAction, error);
			}
			return run(ctx, state, tx, guard);
		}
		await validateBlobs(ctx, tx);
		if (repeated(state, id, action)) {
			const count = state.done.at(-1)?.id === id ? tx.steps.length : 0;
			await reconcile(ctx, tx, { ref, action: 'commit', count, inFlight: false, reverting: false }, true);
			return outcomes[state.last!.action];
		}
		ensure(action === 'undo' || action === 'redo');
		state.pending = {
			ref,
			action,
			count: action === 'undo' ? tx.steps.length : 0,
			inFlight: false,
			reverting: false,
		};
		return run(ctx, state, tx, guard);
	});
}
