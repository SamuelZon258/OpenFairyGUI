import {
	UAM_SUPPORTED_TRANSACTION_SCOPE,
	type UamComponentResource,
	type UamComponentSelector,
	type UamProject,
} from '@openfairygui/core/uam';
import { blocker, resolveNode, resolveResource } from './resolve.js';
import type { AuthorRequest, Blocker, Child, EditPlan, Patch } from './types.js';

function record(value: unknown, keys?: string[]): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Reflect.ownKeys(value).every((key) => {
		const field = Object.getOwnPropertyDescriptor(value, key)!;
		return typeof key === 'string' && (!keys || keys.includes(key)) && field.enumerable && 'value' in field;
	});
}

function array(value: unknown): value is unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
	const keys = Reflect.ownKeys(value);
	return (
		keys.length === value.length + 1 &&
		keys.every(
			(key, index) =>
				key === 'length' || (key === String(index) && 'value' in Object.getOwnPropertyDescriptor(value, key)!),
		)
	);
}

function name(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function tuple(value: unknown, length: number): value is number[] {
	return array(value) && value.length === length && value.every(Number.isFinite);
}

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
function componentAncestors(project: UamProject, scope: UamComponentSelector) {
	const parents = new Map<string, string[]>();
	const key = (pkg: string, id: string) => JSON.stringify([pkg, id]);
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			for (const node of resource.component.displayList) {
				const child =
					node.kind === 'component'
						? key(node.resource.packageId || pkg.id, node.resource.resourceId)
						: 'src' in node && 'packageId' in node
							? key(node.packageId || pkg.id, node.src)
							: undefined;
				if (!child) continue;
				const list = parents.get(child) ?? [];
				list.push(key(pkg.id, resource.id));
				parents.set(child, list);
			}
		}
	}
	const ancestors = new Set([key(scope.packageId, scope.componentResourceId)]);
	for (const id of ancestors) for (const parent of parents.get(id) ?? []) ancestors.add(parent);
	return (pkg: string, id: string) => ancestors.has(key(pkg, id));
}

function resolveAssets(
	project: UamProject,
	children: Iterable<Child>,
	sources: Map<Child, Child>,
	scope: UamComponentSelector | undefined,
	blockers: Blocker[],
) {
	type Asset = Exclude<ReturnType<typeof resolveResource>, Blocker>;
	const resolved = new Map<Child, Asset>();
	const required = new Set(sources.values());
	let isAncestor: ReturnType<typeof componentAncestors> | undefined;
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
		if (scope && asset.resource.kind === 'component') {
			isAncestor ??= componentAncestors(project, scope);
			if (isAncestor(asset.pkg.id, asset.resource.id)) {
				blockers.push(blocker('cycle', ref, 'Do not embed the panel or one of its ancestors.'));
				continue;
			}
		}
		if (scope && scope.packageId !== asset.pkg.id && !asset.resource.exported)
			blockers.push(blocker('not_exported', ref, 'Choose an exported cross-package resource.'));
		else resolved.set(child, asset);
	}
	return resolved;
}

function resolveBehaviors(request: AuthorRequest, target: (ref: string) => void, invalid: (key: string) => void) {
	if ('states' in request) {
		if (!record(request.states)) invalid('states');
		else
			for (const [controller, pages] of Object.entries(request.states)) {
				if (!name(controller) || !record(pages)) {
					invalid('states');
					continue;
				}
				for (const [page, values] of Object.entries(pages)) {
					if (!name(page) || !record(values)) {
						invalid(controller);
						continue;
					}
					for (const [key, value] of Object.entries(values)) {
						const dot = key.lastIndexOf('.');
						const property = key.slice(dot + 1);
						if (
							dot < 1 ||
							['position', 'size'].includes(property) ||
							!validProperty(property === 'title' ? 'text' : property, value)
						)
							invalid(key);
						else target(key.slice(0, dot));
					}
				}
			}
	}
	if ('transitions' in request) {
		if (!record(request.transitions)) invalid('transitions');
		else
			for (const [key, transition] of Object.entries(request.transitions)) {
				if (
					!name(key) ||
					!record(transition, ['target', 'duration', 'ease', 'alpha', 'offsetY']) ||
					!name(transition.target) ||
					!name(transition.duration) ||
					!name(transition.ease) ||
					('alpha' in transition && !tuple(transition.alpha, 2)) ||
					('offsetY' in transition && !tuple(transition.offsetY, 2))
				)
					invalid(key);
				else if (transition.target !== 'self') target(transition.target);
			}
	}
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
		? resolveResource(project, component)
		: blocker('invalid_property', 'component', 'Provide a component path or URL.');
	let scope: UamComponentSelector | undefined;
	let panel: UamComponentResource | undefined;
	let pending = false;
	if ('code' in root) {
		if (root.code === 'asset_missing') {
			pending = creating && !component.startsWith('ui://');
			if (!pending)
				blockers.push(
					blocker(
						'component_missing',
						component,
						'Select an existing component or provide create with a package path.',
					),
				);
		} else blockers.push(root);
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
	const checkedTargets = new Set<string>();
	function target(ref: string) {
		if (checkedTargets.has(ref)) return;
		checkedTargets.add(ref);
		if (ref.startsWith('@')) alias(ref);
		else if (scope) {
			const result = resolveNode(project, scope, ref);
			if ('code' in result) blockers.push(result);
		}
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
			if (patch.kind === 'replace' && patch.target.startsWith('@')) invalid(patch.target);
			else target(patch.target);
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
	resolveBehaviors(request, target, invalid);
	if (!blockers.length && (pending || children.size || patches.length || request.states || request.transitions)) {
		blockers.push(
			blocker(
				'unsupported_edit',
				component,
				'Only resolution is available; use supported UAM operations for edits.',
			),
		);
	}
	return plan;
}
