import { TransitionActionType } from '@openfairygui/core';
import type {
	UamComponentModel,
	UamDisplayNode,
	UamComponentSelector,
	UamDisplayNodeSelector,
	UamPackage,
	UamProject,
	UamResource,
} from '@openfairygui/core/uam';
import type { Blocker, EditPlan } from './types.js';

export function blocker(code: string, target: string, next: string, candidates: string[] = []): Blocker {
	return { code, target, next, candidates: candidates.sort() };
}

/** Resolve only within the exact component. #id never falls back to a name; @aliases belong to compileIntent. */
export function resolveNode(
	project: UamProject,
	scope: UamComponentSelector,
	ref: string,
): UamDisplayNodeSelector | Blocker {
	const { packageId, componentResourceId } = scope;
	const packages = project.packages.filter((pkg) => pkg.id === packageId);
	const resources = packages.flatMap((pkg) => pkg.resources.filter((r) => r.id === componentResourceId));
	const parent = `${packageId}/${componentResourceId}`;
	if (packages.length > 1 || resources.length > 1)
		return blocker('ambiguous', parent, 'Use unique package and component IDs.');
	const resource = resources[0];
	if (resource?.kind !== 'component') return blocker('component_missing', parent, 'Choose an existing component.');
	const node = resolveLocalNode(resource.component, scope, ref);
	return 'code' in node ? node : { packageId, componentResourceId, displayNodeId: node.id };
}

export function resolveLocalNode(
	component: UamComponentModel,
	scope: UamComponentSelector,
	ref: string,
): UamDisplayNode | Blocker {
	const nodes = component.displayList;
	const parent = `${scope.packageId}/${scope.componentResourceId}`;
	const matches = nodes.filter((node) =>
		ref.startsWith('#') ? node.id === ref.slice(1) : !!ref && !ref.startsWith('@') && node.name === ref,
	);
	const node = matches[0];
	if (!node) return blocker('node_missing', ref, 'Use a local name or #id.');
	const identities = matches.length === 1 ? nodes.filter((candidate) => candidate.id === node.id) : matches;
	if (identities.length !== 1 || !node.id)
		return blocker(
			'ambiguous',
			ref,
			'Choose a unique #id.',
			identities.map((n) => `${parent}/#${n.id} (${n.kind})`),
		);
	return node;
}

export interface BehaviorContext {
	project?: UamProject;
	owner?: { component: UamComponentModel; scope: UamComponentSelector };
	plan: EditPlan;
	target(ref: string): UamDisplayNode | undefined;
}

export function behaviorContext(component: UamComponentModel, scope: UamComponentSelector): BehaviorContext {
	const blockers: Blocker[] = [];
	const nodes = new Map<string, UamDisplayNode | undefined>();
	return {
		owner: { component, scope },
		plan: { operations: [], affected: [], blockers, warnings: [] },
		target(ref) {
			if (!nodes.has(ref)) {
				const node = resolveLocalNode(component, scope, ref);
				if ('code' in node) blockers.push(node);
				nodes.set(ref, 'code' in node ? undefined : node);
			}
			return nodes.get(ref);
		},
	};
}

// Look applies both alpha and rotation even for touchability-only edits. Only changed bindings
// and tracks own a conflict; unrelated saved pairs are outside this batch.
function checkBehaviorOwnership(component: UamComponentModel, plan: EditPlan) {
	const look = new Set<string>();
	const text = new Set<string>();
	const color = new Set<string>();
	const alpha = new Set<string>();
	for (const operation of plan.operations) {
		if (operation.kind === 'addGear' || operation.kind === 'updateGear') {
			if (operation.gear.kind === 'look') look.add(operation.selector.displayNodeId);
			if (operation.gear.kind === 'color') color.add(operation.selector.displayNodeId);
			if (operation.gear.kind === 'text') text.add(operation.selector.displayNodeId);
		}
		if (operation.kind !== 'addTransition' && operation.kind !== 'updateTransition') continue;
		const original = component.transitions.find((t) => t.name === operation.transition.name);
		for (const [index, item] of operation.transition.items.entries()) {
			if (item.targetNodeId && item.actionType === TransitionActionType.Alpha && original?.items[index] !== item)
				alpha.add(item.targetNodeId);
		}
	}
	const conflicts = new Set<string>();
	for (const id of alpha) {
		const node = component.displayList.find((n) => n.id === id);
		if (look.has(id) || node?.gears.some((g) => g.kind === 'look')) conflicts.add(`#${id}.alpha`);
	}
	if (look.size || text.size || color.size)
		for (const transition of component.transitions) {
			for (const { actionType, targetNodeId: id } of transition.items) {
				if (actionType === TransitionActionType.Alpha && look.has(id)) conflicts.add(`#${id}.alpha`);
				if (actionType === TransitionActionType.Rotation && look.has(id)) conflicts.add(`#${id}.rotation`);
				if (actionType === TransitionActionType.Color && color.has(id)) conflicts.add(`#${id}.color`);
				if (actionType === TransitionActionType.Text && text.has(id)) conflicts.add(`#${id}.text`);
			}
		}
	for (const target of conflicts)
		plan.blockers.push(blocker('gear_conflict', target, 'Choose either a Gear or a transition for this property.'));
}

