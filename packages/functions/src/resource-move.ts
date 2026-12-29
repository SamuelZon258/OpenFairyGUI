import {
	applyUamTransaction,
	describeResourceMoves,
	type UamProject,
	type UamResourceSelector,
	type UamTransactionOperation,
} from '@openfairygui/core/uam';
import { validateProject } from './validate.js';

export interface MoveRequest {
	source: UamResourceSelector;
	destination: { packageId: string; path: string };
	external: 'clear' | 'unknown' | 'referenced';
}

export interface MovePlan {
	operations: UamTransactionOperation[];
	references: string[];
	blockers: string[];
}

/** Pure preview. The caller supplies a host finding, not authority to persist the returned operations. */
export function planResourceMove(project: UamProject, request: MoveRequest): MovePlan {
	const { source: selector, destination, external } = structuredClone(request);
	const blockers: string[] = [];
	const references: string[] = [];
	if (external !== 'clear') blockers.push('External references must be independently verified as clear.');
	try {
		const target = project.packages.find((pkg) => pkg.id === destination.packageId);
		const resource = project.packages
			.find((pkg) => pkg.id === selector.packageId)
			?.resources.find((r) => r.id === selector.resourceId);
		const move =
			selector.packageId === destination.packageId
				? { kind: 'moveResource' as const, selector, toPath: destination.path }
				: { kind: 'relocateResource' as const, selector, destination };
		references.push(...describeResourceMoves(project, [move]));
		const operation =
			move.kind === 'relocateResource' &&
			target &&
			resource?.kind === 'component' &&
			resource.path === destination.path &&
			references.length === 1 &&
			!resource.component.displayList.some((node) => 'resource' in node || 'packageId' in node)
				? {
						kind: 'moveComponent' as const,
						selector: { packageId: selector.packageId, componentResourceId: selector.resourceId },
						toPackageId: target.id,
						toIndex: target.resources.length,
					}
				: move;
		const result = applyUamTransaction(project, [operation]);
		const validation = validateProject(result, { validateSources: true });
		if (validation.status !== 'valid' || !validation.complete)
			blockers.push(
				'The projected project must be valid and complete.',
				...validation.diagnostics.map((item) => item.message),
			);
		if (!blockers.length) return { operations: [operation], references, blockers };
	} catch (error) {
		blockers.push(error instanceof Error ? error.message : String(error));
	}
	return { operations: [], references, blockers };
}
