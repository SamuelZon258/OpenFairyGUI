import { Document, liftDocumentToUamProject } from '@openfairygui/core';
import type {
	AddComponentOperation,
	UamComponentResource,
	UamComponentSelector,
	UamDisplayNode,
	UamDisplayNodePropsUpdate,
	UamPackage,
	UamResourceRef,
	UamProject,
} from '@openfairygui/core/uam';
import { placeChildren } from './layout.js';
import { blocker, resolveResource, type ResourceMatch } from './resolve.js';
import type { Child, EditPlan, Patch } from './types.js';

export function newPanel(pkg: UamPackage, path: string, size: [number, number]): AddComponentOperation {
	const doc = new Document();
	const name = path.slice(path.lastIndexOf('/') + 1);
	const ids = new Set(pkg.resources.map((r) => r.id));
	let index = 0;
	while (ids.has(`c${index}`)) index++;
	const panel = doc
		.createComponent(name)
		.setPath(path.slice(path.indexOf('/'), path.lastIndexOf('/') + 1))
		.setId(`c${index}`)
		.setSize(...size);
	doc.createPackage(pkg.name).setId(pkg.id).addResource(panel);
	const component = liftDocumentToUamProject(doc).packages[0]!.resources[0]!;
	if (component.kind !== 'component') throw new Error('Expected component');
	return { kind: 'addComponent', selector: { packageId: pkg.id }, atIndex: pkg.resources.length, component };
}

export function childNames(child: Child): string[] {
	return (child.repeat ?? 1) > 1
		? Array.from({ length: child.repeat! }, (_, i) => `${child.name}${i + 1}`)
		: [child.name];
}

// Use Core's native defaults, including extension instance snapshots. Never materialize the source project.
function childTemplate(child: Child, asset: ResourceMatch | undefined, packageId: string) {
	const doc = new Document();
	const component = doc.createComponent();
	doc.createPackage().addResource(component);
	function create() {
		switch (child.kind) {
			case 'graph':
				return doc.createGGraph();
			case 'text':
				return doc.createGTextField();
			case 'richText':
				return doc.createGRichTextField();
			case 'textInput':
				return doc.createGTextInput();
			case 'list':
				return doc.createGList();
			case 'tree':
				return doc.createGTree();
			case 'loader':
				return doc.createGLoader();
			case 'loader3D':
				return doc.createGLoader3D();
			case 'group':
				return doc.createGGroup();
			case 'component':
			case 'image':
			case 'movieClip': {
				if (!asset) return;
				const { resource, pkg } = asset;
				const node =
					child.kind === 'image'
						? doc.createGImage()
						: child.kind === 'movieClip'
							? doc.createGMovieClip()
							: doc.createGComponent();
				node.setSrc(resource.id);
				if (pkg.id !== packageId) node.setPackageId(pkg.id);
				const size = resource.kind === 'component' ? resource.component.size : resource.dimensions;
				if (size) node.setSize(size.width, size.height);
				if (resource.kind === 'component' && 'setInstanceExtType' in node) {
					const extension = resource.component.properties.extensionType;
					if (['Button', 'Label', 'ComboBox', 'ProgressBar', 'Slider', 'ScrollBar'].includes(extension))
						node.setInstanceExtType(extension);
				}
				return node;
			}
		}
	}
	const node = create();
	if (!node) return;
	component.addChild(node);
	const lifted = liftDocumentToUamProject(doc).packages[0]!.resources[0]!;
	if (lifted.kind !== 'component') return;
	const template = lifted.component.displayList[0]!;
	if ('resource' in template && !template.resource.packageId) delete template.resource.packageId;
	return template;
}

function matches(node: UamDisplayNode, child: Child, asset: ResourceMatch | undefined, packageId: string) {
	return (
		node.kind === child.kind &&
		(!asset ||
			('resource' in node &&
				asset.resource.id === node.resource.resourceId &&
				asset.pkg.id === (node.resource.packageId || packageId)))
	);
}

// Unity's native extensions bind these children by name, without an explicit UAM reference.
const extensionMembers = new Map<string, string[]>([
	['Button', ['title', 'icon']],
	['Label', ['title', 'icon']],
	['ComboBox', ['title', 'icon']],
	['ProgressBar', ['title', 'bar', 'bar_v', 'ani']],
	['Slider', ['title', 'bar', 'bar_v', 'grip']],
	['ScrollBar', ['grip', 'bar', 'arrow1', 'arrow2']],
]);

