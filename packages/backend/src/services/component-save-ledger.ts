import {
	normalizeUamProject,
	type UamComponentSelector,
	type UamProject,
	type UamTransactionOperation,
} from '@openfairygui/core/uam';
import type { BackendSessionState } from './context.js';

export interface ComponentSaveLedger {
	readonly pending: Map<string, Set<string>>;
	accountedRevision: number;
	lastSavedRevision: number;
	blocked: boolean;
}

/** Only a trusted clean baseline can start a new ledger. */
export function createComponentSaveLedger(revision: number): ComponentSaveLedger {
	return {
		pending: new Map(),
		accountedRevision: revision,
		lastSavedRevision: revision,
		blocked: !Number.isSafeInteger(revision) || revision < 0,
	};
}

function unbranched(project: UamProject): boolean {
	return (
		project.branches.length === 0 &&
		project.packages.every(
			(pkg) =>
				pkg.branchNames.length === 0 &&
				pkg.folders.every((folder) => folder.branch === '') &&
				pkg.resources.every((resource) => resource.branch === '' && resource.branchItemIds.length === 0),
		)
	);
}

function uniqueById<T extends { id: string }>(items: T[], id: string): T | undefined {
	if (typeof id !== 'string' || !id.trim()) return undefined;
	const matches = items.filter((item) => item.id === id);
	return matches.length === 1 ? matches[0] : undefined;
}

function component(project: UamProject, selector: UamComponentSelector) {
	const pkg = uniqueById(project.packages, selector.packageId);
	const resource = pkg && uniqueById(pkg.resources, selector.componentResourceId);
	return resource?.kind === 'component' ? resource.component : undefined;
}

/** Compare UAM data, including hydrated bytes and optional fields that JSON would discard. */
function sameData(expected: unknown, actual: unknown): boolean {
	if (Object.is(expected, actual)) return true;
	if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
	if (expected instanceof Uint8Array) {
		if (!(actual instanceof Uint8Array) || expected.length !== actual.length) return false;
		for (let i = 0; i < expected.length; i++) if (expected[i] !== actual[i]) return false;
		return true;
	}
	const prototype = Object.getPrototypeOf(expected);
	if (prototype !== Object.getPrototypeOf(actual) || (prototype !== Object.prototype && !Array.isArray(expected)))
		return false;
	const keys = Reflect.ownKeys(expected);
	return (
		keys.length === Reflect.ownKeys(actual).length &&
		keys.every(
			(key) => Object.hasOwn(actual, key) && sameData(Reflect.get(expected, key), Reflect.get(actual, key)),
		)
	);
}

function verifiedTextBatch(
	before: UamProject,
	after: UamProject,
	operations: readonly UamTransactionOperation[],
): operations is readonly Extract<UamTransactionOperation, { kind: 'setDisplayNodeProps' }>[] {
	if (!operations.length || !unbranched(before) || !operations.every((op) => op.kind === 'setDisplayNodeProps'))
		return false;
	// Core normalizes the lifted project before applying operations, including local resource references.
	const expected = normalizeUamProject(before);
	for (const { selector, props } of operations) {
		if (Reflect.ownKeys(props).length !== 1 || !Object.hasOwn(props, 'text') || typeof props.text !== 'string')
			return false;
		const model = component(expected, selector);
		const node = model && uniqueById(model.displayList, selector.displayNodeId);
		if (node?.kind !== 'text' || typeof node.text !== 'string') return false;
		if (node.text !== props.text && (node.text.includes('ui://') || props.text.includes('ui://'))) return false;
		node.text = props.text;
	}
	return sameData(expected, after);
}

/** Called synchronously for successful applies only. Uncertainty disables selective save, never apply. */
export function recordComponentSaveApply(
	ledger: ComponentSaveLedger,
	before: UamProject,
	after: UamProject,
	operations: readonly UamTransactionOperation[],
	revision: number,
): void {
	if (ledger.blocked) return;
	ledger.blocked = true;
	if (!Number.isSafeInteger(revision) || revision !== ledger.accountedRevision + 1) return;
	try {
		if (!verifiedTextBatch(before, after, operations)) return;
		for (const { selector } of operations) {
			const { packageId, componentResourceId } = selector;
			const pending = ledger.pending.get(packageId) ?? new Set<string>();
			pending.add(componentResourceId);
			ledger.pending.set(packageId, pending);
		}
		ledger.accountedRevision = revision;
		ledger.blocked = false;
	} catch {
		// An unclassifiable successful transaction still belongs to the ordinary full-save path.
	}
}

export function canSaveComponent(
	ledger: ComponentSaveLedger | undefined,
	session: Pick<BackendSessionState, 'project' | 'revision' | 'lastSavedRevision' | 'dirty'>,
	selector: UamComponentSelector,
): boolean {
	if (!ledger || ledger.blocked) return false;
	const hasPending = ledger.pending.size > 0;
	return (
		ledger.accountedRevision === session.revision &&
		ledger.lastSavedRevision === session.lastSavedRevision &&
		session.dirty === hasPending &&
		unbranched(session.project) &&
		!!component(session.project, selector)
	);
}

export function isComponentPending(ledger: ComponentSaveLedger, selector: UamComponentSelector): boolean {
	return ledger.pending.get(selector.packageId)?.has(selector.componentResourceId) ?? false;
}

/** Call only after confirmed replacement. Returns whether the session must remain dirty. */
export function commitComponentSave(ledger: ComponentSaveLedger, selector: UamComponentSelector): boolean {
	if (ledger.blocked) return true;
	const pending = ledger.pending.get(selector.packageId);
	pending?.delete(selector.componentResourceId);
	if (pending?.size === 0) ledger.pending.delete(selector.packageId);
	if (ledger.pending.size > 0) return true;
	ledger.lastSavedRevision = ledger.accountedRevision;
	return false;
}
