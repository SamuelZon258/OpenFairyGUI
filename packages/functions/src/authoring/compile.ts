import { ButtonMode, OverflowType, ScrollBarDisplayType, ScrollType } from '@openfairygui/core';
import {
	UAM_SUPPORTED_TRANSACTION_SCOPE,
	validateTransactionSupport,
	type AddComponentOperation,
	type UamTransactionSupportIssue,
	type UamComponentResource,
	type UamComponentProperties,
	type UamComponentPropertyOverride,
	type UamListProperties,
	type UamComponentSelector,
	type UamProject,
	type UamDisplayNode,
} from '@openfairygui/core/uam';
import {
	blocker,
	nativeMember,
	componentDefinition,
	resolveLocalNode,
	resolveResource,
	finishBehaviors,
	type ResourceMatch,
} from './resolve.js';
import { newPanel, childNames, editChildren } from './children.js';
import { appendImages } from './images.js';
import { pixel } from './layout.js';
import { appendStates } from './states.js';
import { appendTransitions } from './transitions.js';
import {
	record,
	projectDecimal,
	stableBehaviorName,
	xmlString,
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
		!stableBehaviorName(child.name) ||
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
			return xmlString(value) && !/\r|^[^\S\t\n]|[^\S\t\n]$/u.test(value);
		case 'color':
			return typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value);
		case 'alpha':
			return projectDecimal(value) && value >= 0 && value <= 1;
		case 'rotation':
			return Number.isFinite(value);
		case 'position':
			return record(value, ['x', 'y']) && pixel(value.x) && pixel(value.y);
		case 'size':
			return (
				record(value, ['width', 'height']) &&
				pixel(value.width) &&
				value.width >= 0 &&
				pixel(value.height) &&
				value.height >= 0
			);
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
			return keys('child') && Object.hasOwn(patch, 'child') && validChild(patch.child);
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

