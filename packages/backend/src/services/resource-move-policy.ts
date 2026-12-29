import {
	isResourceMove,
	projectSourceFiles,
	describeResourceMoves,
	type UamProject,
	type UamTransactionOperation,
} from '@openfairygui/core/uam';
import { validateProject } from '@openfairygui/functions';
import type { BackendFileSystem, BackendRuntimeOptions, ResourceMoveBlockedError } from '../runtime/contracts.js';
import type { BackendSessionState } from './context.js';

type Check =
	| { phase: 'preflight' | 'apply'; operations: UamTransactionOperation[]; project: UamProject }
	| { phase: 'save' | 'materialize'; fileSystem: BackendFileSystem; fairyPath: string; expectedRevision?: number };

/** Called inside the session queue. A planning result is never evidence of host authorization. */
export async function checkResourceMoves(
	policy: Pick<BackendRuntimeOptions, 'verifyResourceMove' | 'isolatedScratchFileSystem'>,
	session: BackendSessionState,
	check: Check,
): Promise<ResourceMoveBlockedError | null> {
	const editing = 'operations' in check;
	const batch = editing ? check.operations : [];

	const fileSystem = editing ? session.fileSystem : check.fileSystem;
	const operations = [...(session.resourceMoves ?? []), ...batch];
	const blocked = (message: string): ResourceMoveBlockedError => ({
		code: 'resource_move_blocked',
		sessionId: session.sessionId,
		message,
	});
	const moving = operations.some(isResourceMove);
	if (moving && (session.uamFidelity !== 'full' || !session.readComplete))
		return blocked('A complete, lossless project is required for resource moves.');
	if (
		fileSystem &&
		fileSystem === policy.isolatedScratchFileSystem &&
		!operations.some((op) => op.kind === 'relocateResource')
	)
		return null;
	const changes = editing
		? projectMembershipChanges(session, batch, check.project)
		: session.resourceMembershipChanges;
	if (changes)
		for (const [id, packages] of changes) {
			if (new Set(packages.values()).size > 1)
				return blocked(
					`Removing and introducing ${id} across packages requires a guarded move, not delete and add.`,
				);
		}
	if (!moving) return null;
	if (!editing && check.expectedRevision !== session.revision)
		return blocked('Resource moves require the expected write revision.');
	if (!policy.verifyResourceMove || (fileSystem && !fileSystem.runProjectWriteTransaction))
		return blocked('A host verifier and transactional storage are required for resource moves.');
	const project = editing ? check.project : session.project;
	try {
		if (batch.some(isResourceMove)) {
			if (!batch.every(isResourceMove)) return blocked('Move resources in a dedicated transaction.');
			// Core already projected relocation batches. Check legacy moves against the same strict graph.
			if (!batch.some((op) => op.kind === 'relocateResource')) describeResourceMoves(session.project, batch);
		} else {
			// Subsequent edits or a scratch export must still have a provable final graph.
			describeResourceMoves(project, []);
		}
		const validation = validateProject(project, {
			readDiagnostics: session.readDiagnostics,
			complete: session.readComplete,
			validateSources: true,
		});
		if (!validation.complete || validation.status !== 'valid')
			return blocked('Resource moves require complete, valid project and source validation.');
		const status = await policy.verifyResourceMove({
			sessionId: session.sessionId,
			revision: session.revision,
			phase: check.phase,
			fileSystem,
			fairyPath: editing ? session.fairyPath : check.fairyPath,
			...structuredClone({ project, operations }),
		});
		if (status === 'clear') return null;
	} catch {
		return blocked('Resource move verification failed.');
	}
	return blocked('External resource references were not verified clear.');
}

/** Track net changes to real (package,id) memberships, not mere ID coincidences. */
export function projectMembershipChanges(
	session: BackendSessionState,
	batch: UamTransactionOperation[],
	next: UamProject,
) {
	if (
		!batch.some(
			(op) =>
				op.kind === 'addResource' ||
				op.kind === 'removeResource' ||
				op.kind === 'addComponent' ||
				op.kind === 'removeComponent' ||
				op.kind === 'addPackage' ||
				op.kind === 'removePackage',
		)
	)
		return session.resourceMembershipChanges;
	const changes = structuredClone(
		session.resourceMembershipChanges ?? new Map<string, Map<string, 'added' | 'removed'>>(),
	);
	function record(from: UamProject, to: UamProject, change: 'added' | 'removed') {
		for (const pkg of from.packages) {
			const ids = new Set(to.packages.find((other) => other.id === pkg.id)?.resources.map((r) => r.id));
			for (const resource of pkg.resources) {
				if (ids.has(resource.id)) continue;
				const entries = changes.get(resource.id) ?? new Map();
				if (entries.has(pkg.id)) entries.delete(pkg.id);
				else entries.set(pkg.id, change);
				if (entries.size) changes.set(resource.id, entries);
				else changes.delete(resource.id);
			}
		}
	}
	record(session.project, next, 'removed');
	record(next, session.project, 'added');
	return changes;
}

export function moveDestinations(
	policy: Pick<BackendRuntimeOptions, 'isolatedScratchFileSystem'>,
	session: BackendSessionState,
	fileSystem: BackendFileSystem,
	fairyPath: string,
) {
	if (
		!session.resourceMoves?.length ||
		(fileSystem === policy.isolatedScratchFileSystem &&
			!session.resourceMoves.some((op) => op.kind === 'relocateResource'))
	)
		return undefined;
	const previous =
		fileSystem === session.fileSystem && fairyPath === session.fairyPath ? session.savedResourceFiles : undefined;
	const current = projectSourceFiles(session.project);
	const targets = [];
	for (const op of session.resourceMoves) {
		const key =
			op.kind === 'moveComponent'
				? `${op.toPackageId}/${op.selector.componentResourceId}`
				: `${op.kind === 'moveResource' ? op.selector.packageId : op.destination.packageId}/${op.selector.resourceId}`;
		const target = current.get(key);
		if (!target) continue;
		const saved = previous?.get(key);
		if (
			!saved ||
			saved.branch !== target.branch ||
			saved.packageName !== target.packageName ||
			saved.fileName !== target.fileName ||
			saved.path !== target.path
		)
			targets.push(target);
	}
	return targets;
}
