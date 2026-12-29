import type { ProjectSourceFile } from '@openfairygui/core/project-io';
import {
	captureProjectSources,
	isResourceMove,
	type ProjectSourceSnapshot,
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
	if (session.unprovenScratchMoves) return blocked('Original scratch move bindings cannot be proven for export.');
	const changes = editing
		? projectMembershipChanges(session, batch, check.project)
		: session.resourceMembershipChanges;
	if (changes?.disguisedMove)
		return blocked(
			`Restoring ${changes.disguisedMove} at another location requires a guarded move, not delete and add.`,
		);
	if (changes)
		for (const [id, packages] of changes.counts) {
			if (new Set(Array.from(packages.values(), Math.sign)).size > 1)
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
		const moveBatch = batch.some(isResourceMove);
		if (moveBatch) {
			if (!batch.every(isResourceMove)) return blocked('Move resources in a dedicated transaction.');
			// Core already projected relocation batches. Check legacy moves against the same strict graph.
			if (!batch.some((op) => op.kind === 'relocateResource')) describeResourceMoves(session.project, batch);
		}
		if (!moveBatch || session.imageTransferPackageIds?.size) {
			// Recheck current font bytes and owners, even when another move batch touched different packages.
			describeResourceMoves(project, [], session.imageTransferPackageIds);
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

/** Scratch may run legacy compound edits. Never infer their original bindings from a later graph. */
export function isUnprovenScratchMove(project: UamProject, batch: UamTransactionOperation[]): boolean {
	if (!batch.every(isResourceMove)) return true;
	if (batch.some((op) => op.kind === 'relocateResource')) return false;
	try {
		describeResourceMoves(project, batch);
		return false;
	} catch {
		return true;
	}
}

/** Signed counts preserve independent deletions even when approved transfers reuse a vacant slot. */
export function projectMembershipChanges(
	session: BackendSessionState,
	batch: UamTransactionOperation[],
	next: UamProject,
) {
	const transfers = batch.filter((op) => op.kind === 'moveComponent' || op.kind === 'relocateResource');
	const edited = batch.some(
		(op) =>
			op.kind === 'addResource' ||
			op.kind === 'removeResource' ||
			op.kind === 'addComponent' ||
			op.kind === 'removeComponent' ||
			op.kind === 'addPackage' ||
			op.kind === 'removePackage',
	);
	if (!edited && (!transfers.length || !session.resourceMembershipChanges?.counts.size))
		return session.resourceMembershipChanges;
	const history: NonNullable<BackendSessionState['resourceMembershipChanges']> = structuredClone(
		session.resourceMembershipChanges ?? { counts: new Map(), removedLocations: new Map() },
	);
	const changes = history.counts;
	function record(id: string, packageId: string, delta: number) {
		const entries = changes.get(id) ?? new Map<string, number>();
		const count = (entries.get(packageId) ?? 0) + delta;
		if (count) entries.set(packageId, count);
		else entries.delete(packageId);
		if (entries.size) changes.set(id, entries);
		else changes.delete(id);
	}
	// A newly added membership follows its approved transfer. Moving an original does not undo an earlier removal.
	for (const op of transfers) {
		const id = op.kind === 'moveComponent' ? op.selector.componentResourceId : op.selector.resourceId;
		const destination = op.kind === 'moveComponent' ? op.toPackageId : op.destination.packageId;
		if ((changes.get(id)?.get(op.selector.packageId) ?? 0) > 0) {
			record(id, op.selector.packageId, -1);
			record(id, destination, 1);
		}
	}
	function difference(from: UamProject, to: UamProject, delta: number) {
		for (const pkg of from.packages) {
			const ids = new Set(to.packages.find((other) => other.id === pkg.id)?.resources.map((r) => r.id));
			for (const resource of pkg.resources) if (!ids.has(resource.id)) record(resource.id, pkg.id, delta);
		}
	}
	if (edited) {
		// Net membership is unchanged for a remove/add pair. Retain the removed location
		// across revisions (including saves), and consume it only on exact restoration.
		const before = captureProjectSources(session.project).files;
		const after = captureProjectSources(next).files;
		const location = (file: ProjectSourceFile) =>
			JSON.stringify([file.packageName, file.branch, file.path, file.fileName]);
		const remember = (packageId: string, id: string) => {
			const key = `${packageId}/${id}`;
			const source = before.get(key);
			if (source) history.removedLocations.set(key, location(source));
		};
		for (const op of batch) {
			if (op.kind === 'removeResource') remember(op.selector.packageId, op.selector.resourceId);
			if (op.kind === 'removeComponent') remember(op.selector.packageId, op.selector.componentResourceId);
			if (op.kind === 'removePackage') {
				const pkg = session.project.packages.find((item) => item.id === op.selector.packageId);
				for (const resource of pkg?.resources ?? []) remember(op.selector.packageId, resource.id);
			}
		}
		const restore = (packageId: string, id: string) => {
			const key = `${packageId}/${id}`;
			const target = after.get(key);
			const previous = history.removedLocations.get(key);
			if (!previous || !target) return;
			if (location(target) !== previous) history.disguisedMove = key;
			else history.removedLocations.delete(key);
		};
		for (const op of batch) {
			if (op.kind === 'addResource') restore(op.selector.packageId, op.resource.id);
			if (op.kind === 'addComponent') restore(op.selector.packageId, op.component.id);
			if (op.kind === 'addPackage')
				for (const resource of op.package.resources) restore(op.package.id, resource.id);
		}
		difference(session.project, next, -1);
		difference(next, session.project, 1);
	}
	return history;
}

export function moveDestinations(
	policy: Pick<BackendRuntimeOptions, 'isolatedScratchFileSystem'>,
	session: BackendSessionState,
	fileSystem: BackendFileSystem,
	previous: ProjectSourceSnapshot['files'] | undefined,
	current: ProjectSourceSnapshot['files'],
) {
	if (
		!session.resourceMoves?.length ||
		(fileSystem === policy.isolatedScratchFileSystem &&
			!session.resourceMoves.some((op) => op.kind === 'relocateResource'))
	)
		return undefined;
	const targets = new Set<ProjectSourceFile>();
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
			targets.add(target);
	}
	return [...targets];
}