function nativeReference(project: UamProject, panel: UamComponentResource, node: UamDisplayNode) {
	const extension = panel.component.properties.extensionType;
	if (extensionMembers.get(extension)?.includes(node.name))
		return blocker('node_referenced', `#${node.id}`, `Keep the native ${extension} member "${node.name}".`);
	if (node.name !== 'list') return;
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			const { extensionType, dropdown } = resource.component.properties;
			if (extensionType !== 'ComboBox' || !dropdown.startsWith('ui://')) continue;
			const source = resolveResource(project, dropdown);
			if ('code' in source) {
				if (source.code !== 'ambiguous') continue;
				// An ambiguous URL matters only if this definition is one of its candidates.
				const owner = project.packages.find((p) => p.resources.includes(panel));
				if (
					owner &&
					!('code' in resolveResource({ ...project, packages: [{ ...owner, resources: [panel] }] }, dropdown))
				)
					return source;
			} else if (source.resource === panel) {
				return blocker(
					'node_referenced',
					`#${node.id}`,
					`Keep the native list used by ComboBox ${pkg.name}/${resource.name}.`,
				);
			}
		}
	}
}

function referenced(project: UamProject, panel: UamComponentResource, node: UamDisplayNode) {
	const { id, name } = node;
	const { properties, displayList, relations, transitions, controllers } = panel.component;
	const targets = ({ targetNodeId }: { targetNodeId: string }) => targetNodeId === id;
	if (
		node.gears.length ||
		properties.mask === id ||
		properties.hitTest === id ||
		relations.some(targets) ||
		displayList.some((n) => n.relations.some(targets) || ('group' in n && n.group === id)) ||
		transitions.some((t) => t.items.some(targets)) ||
		controllers.some((c) => c.actions.some(targets))
	)
		return true;
	function definition(owner: UamPackage, ref: UamResourceRef) {
		const packages = ref.packageId ? project.packages.filter((p) => p.id === ref.packageId) : [owner];
		if (packages.length !== 1) return;
		const pkg = packages[0]!;
		const matches = pkg.resources.filter((r) => r.id === ref.resourceId);
		if (matches.length === 1) return { pkg, resource: matches[0]! };
	}
	// Unity resolves nested overrides by GetChildByPath, one component scope per segment.
	function touches(source: ResourceMatch | undefined, target: string) {
		const segments = target.split('.');
		if (!segments.includes(name) && !segments.includes(id)) return false;
		for (const [index, segment] of segments.entries()) {
			if (source?.resource.kind !== 'component') return true;
			if (source.resource === panel && (segment === name || segment === id)) return true;
			if (index === segments.length - 1) break;
			const matches = source.resource.component.displayList.filter((n) => n.name === segment);
			const nested = matches[0];
			if (matches.length !== 1 || nested?.kind !== 'component') return true;
			source = definition(source.pkg, nested.resource);
		}
		return false;
	}
	for (const pkg of project.packages)
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			if (resource.component.properties.customProperties.some((p) => touches({ pkg, resource }, p.target)))
				return true;
			for (const instance of resource.component.displayList) {
				if (instance.kind === 'list' || instance.kind === 'tree') {
					for (const item of instance.listItems) {
						if (!item.propertyOverrides?.length) continue;
						const source = resolveResource(project, item.url || instance.defaultItem);
						if (
							item.propertyOverrides.some((p) => touches('code' in source ? undefined : source, p.target))
						)
							return true;
					}
				}
				if (instance.kind === 'component' && instance.propertyOverrides?.length) {
					const source = definition(pkg, instance.resource);
					if (instance.propertyOverrides.some((p) => touches(source, p.target))) return true;
				}
			}
		}
	return false;
}

type NodePatch = Exclude<Patch, { kind: 'scale9' }>;
type SetProps = Extract<Patch, { kind: 'set' }>['props'];

