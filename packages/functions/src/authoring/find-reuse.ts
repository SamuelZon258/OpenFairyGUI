import type { ButtonMode } from '@openfairygui/core';
import type { IndexedResource, IndexKey, ProjectIndex, ResourceIdentity, ReuseCapability } from './index-project.js';
import { array, record, tuple } from './types.js';

export interface ReuseQuery {
	targetPackageId: string;
	purpose: IndexedResource['kind'];
	name?: string;
	required?: readonly ReuseCapability[];
	size?: readonly [number, number];
	buttonMode?: ButtonMode;
	offset?: number;
	limit?: number;
}

export interface Candidate extends Omit<IndexedResource, 'consumers' | 'dependencies' | 'packageDependencies'> {
	key: IndexKey;
	referenceCount: number;
	dependencyCount: number;
	usable: boolean;
	ambiguous: boolean;
	shared: boolean;
	reasons: string[];
	/** A lazy lookup key only, never image data, a file path or a grant. */
	thumbnail?: { key: IndexKey; identity: ResourceIdentity };
}

// Adding an edge from the target to any existing transitive consumer would close a package cycle.
function consumingPackages(index: ProjectIndex, targetPackageId: string) {
	const parents = new Map<string, Set<string>>();
	for (const { identity, packageDependencies } of index.resources)
		for (const dependency of packageDependencies) {
			const users = parents.get(dependency) ?? new Set<string>();
			users.add(identity.packageId);
			parents.set(dependency, users);
		}
	const consumers = new Set([targetPackageId]);
	for (const id of consumers) for (const parent of parents.get(id) ?? []) consumers.add(parent);
	return consumers;
}

function stringList(value: unknown): boolean {
	return array(value) && value.every((item) => typeof item === 'string');
}

/** Rank within a purpose; unavailable alternatives remain explainable, not silently interchangeable. */
export function findReuse(index: ProjectIndex, query: ReuseQuery): Candidate[] {
	if (!record(query, ['targetPackageId', 'purpose', 'name', 'required', 'size', 'buttonMode', 'limit', 'offset']))
		return [];
	const { targetPackageId, purpose, name, required = [], size, buttonMode, limit = 5, offset = 0 } = query;
	if (
		!index.packageIds.includes(targetPackageId) ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		!stringList(required) ||
		(size !== undefined && !tuple(size, 2))
	)
		return [];
	const capabilities = new Set(required);
	const consumersOfTarget = consumingPackages(index, targetPackageId);
	const matches: Candidate[] = [];
	const names = new Map<string, number>();
	for (const { consumers, dependencies, packageDependencies: _, ...resource } of index.resources) {
		if (resource.kind !== purpose || (name !== undefined && resource.name !== name)) continue;
		const local = resource.identity.packageId === targetPackageId;
		const restrictions = [...resource.restrictions];
		const reasons: string[] = [purpose];
		if (name !== undefined) reasons.push('exact_name');
		if (!local && !resource.crossPackage)
			restrictions.push(resource.exported ? 'branch_not_exported' : 'not_exported');
		else reasons.push(local ? 'local' : 'exported');
		// A target package does not prove the owner branch. newPanel creates a base component.
		if (
			!local &&
			purpose === 'image' &&
			resource.identity.branch &&
			resource.referenceId === resource.identity.resourceId
		)
			restrictions.push('owner_branch_unverified');
		if (!local && consumersOfTarget.has(resource.identity.packageId)) restrictions.push('package_cycle');
		for (const capability of capabilities) {
			if (resource.capabilities.includes(capability)) reasons.push(capability);
			else restrictions.push(`missing:${capability}`);
		}
		if (size) {
			if (size[0] !== resource.size?.[0] || size[1] !== resource.size?.[1]) restrictions.push('size_mismatch');
			else reasons.push('exact_size');
		}
		if (buttonMode !== undefined) {
			if (resource.buttonMode !== buttonMode) restrictions.push('button_mode_mismatch');
			else reasons.push('button_mode');
		}
		const referenceCount = consumers.length + resource.settingsReferenceCount;
		const candidate: Candidate = {
			...resource,
			key: index.key,
			referenceCount,
			dependencyCount: dependencies.length,
			shared: resource.exported || resource.referenceId !== resource.identity.resourceId || referenceCount > 0,
			usable: !restrictions.length,
			ambiguous: false,
			reasons,
			restrictions,
		};
		if (purpose === 'image') candidate.thumbnail = { key: index.key, identity: resource.identity };
		matches.push(candidate);
		names.set(resource.name, (names.get(resource.name) ?? 0) + 1);
	}
	// Index entries are in exact identity order, the final tie-breaker independent of traversal order.
	matches.sort(
		(a, b) =>
			Number(b.usable) - Number(a.usable) ||
			Number(b.identity.packageId === targetPackageId) - Number(a.identity.packageId === targetPackageId) ||
			b.referenceCount - a.referenceCount,
	);
	const page = matches.slice(offset, offset + Math.min(limit, 5));
	for (const candidate of page) candidate.ambiguous = names.get(candidate.name)! > 1;
	return structuredClone(page);
}
