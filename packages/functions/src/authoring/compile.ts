import {
	UAM_SUPPORTED_TRANSACTION_SCOPE,
	type UamComponentResource,
	type UamComponentSelector,
	type UamProject,
	type UamDisplayNode,
} from '@openfairygui/core/uam';
import { blocker, resolveLocalNode, resolveResource, finishBehaviors, type ResourceMatch } from './resolve.js';
import { appendStates } from './states.js';
import { appendTransitions } from './transitions.js';
import {
	record,
	name,
	tuple,
	array,
	type AuthorRequest,
	type Blocker,
	type Child,
	type EditPlan,
	type Patch,
} from './types.js';

function validChild(child: Child): boolean {
	if (
		!record(child, ['name', 'kind', 'resource', 'repeat', 'layout']) ||
		!name(child.name) ||
		/^[#@]/.test(child.name) ||
		!UAM_SUPPORTED_TRANSACTION_SCOPE.nodeKinds.includes(child.kind)
	)
		return false;
	if ('resource' in child && !name(child.resource)) return false;
	if (!('layout' in child)) return true;
	const layout = child.layout;
	return (
		record(layout, ['mode', 'axis', 'anchor', 'gap']) &&
		['fixed', 'responsive'].includes(layout.mode) &&
		['row', 'column'].includes(layout.axis) &&
		['start', 'center', 'end'].includes(layout.anchor) &&
		Number.isFinite(layout.gap)
	);
}

function validProperty(key: string, value: unknown): boolean {
	switch (key) {
		case 'visible':
		case 'touchable':
		case 'grayed':
			return typeof value === 'boolean';
		case 'text':
		case 'color':
			return typeof value === 'string';
		case 'alpha':
		case 'rotation':
			return Number.isFinite(value);
		case 'position':
			return record(value, ['x', 'y']) && Number.isFinite(value.x) && Number.isFinite(value.y);
		case 'size':
			return record(value, ['width', 'height']) && Number.isFinite(value.width) && Number.isFinite(value.height);
		default:
			return false;
	}
}

function validPatch(patch: Patch): boolean {
	if (!record(patch) || !name(patch.target)) return false;
	const keys = (...extra: string[]) => record(patch, ['kind', 'target', ...extra]);
	switch (patch.kind) {
		case 'set':
			return (
				keys('props') &&
				record(patch.props) &&
				Object.keys(patch.props).length > 0 &&
				Object.entries(patch.props).every(([k, v]) => validProperty(k, v))
			);
		case 'insert':
		case 'replace':
			return keys('child');
		case 'delete':
			return keys();
		case 'reorder':
			return keys('toIndex') && Number.isSafeInteger(patch.toIndex) && patch.toIndex >= 0;
		case 'scale9':
			return (
				keys('scope', 'insets', 'tiles') &&
				(!('scope' in patch) || patch.scope === 'instance' || patch.scope === 'resource') &&
				tuple(patch.insets, 4) &&
				array(patch.tiles) &&
				patch.tiles.every(name)
			);
		default:
			return false;
	}
}

// Resolve source and insertion dependencies in postorder without recursing on user data.
function orderChildren(
	children: Iterable<Child>,
	sources: Map<Child, Child>,
	anchors: Map<Child, Child>,
	blockers: Blocker[],
) {
	const ordered = new Set<Child>();
	const active = new Set<Child>();
	for (const child of children) {
		if (ordered.has(child)) continue;
		const stack = [child];
		while (stack.length) {
			const current = stack.at(-1)!;
			active.add(current);
			const next = [sources.get(current), anchors.get(current)].find((item) => item && !ordered.has(item));
			if (next && !active.has(next)) {
				stack.push(next);
				continue;
			}
			if (next) blockers.push(blocker('cycle', next.name, 'Break the alias or insertion cycle.'));
			active.delete(current);
			ordered.add(current);
			stack.pop();
		}
	}
	return ordered;
}

// A component cannot be inserted into itself or any of its descendants.
function componentDependencies(project: UamProject, scope: UamComponentSelector) {
	const parents = new Map<string, string[]>();
	const ambiguous = new Map<string, Blocker>();
	const key = (pkg: string, id: string) => JSON.stringify([pkg, id]);
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			const parent = key(pkg.id, resource.id);
			for (const node of resource.component.displayList) {
				let child: string;
				if (node.kind === 'component') child = key(node.resource.packageId || pkg.id, node.resource.resourceId);
				else if ('src' in node && 'packageId' in node) child = key(node.packageId || pkg.id, node.src);
				else if ((node.kind === 'loader' || node.kind === 'loader3D') && node.url.startsWith('ui://')) {
					const result = resolveResource(project, node.url);
					if ('code' in result) {
						if (result.code === 'ambiguous') ambiguous.set(parent, result);
						continue;
					}
					if (result.resource.kind !== 'component') continue;
					child = key(result.pkg.id, result.resource.id);
				} else continue;
				const list = parents.get(child) ?? [];
				list.push(parent);
				parents.set(child, list);
			}
		}
	}
	const ancestors = new Set([key(scope.packageId, scope.componentResourceId)]);
	for (const id of ancestors) for (const parent of parents.get(id) ?? []) ancestors.add(parent);
	// An unrelated Loader must not block the batch. Propagate uncertainty only to its consumers.
	for (const [id, issue] of ambiguous) {
		for (const parent of parents.get(id) ?? []) if (!ambiguous.has(parent)) ambiguous.set(parent, issue);
	}
	return (asset: ResourceMatch, ref: string) => {
		const id = key(asset.pkg.id, asset.resource.id);
		return ancestors.has(id)
			? blocker('cycle', ref, 'Do not embed the panel or one of its ancestors.')
			: ambiguous.get(id);
	};
}