// Text normalization and the XML writer may lowercase or omit opaque alpha.
function canonicalColor(color: string) {
	return color.toLowerCase().replace(/^#ff([a-f0-9]{6})$/, '#$1');
}

function changedProps(node: UamDisplayNode, props: SetProps): UamDisplayNodePropsUpdate {
	const changed: UamDisplayNodePropsUpdate = {};
	for (const [key, value] of Object.entries(props)) {
		if (key === 'position' && props.position?.x === node.position.x && props.position.y === node.position.y)
			continue;
		if (key === 'size' && props.size?.width === node.size.width && props.size.height === node.size.height) continue;
		if (key === 'color' && 'color' in node && canonicalColor(node.color) === canonicalColor(props.color!)) continue;
		if (node[key as keyof UamDisplayNode] === value) continue;
		if (key === 'color' && node.kind === 'image') {
			const { flip, fillMethod, fillOrigin, fillClockwise, fillAmount } = node;
			changed.imageProperties = { color: props.color!, flip, fillMethod, fillOrigin, fillClockwise, fillAmount };
		} else Object.assign(changed, { [key]: value });
	}
	return changed;
}

function binding(field: string) {
	switch (field) {
		case 'text':
		case 'color':
		case 'size':
			return field;
		case 'visible':
			return 'display';
		case 'position':
			return 'xy';
		default:
			return 'look';
	}
}

interface ChildBatch {
	project: UamProject;
	scope: UamComponentSelector;
	panel: UamComponentResource;
	plan: EditPlan;
	declarations: Child[];
	ordered: Set<Child>;
	assets: Map<Child, ResourceMatch>;
	patches: Patch[];
	saved(ref: string): UamDisplayNode | undefined;
}

export function editChildren({
	project,
	scope,
	panel,
	plan,
	declarations,
	ordered,
	assets,
	patches,
	saved,
}: ChildBatch) {
	const { operations, blockers } = plan;
	const list = [...panel.component.displayList];
	const names = new Map<string, UamDisplayNode>();
	const created = new Map<string, UamDisplayNode>();
	const ids = new Set(list.map((n) => n.id));
	let nextId = 0;
	const layouts = new Set<string>();
	const replacements = new Map<Child, UamDisplayNode>();
	const insertions = new Map<Child, string>();
	const indices = new Map<UamDisplayNode, number>();
	const sets = new Map<UamDisplayNode, SetProps>();
	const conflict = (ref: string) =>
		blockers.push(
			blocker(
				'intent_conflict',
				ref,
				'Use a unique compatible child or an explicit, non-conflicting structural edit.',
			),
		);
	for (const patch of patches) {
		if (patch.kind === 'replace') {
			const old = saved(patch.target);
			if (old) replacements.set(patch.child, old);
		}
		if (patch.kind === 'insert') insertions.set(patch.child, patch.target);
	}
	function target(ref: string) {
		return ref.startsWith('@') ? names.get(ref.slice(1)) : saved(ref);
	}
	function detach(node: UamDisplayNode) {
		const index = list.indexOf(node);
		if (index < 0) {
			conflict(node.name);
			return;
		}
		const native = nativeReference(project, panel, node);
		if (native) {
			blockers.push(native);
			return;
		}
		if (referenced(project, panel, node) || ('group' in node && node.group)) {
			blockers.push(
				blocker(
					'node_referenced',
					`#${node.id}`,
					'Resolve Gear, relations, groups, masks, overrides, actions and transition references first.',
				),
			);
			return;
		}
		list.splice(index, 1);
		operations.push({ kind: 'detachDisplayNode', selector: { ...scope, displayNodeId: node.id } });
		return index;
	}
	function attach(node: UamDisplayNode, atIndex: number) {
		list.splice(atIndex, 0, node);
		operations.push({ kind: 'attachDisplayNode', selector: scope, atIndex, node });
	}
	function add(child: Child) {
		const asset = assets.get(child);
		// Failed sources already have a diagnostic; continue checking independent declarations.
		if (!asset && (child.resource || ['image', 'movieClip', 'component'].includes(child.kind))) return;
		const source = asset?.resource.kind === 'component' ? asset.resource.component.properties : undefined;
		const anchorPivot = source?.pivotAsAnchor ? source.pivot : undefined;
		const old = replacements.get(child);
		const before = insertions.get(child);
		const anchor = before && target(before);
		if (before && !anchor) return;
		let index = anchor ? list.indexOf(anchor) : list.length;
		if (index < 0) return conflict(child.name);
		const expanded = childNames(child);
		if (expanded.length > 1 && list.some((node) => node.name === child.name)) return conflict(child.name);
		const existing: UamDisplayNode[] = [];
		for (const name of expanded) {
			if (!panel.component.displayList.some((n) => n.name === name)) continue;
			const result = saved(name);
			if (!result) return;
			if (old && old !== result) return conflict(name);
			if (!matches(result, child, asset, scope.packageId)) {
				if (old === result) continue;
				return conflict(name);
			}
			existing.push(result);
		}
		if (existing.length) {
			if (existing.length !== expanded.length || existing.some((n) => !list.includes(n)))
				return conflict(child.name);
			placeChildren(
				plan,
				panel.component.size,
				child,
				existing,
				true,
				anchorPivot,
				asset?.resource.kind === 'component' ? asset.resource.component.size : undefined,
			);
			for (const node of existing) names.set(node.name, node);
			return;
		}
		if (old) {
			if (names.get(old.name) === old) return conflict(old.name);
			const slot = detach(old);
			if (slot === undefined) return;
			index = slot;
		}
		const template = childTemplate(child, asset, scope.packageId);
		if (!template)
			return blockers.push(
				blocker(
					'unsupported_edit',
					child.name,
					'Use a supported display kind or reference a component resource.',
				),
			);
		const nodes = expanded.map((name) => {
			while (ids.has(`n${nextId}`)) nextId++;
			const id = `n${nextId++}`;
			const node = { ...structuredClone(template), name, id };
			names.set(name, node);
			created.set(id, node);
			if (child.layout) layouts.add(id);
			return node;
		});
		placeChildren(plan, panel.component.size, child, nodes, false, anchorPivot);
		for (const node of nodes) attach(node, index++);
	}
	for (const child of declarations) if (ordered.has(child)) add(child);
	for (const child of ordered) if (insertions.has(child) || replacements.has(child)) add(child);
	const structural = new Set<string>();
	function patchNode(patch: NodePatch) {
		if (patch.kind === 'insert' || patch.kind === 'replace') return;
		const node = target(patch.target);
		if (!node) return;
		if (!list.includes(node)) return conflict(patch.target);
		if (patch.kind === 'set') {
			const pending = sets.get(node) ?? {};
			if (Object.keys(patch.props).some((key) => Object.hasOwn(pending, key))) return conflict(patch.target);
			if (layouts.has(node.id) && (patch.props.position || patch.props.size)) return conflict(patch.target);
			if (node.kind === 'group')
				return blockers.push(
					blocker(
						'unsupported_edit',
						patch.target,
						'Edit group properties explicitly with the native group operation.',
					),
				);
			sets.set(node, { ...pending, ...patch.props });
			return;
		}
		if (structural.has(node.id)) return conflict(patch.target);
		structural.add(node.id);
		if (patch.kind === 'delete') {
			if (names.has(node.name) || sets.has(node)) return conflict(patch.target);
			detach(node);
			return;
		}
		if (patch.toIndex >= list.length)
			return blockers.push(
				blocker('invalid_property', patch.target, 'Use an index within the resulting display list.'),
			);
		indices.set(node, patch.toIndex);
		if (list.indexOf(node) !== patch.toIndex && detach(node) !== undefined) attach(node, patch.toIndex);
	}
	for (const patch of patches) if (patch.kind !== 'scale9') patchNode(patch);
	// A subsequent operation cannot silently undo an earlier insertion or move.
	if (!blockers.length) {
		for (const [node, index] of indices) if (list[index] !== node) conflict(`#${node.id}`);
		// Derive sibling groups from request order, not the traversal that attached them.
		const beforeAnchor = new Map<UamDisplayNode, string[]>();
		for (const [child, ref] of insertions) {
			const anchor = target(ref);
			if (!anchor) continue;
			const siblings = beforeAnchor.get(anchor) ?? [];
			siblings.push(...childNames(child));
			beforeAnchor.set(anchor, siblings);
		}
		// Each sibling carries its own contiguous predecessor group, including on replay.
		const inserted = new Set([...beforeAnchor.values()].flat().map((name) => names.get(name)!));
		const roots = [...beforeAnchor].filter(([node]) => !inserted.has(node));
		for (const [anchor, siblings] of roots) {
			let index = list.indexOf(anchor);
			const pending = [...siblings];
			while (pending.length) {
				const node = names.get(pending.pop()!);
				if (!node || list[--index] !== node || !inserted.delete(node)) {
					conflict(`#${anchor.id}`);
					break;
				}
				pending.push(...(beforeAnchor.get(node) ?? []));
			}
		}
		if (!blockers.length && inserted.size) conflict(panel.name);
	}
	for (const [node, props] of sets) {
		// XML omits opaque white. Canonicalize the merged patch for both attachments and replacements.
		if (node.kind === 'image' && props.color && canonicalColor(props.color) === '#ffffff') props.color = '#FFFFFF';
		const changed = changedProps(node, props);
		if (!Object.keys(changed).length) continue;
		if (created.has(node.id)) Object.assign(node, props);
		else
			operations.push({
				kind: 'setDisplayNodeProps',
				selector: { ...scope, displayNodeId: node.id },
				props: changed,
			});
	}
	function checkBindings() {
		for (const [node, props] of sets) {
			const owners = new Set(node.gears.map((g) => g.kind));
			for (const op of operations)
				if ((op.kind === 'addGear' || op.kind === 'updateGear') && op.selector.displayNodeId === node.id)
					owners.add(op.gear.kind);
			for (const field of Object.keys(props))
				if (owners.has(binding(field)) || (field === 'visible' && owners.has('display2')))
					blockers.push(
						blocker(
							'gear_conflict',
							`${node.name}.${field}`,
							'Choose a base value or a page override, not competing bindings.',
						),
					);
		}
	}
	return {
		list,
		created,
		checkBindings,
		target(ref: string) {
			const node = target(ref);
			if (node && !list.includes(node)) {
				conflict(ref);
				return;
			}
			return node;
		},
	};
}