// Resource resolution must not change sibling drawing order. Walk each graph independently.
function orderChildren(children: Iterable<Child>, dependencies: Map<Child, Child>, blockers: Blocker[]) {
	const ordered = new Set<Child>();
	const active = new Set<Child>();
	for (const child of children) {
		if (ordered.has(child)) continue;
		const stack = [child];
		while (stack.length) {
			const current = stack.at(-1)!;
			active.add(current);
			const next = dependencies.get(current);
			if (next && !ordered.has(next) && !active.has(next)) {
				stack.push(next);
				continue;
			}
			if (next && active.has(next))
				blockers.push(blocker('cycle', next.name, 'Break the alias or insertion cycle.'));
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
	function link(parent: string, child: string) {
		const list = parents.get(child) ?? [];
		list.push(parent);
		parents.set(child, list);
	}
	function linkUrl(parent: string, url: string) {
		if (!url.startsWith('ui://')) return;
		const result = resolveResource(project, url);
		if ('code' in result) {
			if (result.code === 'ambiguous') ambiguous.set(parent, result);
		} else if (result.resource.kind === 'component') {
			link(parent, key(result.pkg.id, result.resource.id));
			return result;
		}
	}
	function linkPane(parent: string, pane: UamComponentProperties | UamListProperties) {
		if (pane.overflow !== OverflowType.Scroll) return;
		linkUrl(parent, pane.headerRes);
		linkUrl(parent, pane.footerRes);
		if (pane.scrollBarDisplay === ScrollBarDisplayType.Hidden) return;
		if (pane.scrollType !== ScrollType.Horizontal) linkUrl(parent, pane.vtScrollBarRes);
		if (pane.scrollType !== ScrollType.Vertical) linkUrl(parent, pane.hzScrollBarRes);
	}
	function linkIcon(parent: string, source: ResourceMatch | undefined, url?: string | null) {
		if (!url?.startsWith('ui://')) return;
		const forwards = nativeMember(project, source, 'icon');
		if (forwards === true) linkUrl(parent, url);
		else if (forwards) ambiguous.set(parent, forwards);
	}
	function linkSelectedIcon(parent: string, source: ResourceMatch | undefined, url?: string | null) {
		if (source?.resource.kind !== 'component') return;
		const { extensionType, buttonMode } = source.resource.component.properties;
		if (extensionType === 'Button' && (buttonMode === ButtonMode.Check || buttonMode === ButtonMode.Radio))
			linkIcon(parent, source, url);
	}
	function linkOverrides(
		parent: string,
		source: ResourceMatch | undefined,
		overrides?: UamComponentPropertyOverride[],
	) {
		for (const { target, propertyId, value } of overrides ?? []) {
			if (propertyId !== 1 || !value.startsWith('ui://')) continue;
			let current = source;
			const path = target.split('.');
			for (let index = 0; index < path.length; index++) {
				const name = path[index];
				if (current?.resource.kind !== 'component') break;
				const matches = current.resource.component.displayList.filter((n) => n.name === name);
				if (matches.length > 1) {
					ambiguous.set(
						parent,
						blocker(
							'ambiguous',
							target,
							'Use a unique Icon override target.',
							matches.map((n) => `#${n.id} (${n.kind})`),
						),
					);
					break;
				}
				const child = matches[0];
				if (!child) break;
				if (child.kind === 'list' || child.kind === 'tree') {
					if (child.autoClearItems || ++index === path.length) break;
					const entries = child.listItems.flatMap((item, i) =>
						item.name === path[index] && (item.url || child.defaultItem)
							? [{ url: item.url || child.defaultItem, i }]
							: [],
					);
					if (entries.length > 1) {
						ambiguous.set(
							parent,
							blocker(
								'ambiguous',
								target,
								'Use a unique item name.',
								entries.map(({ url, i }) => `item[${i}] (${url})`),
							),
						);
						break;
					}
					if (!entries.length) break;
					current = linkUrl(parent, entries[0].url);
				} else current = componentDefinition(project, current.pkg.id, child);
				if (index === path.length - 1) {
					if (child.kind === 'loader') linkUrl(parent, value);
					else linkIcon(parent, current, value);
				}
			}
		}
	}
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			const parent = key(pkg.id, resource.id);
			const { properties, displayList, controllers } = resource.component;
			linkPane(parent, properties);
			if (properties.extensionType === 'ComboBox') linkUrl(parent, properties.dropdown);
			for (const node of displayList) {
				if (node.kind === 'component')
					link(parent, key(node.resource.packageId || pkg.id, node.resource.resourceId));
				else if ('src' in node && 'packageId' in node) link(parent, key(node.packageId || pkg.id, node.src));
				else if ((node.kind === 'loader' || node.kind === 'loader3D') && !node.clearOnPublish)
					linkUrl(parent, node.url);
				else if (node.kind === 'list' || node.kind === 'tree') {
					linkPane(parent, node);
					if (!node.autoClearItems)
						for (const item of node.listItems) {
							const source = linkUrl(parent, item.url || node.defaultItem);
							linkOverrides(parent, source, item.propertyOverrides);
							linkIcon(parent, source, item.icon);
							linkSelectedIcon(parent, source, item.selectedIcon);
						}
				}
				const source = componentDefinition(project, pkg.id, node);
				if (node.kind === 'component') linkOverrides(parent, source, node.propertyOverrides);
				const overlay = node.kind === 'component' ? node.instanceProperties : node;
				if (overlay && 'icon' in overlay) {
					linkIcon(parent, source, overlay.icon);
					if ('selectedIcon' in overlay) linkSelectedIcon(parent, source, overlay.selectedIcon);
				}
				// Controller application and instance overrides can select any declared page, even on a cleared Loader.
				for (const gear of node.gears) {
					if (gear.kind !== 'icon') continue;
					const pages = controllers.find((c) => c.name === gear.controllerName)?.pages ?? [];
					const values = new Map(gear.states.map((s) => [s.pageId, s.value]));
					for (const page of pages) {
						const icon = (values.get(page.id) ?? gear.defaultValue)?.icon;
						if (!icon) continue;
						if (node.kind === 'loader') linkUrl(parent, icon);
						else linkIcon(parent, source, icon);
					}
				}
			}
		}
	}
	const ancestors = new Set([key(scope.packageId, scope.componentResourceId)]);
	for (const id of ancestors) for (const parent of parents.get(id) ?? []) ancestors.add(parent);
	// An unrelated ambiguous URL must not block the batch. Propagate uncertainty only to its consumers.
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
		if (scope && scope.packageId !== asset.pkg.id && !asset.resource.exported)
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
	const creating = record(create, ['size']) && tuple(create.size, 2) && create.size.every((n) => pixel(n) && n > 0);
	if ('create' in request && !creating) invalid('create.size');
	const root = name(component)
		? resolveResource(project, component, creating)
		: blocker('invalid_property', 'component', 'Provide a component path or URL.');
	let scope: UamComponentSelector | undefined;
	let panel: UamComponentResource | undefined;
	let addition: AddComponentOperation | undefined;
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
		if (
			!component.split('/').every((part) => stableBehaviorName(part) && !/[<>:"|?*]/.test(part)) ||
			/\.xml$/i.test(component)
		)
			invalid('component');
		else {
			addition = newPanel(root.pkg, component, create!.size);
			panel = addition.component;
			scope = { packageId: root.pkg.id, componentResourceId: panel.id };
		}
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

	const generated = new Map<string, Child>();
	for (const child of children.values()) {
		if (blockedAliases.has(child.name) || (child.repeat ?? 1) === 1) continue;
		for (const key of childNames(child)) {
			if (children.has(key) || generated.has(key)) {
				blockers.push(blocker('duplicate_alias', key, 'Use unique names after repeat expansion.'));
				blockedAliases.add(key);
			} else generated.set(key, child);
		}
	}
	function alias(ref: string) {
		const key = ref.slice(1);
		if (blockedAliases.has(key)) return;
		if (generated.has(key)) return generated.get(key);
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
		else if (scope && panel && !(addition && blockers.length)) {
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
	const resourceOrder = orderChildren(children.values(), sources, blockers);
	// Attach anchors first, keeping all siblings at each depth in declaration order.
	const depths = new Map<Child, number>();
	for (const child of orderChildren(children.values(), anchors, blockers)) {
		const anchor = anchors.get(child);
		depths.set(child, anchor ? (depths.get(anchor) ?? 0) + 1 : 0);
	}
	const ordered = new Set([...children.values()].sort((a, b) => depths.get(a)! - depths.get(b)!));
	const resolutionProject = addition
		? {
				...project,
				packages: project.packages.map((pkg) =>
					pkg.id === addition.selector.packageId
						? { ...pkg, resources: [...pkg.resources, addition.component] }
						: pkg,
				),
			}
		: project;
	const resolved = resolveAssets(resolutionProject, resourceOrder, sources, scope, blockers);
	appendImages(project, patches, plan);
	for (const patch of patches) {
		if (patch.kind === 'scale9' || (patch.kind === 'insert' && patch.target.startsWith('@'))) continue;
		if (patch.kind === 'replace' && patch.target.startsWith('@')) {
			invalid(patch.target);
			continue;
		}
		const kind = target(patch.target)?.kind;
		if (patch.kind === 'set' && kind && !['text', 'richText', 'textInput'].includes(kind)) {
			if ('text' in patch.props) invalid(patch.target + '.text');
			if ('color' in patch.props && kind !== 'image') invalid(patch.target + '.color');
		}
	}
	function saved(ref: string) {
		const result = target(ref);
		return result && 'id' in result ? result : undefined;
	}
	const edits =
		scope && panel && (children.size || patches.some((p) => p.kind !== 'scale9'))
			? editChildren({ project, scope, panel, plan, declarations, ordered, assets: resolved, patches, saved })
			: undefined;
	const context = {
		project: resolutionProject,
		plan,
		owner: scope && panel ? { component: panel.component, scope } : undefined,
		target(ref: string) {
			if (ref.startsWith('@') && !target(ref)) return;
			return edits ? edits.target(ref) : saved(ref);
		},
	};
	if ('states' in request) appendStates(context, request.states!);
	if ('transitions' in request) appendTransitions(context, request.transitions!);
	edits?.checkBindings();
	if (addition) plan.operations.unshift(addition);
	finishBehaviors(context);
	if (!plan.operations.length) return plan;
	if (addition || edits?.created.size) assembleSnapshots(plan, addition, edits);
	for (const issue of validateTransactionSupport(project, plan.operations)) {
		const node = newTransitionTarget(issue, plan, edits?.created);
		if (node)
			blockers.push(
				blocker(
					'unsupported_operation_batch',
					'@' + node.name,
					'Core transition targets on existing panels must already be saved. Choose self or a saved child.',
				),
			);
		else if (issue.code === 'unsupported_operation_batch' && addition)
			blockers.push(
				blocker(
					issue.code,
					component,
					'Use a preconfigured nine-slice image; Core cannot change shared image properties while adding a component.',
				),
			);
		else blockers.push(blocker(issue.code, issue.path, issue.message));
	}
	if (blockers.length) {
		plan.operations = [];
		plan.affected = [];
	}
	return plan;
}

// Core resolves Gear selectors against saved nodes only. Put bindings on the new nodes,
// with their controllers already available when the Document applies each attachment.
function assembleSnapshots(
	plan: EditPlan,
	addition: AddComponentOperation | undefined,
	edits: ReturnType<typeof editChildren> | undefined,
) {
	const root = addition?.component.component;
	if (root) root.displayList = edits?.list ?? [];
	const controllers: EditPlan['operations'] = [];
	const remaining: EditPlan['operations'] = [];
	for (const op of plan.operations) {
		if (op.kind === 'addGear') {
			const node = edits?.created.get(op.selector.displayNodeId);
			if (node) {
				node.gears.push(op.gear);
				continue;
			}
		}
		if (root && op.kind === 'addController') root.controllers.push(op.controller);
		else if (root && op.kind === 'addTransition') root.transitions.push(op.transition);
		else if (root && (op.kind === 'attachDisplayNode' || op.kind === 'detachDisplayNode')) continue;
		else if (op.kind === 'addController' || op.kind === 'updateController') controllers.push(op);
		else remaining.push(op);
	}
	// Core reads new Gear tags in XML protocol order. Never sort bindings on existing children.
	const order = ['display', 'look', 'text'];
	for (const node of edits?.created.values() ?? [])
		node.gears.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
	plan.operations = [...controllers, ...remaining];
}

// Translate only the actual Core refusal; keep diagnostics for other selectors intact.
function newTransitionTarget(issue: UamTransactionSupportIssue, plan: EditPlan, created?: Map<string, UamDisplayNode>) {
	if (issue.code !== 'invalid_display_node_selector' || !created?.size) return;
	const track = /^operations\[(\d+)\]\.transition\.items\[(\d+)\]/.exec(issue.path);
	if (!track) return;
	const op = plan.operations[Number(track[1])];
	if (op?.kind !== 'addTransition' && op?.kind !== 'updateTransition') return;
	const item = op.transition.items[Number(track[2])];
	return item && created.get(item.targetNodeId);
}