function resolveAssets(
	project: UamProject,
	children: Iterable<Child>,
	sources: Map<Child, Child>,
	scope: UamComponentSelector | undefined,
	destinationPackageId: string | undefined,
	blockers: Blocker[],
) {
	const resolved = new Map<Child, ResourceMatch>();
	const required = new Set(sources.values());
	let checkDependency: ReturnType<typeof componentDependencies> | undefined;
	for (const child of children) {
		const ref = child.resource;
		if (!ref) {
			if (required.has(child) || ['image', 'component', 'movieClip'].includes(child.kind))
				blockers.push(blocker('asset_missing', child.name, 'Specify a resource for this child.'));
			continue;
		}
		const alias = sources.get(child);
		const asset = alias ? resolved.get(alias) : ref.startsWith('@') ? undefined : resolveResource(project, ref);
		if (!asset) continue;
		if ('code' in asset) {
			blockers.push(asset);
			continue;
		}
		if (asset.resource.kind !== child.kind) {
			blockers.push(blocker('kind_mismatch', child.name, 'Use a resource compatible with this child.'));
			continue;
		}
		const previousBlockerCount = blockers.length;
		if (scope && asset.resource.kind === 'component') {
			checkDependency ??= componentDependencies(project, scope);
			const issue = checkDependency(asset, ref);
			if (issue) blockers.push(issue);
		}
		if (destinationPackageId !== undefined && destinationPackageId !== asset.pkg.id && !asset.resource.exported)
			blockers.push(blocker('not_exported', ref, 'Choose an exported cross-package resource.'));
		if (blockers.length === previousBlockerCount) resolved.set(child, asset);
	}
	return resolved;
}