export function finishBehaviors({ plan, owner }: BehaviorContext): EditPlan {
	if (owner) checkBehaviorOwnership(owner.component, plan);
	if (plan.blockers.length) plan.operations = [];
	if (owner && plan.operations.some((op) => op.kind !== 'setImageResourceProps'))
		plan.affected.push(`${owner.scope.packageId}/${owner.scope.componentResourceId}`);
	for (const op of plan.operations)
		if (op.kind === 'setImageResourceProps')
			plan.affected.push(`${op.selector.packageId}/${op.selector.resourceId}`);
	return plan;
}

export interface ResourceMatch {
	pkg: UamPackage;
	resource: UamResource;
}

type PendingComponent = { pkg: UamPackage; resource: undefined };

function resourcePath(resource: UamResource, name = resource.name): string {
	return `${resource.path.replace(/^\/+|\/+$/g, '')}/${name}`.replace(/^\//, '');
}

/** Plain paths include the folder. FairyGUI slash URLs identify a package and flat resource name or ID. */
export function resolveResource(project: UamProject, ref: string): ResourceMatch | Blocker;
export function resolveResource(
	project: UamProject,
	ref: string,
	create: boolean,
): ResourceMatch | PendingComponent | Blocker;
export function resolveResource(
	project: UamProject,
	ref: string,
	create = false,
): ResourceMatch | PendingComponent | Blocker {
	const url = ref.startsWith('ui://');
	const key = url ? ref.slice(5) : ref;
	const parts = key.split('/');
	if (
		parts.some((part) => !part.trim() || part === '.' || part === '..' || part.includes('\\')) ||
		(!url && parts.length < 2)
	) {
		return blocker('invalid_reference', ref, 'Use Package/path or a ui:// URL.');
	}
	const matches: ResourceMatch[] = [];
	if (url && parts.length === 1) {
		const prefixes = project.packages.filter((pkg) => key.startsWith(pkg.id));
		for (const pkg of prefixes) {
			for (const resource of pkg.resources) if (pkg.id + resource.id === key) matches.push({ pkg, resource });
		}
		// Core resolves the longest package prefix. A shorter match alone is not a usable URL.
		if (matches.length === 1 && prefixes.some((pkg) => pkg.id.length > matches[0]!.pkg.id.length)) {
			return blocker('asset_missing', ref, 'Use an unambiguous package path or named URL.');
		}
	} else {
		const [prefix, ...rest] = parts;
		const packages = project.packages.filter((pkg) => pkg.name === prefix || (url && pkg.id === prefix));
		const pkg = packages[0];
		if (!pkg) return blocker('package_missing', ref, 'Choose an existing package.');
		if (packages.length > 1)
			return blocker(
				'ambiguous',
				ref,
				'Choose a unique package ID.',
				packages.map((p) => `${p.name} (#${p.id})`),
			);
		const name = rest.join('/');
		for (const resource of pkg.resources) {
			const match = url
				? resource.id === name || resource.name === name || resource.name.replace(/\.[^.]+$/, '') === name
				: resourcePath(resource) === name ||
					(resource.kind !== 'component' &&
						resource.fileName &&
						resourcePath(resource, resource.fileName) === name);
			if (match) matches.push({ pkg, resource });
		}
		if (create && !url && !matches.length) {
			if (project.packages.filter((p) => p.id === pkg.id).length !== 1)
				return blocker('ambiguous', ref, 'Choose a unique package ID.');
			return { pkg, resource: undefined };
		}
	}
	const match = matches[0];
	if (!match) return blocker('asset_missing', ref, 'Provide an existing resource path or URL.');
	if (
		matches.length > 1 ||
		project.packages.filter((p) => p.id === match.pkg.id).length !== 1 ||
		match.pkg.resources.filter((r) => r.id === match.resource.id).length !== 1
	) {
		return blocker(
			'ambiguous',
			ref,
			'Choose a unique resource ID.',
			matches.map(
				({ pkg, resource }) =>
					`${pkg.name}/${resourcePath(resource)} (${resource.kind}, ${resource.branch || 'base'}, ui://${pkg.id}${resource.id})`,
			),
		);
	}
	if (
		create &&
		match.resource.branch &&
		(!url || (parts.length > 1 && parts.slice(1).join('/') !== match.resource.id))
	)
		return blocker(
			'intent_conflict',
			ref,
			'Named creation cannot reuse a branch component. Select its exact ID for an explicit edit.',
		);
	return match;
}

/** Native extension dispatch uses the referenced package item, not an optional instance overlay. */
export function componentDefinition(
	project: UamProject,
	packageId: string,
	node: UamDisplayNode,
): ResourceMatch | undefined {
	const ref =
		node.kind === 'component'
			? node.resource
			: 'src' in node && 'packageId' in node
				? { packageId: node.packageId, resourceId: node.src }
				: undefined;
	if (!ref?.resourceId) return;
	const packages = project.packages.filter((p) => p.id === (ref.packageId || packageId));
	if (packages.length !== 1) return;
	const pkg = packages[0];
	const resources = pkg.resources.filter((r) => r.id === ref.resourceId);
	if (resources.length === 1 && resources[0].kind === 'component') return { pkg, resource: resources[0] };
}

// Button, Label and ComboBox forward text/icon through a named child, which can itself be an extension.
export function nativeMember(
	project: UamProject,
	source: ResourceMatch | undefined,
	field: 'title' | 'icon',
): boolean | Blocker {
	const visited = new Set<UamResource>();
	while (source?.resource.kind === 'component' && !visited.has(source.resource)) {
		const { pkg, resource } = source;
		visited.add(resource);
		if (!['Button', 'Label', 'ComboBox'].includes(resource.component.properties.extensionType)) return false;
		const child = resolveLocalNode(
			resource.component,
			{ packageId: pkg.id, componentResourceId: resource.id },
			field,
		);
		if ('code' in child) return child.code === 'ambiguous' ? child : false;
		if (
			field === 'title' &&
			resource.component.properties.extensionType === 'Button' &&
			(child.gears.some((gear) => gear.kind === 'text') ||
				titleTrack(resource.component, child.id, TransitionActionType.Text))
		)
			return false;
		if (field === 'title' ? ['text', 'richText', 'textInput'].includes(child.kind) : child.kind === 'loader')
			return true;
		source = componentDefinition(project, pkg.id, child);
	}
	return false;
}

// GButton forwards both owner writes and direct-child writes to the same title.
function titleTrack(component: UamComponentModel, id: string, type: TransitionActionType) {
	return component.transitions.some((tr) =>
		tr.items.some((item) => (item.targetNodeId === id || item.targetNodeId === '') && item.actionType === type),
	);
}

/** GButton forwards Color to its title. Require a direct text owner without competing color writers. */
export function titleColorSource(resource?: UamResource) {
	if (resource?.kind !== 'component' || resource.component.properties.extensionType !== 'Button') return;
	const { displayList } = resource.component;
	const titles = displayList.filter((n) => n.name === 'title');
	const title = titles[0];
	if (
		titles.length === 1 &&
		title.kind === 'text' &&
		(title.strokeColor === null || /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(title.strokeColor)) &&
		!!title.id &&
		displayList.filter((n) => n.id === title.id).length === 1 &&
		!title.gears.some((g) => g.kind === 'color') &&
		!titleTrack(resource.component, title.id, TransitionActionType.Color)
	)
		return title;
}