/** Resolve the whole batch against a saved snapshot. No host access or partial executable plan. */
export function compileIntent(project: UamProject, request: AuthorRequest): EditPlan {
	const blockers: Blocker[] = [];
	const plan: EditPlan = { operations: [], blockers, affected: [], warnings: [] };
	const invalid = (target: string) =>
		blockers.push(blocker('invalid_property', target, 'Use only declared fields and finite data values.'));
	if (!record(request)) {
		invalid('request');
		return plan;
	}
	if (!record(request, ['component', 'create', 'mode', 'children', 'patch', 'states', 'transitions']))
		invalid('request');
	if ('mode' in request && !['plan', 'draft', 'preview', 'save', 'publish'].includes(request.mode!)) invalid('mode');
	const children = new Map<string, Child>();
	const blockedAliases = new Set<string>();
	const patches: Patch[] = [];
	let expanded = 0;
	function register(child: Child, path: string) {
		if (!validChild(child)) return invalid(path);
		const repeat = 'repeat' in child ? child.repeat! : 1;
		if (!Number.isSafeInteger(repeat) || repeat < 1 || expanded + repeat > 1000) {
			blockedAliases.add(child.name);
			blockers.push(blocker('expansion_limit', path, 'Use positive integer repeats and at most 1000 children.'));
			return;
		}
		expanded += repeat;
		if (children.has(child.name)) {
			if (!blockedAliases.has(child.name))
				blockers.push(blocker('duplicate_alias', child.name, 'Declare each alias once.'));
			blockedAliases.add(child.name);
		} else children.set(child.name, child);
	}
	if ('children' in request) {
		if (!array(request.children)) invalid('children');
		else for (const [i, child] of request.children.entries()) register(child, `children[${i}]`);
	}
	const declarations = [...children.values()];
	if ('patch' in request) {
		if (!array(request.patch)) invalid('patch');
		else
			for (const [i, patch] of request.patch.entries()) {
				if (!validPatch(patch)) {
					invalid(`patch[${i}]`);
					continue;
				}
				patches.push(patch);
				if ('child' in patch) register(patch.child, `patch[${i}].child`);
			}
	}

	const { component, create } = request;
	const creating = record(create, ['size']) && tuple(create.size, 2) && create.size.every((n) => n > 0);
	if ('create' in request && !creating) invalid('create.size');
	const root = name(component)
		? resolveResource(project, component, creating)
		: blocker('invalid_property', 'component', 'Provide a component path or URL.');
	let scope: UamComponentSelector | undefined;
	let panel: UamComponentResource | undefined;
	let pendingPackageId: string | undefined;
	if ('code' in root) {
		if (root.code === 'asset_missing') {
			blockers.push(
				blocker(
					'component_missing',
					component,
					'Select an existing component or provide create with a package path.',
				),
			);
		} else blockers.push(root);
	} else if (!root.resource) {
		pendingPackageId = root.pkg.id;
	} else if (root.resource.kind !== 'component') {
		blockers.push(blocker('kind_mismatch', component, 'Choose a component resource.'));
	} else {
		panel = root.resource;
		scope = { packageId: root.pkg.id, componentResourceId: panel.id };
		const { width, height } = panel.component.size;
		if (creating && (width !== create.size[0] || height !== create.size[1]))
			blockers.push(
				blocker('intent_conflict', component, 'Existing size differs; choose a new path or edit explicitly.'),
			);
	}

	function alias(ref: string) {
		const key = ref.slice(1);
		if (blockedAliases.has(key)) return;
		const child = children.get(key);
		if (!child) blockers.push(blocker('alias_missing', ref, 'Declare the alias in this batch.'));
		else if ((child.repeat ?? 1) > 1)
			blockers.push(blocker('ambiguous', ref, 'Give each referenced child a distinct name.'));
		else return child;
	}
	const targets = new Map<string, Child | UamDisplayNode | undefined>();
	function target(ref: string) {
		if (targets.has(ref)) return targets.get(ref);
		let node: Child | UamDisplayNode | undefined;
		if (ref.startsWith('@')) node = alias(ref);
		else if (scope && panel) {
			const result = resolveLocalNode(panel.component, scope, ref);
			if ('code' in result) blockers.push(result);
			else node = result;
		}
		targets.set(ref, node);
		return node;
	}

	const sources = new Map<Child, Child>();
	const anchors = new Map<Child, Child>();
	for (const key of blockedAliases) children.delete(key);
	for (const child of children.values()) {
		if (!child.resource?.startsWith('@')) continue;
		const source = alias(child.resource);
		if (source) sources.set(child, source);
	}
	for (const patch of patches) {
		if (patch.kind !== 'insert' || !patch.target.startsWith('@')) continue;
		const anchor = alias(patch.target);
		if (anchor) anchors.set(patch.child, anchor);
	}
	const resolved = resolveAssets(
		project,
		orderChildren(children.values(), sources, anchors, blockers),
		sources,
		scope,
		scope?.packageId ?? pendingPackageId,
		blockers,
	);
	if (scope && panel) {
		for (const child of declarations) {
			if (blockedAliases.has(child.name)) continue;
			const matches = panel.component.displayList.filter((node) => node.name === child.name);
			const existing = matches[0];
			if (!existing) continue;
			if (matches.length > 1) {
				target(child.name);
				continue;
			}
			const asset = resolved.get(child);
			if (
				existing.kind !== child.kind ||
				(asset &&
					'resource' in existing &&
					(asset.resource.id !== existing.resource.resourceId ||
						asset.pkg.id !== (existing.resource.packageId || scope.packageId)))
			) {
				blockers.push(
					blocker('intent_conflict', child.name, 'Use a distinct child name or explicitly replace the node.'),
				);
			}
		}
	}
	for (const patch of patches) {
		if (patch.kind !== 'scale9') {
			if (patch.kind === 'insert' && patch.target.startsWith('@')) continue;
			if (patch.kind === 'replace' && patch.target.startsWith('@')) {
				invalid(patch.target);
				continue;
			}
			const kind = target(patch.target)?.kind;
			if (patch.kind === 'set' && kind && !['text', 'richText', 'textInput'].includes(kind)) {
				for (const field of ['text', 'color']) {
					if (Object.hasOwn(patch.props, field))
						blockers.push(
							blocker(
								'invalid_property',
								`${patch.target}.${field}`,
								'Choose a text, richText or textInput target.',
							),
						);
				}
			}
			continue;
		}
		const result = resolveResource(project, patch.target);
		if ('code' in result) blockers.push(result);
		else if (result.resource.kind !== 'image')
			blockers.push(blocker('kind_mismatch', patch.target, 'Choose an image resource.'));
		else if (!patch.scope)
			blockers.push(blocker('shared_scope', patch.target, 'Confirm resource scope or choose an isolated image.'));
		else if (patch.scope === 'instance')
			blockers.push(
				blocker(
					'instance_scope',
					patch.target,
					'Nine-slice requires an isolated image or explicit resource scope.',
				),
			);
	}
	const context = {
		plan,
		owner: scope && panel ? { component: panel.component, scope } : undefined,
		target(ref: string) {
			const node = target(ref);
			return node && 'id' in node ? node : undefined;
		},
	};
	if ('states' in request) appendStates(context, request.states!);
	if ('transitions' in request) appendTransitions(context, request.transitions!);
	if (!blockers.length && (pendingPackageId !== undefined || children.size || patches.length))
		blockers.push(blocker('unsupported_edit', component, 'Use supported UAM operations for creation and patches.'));
	return finishBehaviors(context);
}
