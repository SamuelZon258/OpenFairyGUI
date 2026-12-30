import { ButtonMode, parseURL, TransitionActionType } from '@openfairygui/core';
import {
	validateUamReferences,
	type UamComponentModel,
	type UamControllerModel,
	type UamDisplayNode,
	type UamComponentPropertyOverride,
	type UamListProperties,
	type UamPackage,
	type UamProject,
	type UamResource,
} from '@openfairygui/core/uam';
import { titleColorSource, nativeMember, resolveResource, type ResourceMatch } from './resolve.js';

export interface IndexKey {
	projectId: string;
	branch: string;
	digest: string;
}

/** Physical source, not the base ID that may be used to reference it. */
export interface ResourceIdentity {
	packageId: string;
	resourceId: string;
	branch: string;
}

export type ReuseCapability =
	| 'button'
	| 'title'
	| 'titleColor'
	| 'icon'
	| 'scale9'
	| 'tile'
	| 'controller'
	| 'transition';

export interface IndexedResource {
	identity: ResourceIdentity;
	referenceId: string;
	packageName: string;
	path: string;
	name: string;
	kind: UamResource['kind'];
	exported: boolean;
	/** Export visibility of the reference, including the base and any required image slots. */
	crossPackage: boolean;
	size?: [number, number];
	buttonMode?: ButtonMode;
	capabilities: ReuseCapability[];
	restrictions: string[];
	/** One entry per resolved reference, including repeated uses by one component. */
	dependencies: ResourceIdentity[];
	consumers: ResourceIdentity[];
	settingsReferenceCount: number;
	/** Cross-package cycle edges, excluding proven native external font fields. */
	packageDependencies: string[];
}

type Frequency<T> = { value: T; count: number }[];
export interface ProjectIndex {
	key: IndexKey;
	packageIds: string[];
	/** Scope checks for creation and explicit replay ownership, never host authority. */
	packages: { id: string; name: string; occupiedRootNames: string[] }[];
	components: {
		identity: ResourceIdentity;
		extensionType: string;
		controllers: (Pick<UamControllerModel, 'name' | 'homePageType' | 'homePage'> & {
			pages: { id: string; name: string }[];
		})[];
		children: {
			id: string;
			name: string;
			kind: UamDisplayNode['kind'];
			unrestrictedDisplay: boolean;
			resourceId?: string;
			packageId?: string;
		}[];
	}[];
	resources: IndexedResource[];
	style: { font?: string; fontSize?: number; color?: string };
	/** Explicit common settings that cannot be represented safely. Never infer a replacement for these fields. */
	styleRestrictions: ('font' | 'fontSize' | 'textColor')[];
	patterns: {
		fonts: Frequency<string>;
		fontSizes: Frequency<number>;
		colors: Frequency<string>;
		layouts: Frequency<string>;
		controllers: Frequency<string>;
		transitions: Frequency<string>;
	};
}

function compare(a: string, b: string) {
	return a === b ? 0 : a < b ? -1 : 1;
}
function frequency<T extends string | number>() {
	const counts = new Map<T, number>();
	return {
		add(value: T) {
			counts.set(value, (counts.get(value) ?? 0) + 1);
		},
		list() {
			return Array.from(counts, ([value, count]) => ({ value, count })).sort(
				(a, b) => b.count - a.count || compare(String(a.value), String(b.value)),
			);
		},
	};
}

// Keep family punctuation, but not external locations, authentication data or control characters.
function fontName(value?: string) {
	if (typeof value !== 'string' || !value.trim()) return;
	const local = value.startsWith('ui://');
	const name = local ? value.slice(5) : value;
	if (/[\p{C}\p{Zl}\p{Zp}:?=\\<>]/u.test(name) || /^\s*(?:Bearer|Basic)\s/i.test(name)) return;
	if (local ? !/^[^/@#]+(?:\/[^/@#]+)?$/.test(name) : name.includes('/')) return;
	return value;
}

function styles(project: UamProject, sources: ResourceMatch[]) {
	const fonts = frequency<string>(),
		fontSizes = frequency<number>(),
		colors = frequency<string>();
	const layouts = frequency<string>(),
		controllers = frequency<string>(),
		transitions = frequency<string>();
	const color = (s?: string) =>
		typeof s === 'string' && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(s) ? s.toLowerCase() : undefined;
	const size = (n?: number) => (n && Number.isFinite(n) && n > 0 ? n : undefined);
	for (const { resource } of sources) {
		if (resource.kind !== 'component') continue;
		for (const node of resource.component.displayList) {
			if ('layout' in node) layouts.add(`${node.kind}:${node.layout}`);
			if ('font' in node) {
				if (fontName(node.font)) fonts.add(node.font);
				if (size(node.fontSize)) fontSizes.add(node.fontSize);
				const tint = color(node.color);
				if (tint) colors.add(tint);
			}
		}
		for (const controller of resource.component.controllers)
			controllers.add(
				`${controller.pages.length} pages:${controller.actions.map((a) => a.actionType).join(',')}`,
			);
		for (const transition of resource.component.transitions)
			transitions.add(
				`${transition.fps}fps:${transition.items.map((i) => `${i.actionType}@${i.time}+${i.duration}`).join(',')}`,
			);
	}
	const patterns = {
		fonts: fonts.list(),
		fontSizes: fontSizes.list(),
		colors: colors.list(),
		layouts: layouts.list(),
		controllers: controllers.list(),
		transitions: transitions.list(),
	};
	const common = project.settings.common;
	const style: ProjectIndex['style'] = {};
	const styleRestrictions: ProjectIndex['styleRestrictions'] = [];
	const selectedFont = common?.font === undefined ? patterns.fonts[0]?.value : fontName(common.font);
	const selectedSize = common?.fontSize === undefined ? patterns.fontSizes[0]?.value : size(common.fontSize);
	const selectedColor = common?.textColor === undefined ? patterns.colors[0]?.value : color(common.textColor);
	if (selectedFont) style.font = selectedFont;
	else if (common?.font !== undefined) styleRestrictions.push('font');
	if (selectedSize) style.fontSize = selectedSize;
	else if (common?.fontSize !== undefined) styleRestrictions.push('fontSize');
	if (selectedColor) style.color = selectedColor;
	else if (common?.textColor !== undefined) styleRestrictions.push('textColor');
	return { patterns, style, styleRestrictions };
}

interface Source extends ResourceMatch {
	base: UamResource;
	crossPackage: boolean;
	restrictions: Set<string>;
}

function group<T>(items: T[], key: (item: T) => string) {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const id = key(item);
		const list = groups.get(id) ?? [];
		list.push(item);
		groups.set(id, list);
	}
	return groups;
}

// Slots belong to this package, not project.branches. Never infer a replacement from the name alone.
function activeSources(pkg: UamPackage, branch: string): Source[] {
	const sources: Source[] = [];
	const ids = group(pkg.resources, (r) => r.id);
	const byPath = group(pkg.resources, (r) => JSON.stringify([r.kind, r.path, r.name]));
	const excluded = new Set(pkg.publish?.excludedResourceIds);
	const duplicateSlots = new Set(pkg.branchNames).size !== pkg.branchNames.length;
	for (const family of byPath.values()) {
		const branches = group(family, (r) => r.branch);
		const bases = branches.get('') ?? [];
		const selected = branches.get(branch) ?? bases;
		for (const resource of selected) {
			const base = bases.length === 1 ? bases[0] : resource;
			const restrictions = new Set<string>();
			if (
				selected.length !== 1 ||
				bases.length > 1 ||
				[base, resource].some((r) => !r.id || ids.get(r.id)?.length !== 1)
			)
				restrictions.add('ambiguous_identity');
			if (duplicateSlots || (resource.branch && !pkg.branchNames.includes(resource.branch)))
				restrictions.add('branch_mapping');
			if (resource.branch && resource.branchItemIds.some(Boolean)) restrictions.add('branch_mapping');
			if (!base.branch) {
				for (const [i, id] of base.branchItemIds.entries()) {
					if (!id) continue;
					const matches = branches.get(pkg.branchNames[i]);
					if (matches?.length !== 1 || matches[0].id !== id || ids.get(id)?.length !== 1)
						restrictions.add('branch_mapping');
				}
				if (resource !== base && base.branchItemIds[pkg.branchNames.indexOf(branch)] !== resource.id)
					restrictions.add('branch_mapping');
			}
			if (excluded.has(base.id) || excluded.has(resource.id)) restrictions.add('excluded');
			// Core checks every slot of a cross-package base image, including inactive variants.
			const crossPackage =
				base.exported &&
				resource.exported &&
				(resource.kind !== 'image' || family.every((r) => r.exported && !excluded.has(r.id)));
			sources.push({ pkg, base, resource, crossPackage, restrictions });
		}
	}
	return sources;
}

function describe(project: UamProject, source: Source): IndexedResource {
	const { pkg, base, resource } = source;
	const { kind, branch, id, name, path } = resource;
	const entry: IndexedResource = {
		identity: { packageId: pkg.id, resourceId: id, branch },
		referenceId: base.id,
		packageName: pkg.name,
		path,
		name,
		kind,
		exported: resource.exported,
		crossPackage: source.crossPackage,
		capabilities: [],
		restrictions: [],
		dependencies: [],
		consumers: [],
		settingsReferenceCount: 0,
		packageDependencies: [],
	};
	const size = resource.kind === 'component' ? resource.component.size : resource.dimensions;
	if (size && [size.width, size.height].every((n) => Number.isFinite(n) && n > 0))
		entry.size = [size.width, size.height];
	if (resource.kind === 'component') {
		const { properties, controllers, transitions } = resource.component;
		if (
			properties.extensionType === 'Button' &&
			[ButtonMode.Common, ButtonMode.Check, ButtonMode.Radio].includes(properties.buttonMode)
		) {
			entry.capabilities.push('button');
			entry.buttonMode = properties.buttonMode;
			if (titleColorSource(resource)) entry.capabilities.push('titleColor');
		}
		for (const member of ['title', 'icon'] as const) {
			const supported = nativeMember(project, source, member);
			if (supported === true) entry.capabilities.push(member);
			else if (supported) source.restrictions.add('ambiguous_member');
		}
		if (controllers.some((c) => c.pages.length > 0)) entry.capabilities.push('controller');
		if (transitions.some((t) => t.items.length > 0)) entry.capabilities.push('transition');
	}
	if (resource.kind === 'image' && entry.size) {
		const { scaleOption, scale9Grid: grid } = resource.image;
		if (scaleOption === 2) entry.capabilities.push('tile');
		if (
			scaleOption === 1 &&
			grid &&
			grid.every(Number.isInteger) &&
			grid[0] >= 0 &&
			grid[1] >= 0 &&
			grid[2] > 0 &&
			grid[3] > 0 &&
			grid[0] + grid[2] <= entry.size[0] &&
			grid[1] + grid[3] <= entry.size[1]
		)
			entry.capabilities.push('scale9');
	}
	return entry;
}

// A named URL can contain brackets. Tokenize embedded text only, never a typed Icon or Sound field.
function visitComponentUrls(
	component: UamComponentModel,
	visit: (value: string, expected?: readonly UamResource['kind'][]) => void,
) {
	const visual = ['image', 'movieClip', 'component', 'spine', 'dragonBones'] as const;
	function text(value: unknown) {
		if (typeof value === 'string') for (const [url] of value.matchAll(/ui:\/\/[^\s"'<>()[\]{}]*/g)) visit(url);
		else if (Array.isArray(value)) for (const item of value) text(item);
	}
	function icon(value?: string | null) {
		if (value) visit(value, visual);
	}
	function overrides(items?: UamComponentPropertyOverride[]) {
		for (const item of items ?? []) {
			if (item.propertyId === 1) icon(item.value);
			else text(item.value);
		}
	}
	function pane(props: UamComponentModel['properties'] | UamListProperties) {
		for (const value of [props.headerRes, props.footerRes, props.vtScrollBarRes, props.hzScrollBarRes])
			if (value) visit(value, ['component']);
	}
	const { properties, displayList, transitions } = component;
	pane(properties);
	for (const value of [properties.showSound, properties.hideSound, properties.sound])
		if (value) visit(value, ['sound']);
	if (properties.dropdown) visit(properties.dropdown, ['component']);
	if (properties.designImage) visit(properties.designImage, ['image']);
	for (const node of displayList) {
		if ('font' in node) {
			if (node.font.startsWith('ui://')) visit(node.font, ['font']);
			text(node.text);
		}
		if ('url' in node) icon(node.url);
		if (node.kind === 'list' || node.kind === 'tree') {
			pane(node);
			if (node.src.startsWith('ui://')) visit(node.src, ['component']);
			if (node.defaultItem) visit(node.defaultItem, ['component']);
			for (const item of node.listItems) {
				if (item.url) visit(item.url, ['component']);
				icon(item.icon);
				icon(item.selectedIcon);
				overrides(item.propertyOverrides);
			}
		}
		if (node.kind === 'component') overrides(node.propertyOverrides);
		const overlay = node.kind === 'component' ? node.instanceProperties : node;
		if (overlay) {
			if ('sound' in overlay && overlay.sound) visit(overlay.sound, ['sound']);
			if ('icon' in overlay) icon(overlay.icon);
			if ('selectedIcon' in overlay) icon(overlay.selectedIcon);
			if ('icons' in overlay) for (const value of overlay.icons) icon(value);
			if ('extensionType' in overlay && overlay.extensionType === 'ComboBox')
				for (const item of overlay.items) icon(item.icon);
		}
		for (const gear of node.gears) {
			if (gear.kind === 'icon') {
				icon(gear.defaultValue?.icon);
				for (const state of gear.states) icon(state.value?.icon);
			} else if (gear.kind === 'text') {
				text(gear.defaultValue?.text);
				for (const state of gear.states) text(state.value?.text);
			}
		}
	}
	for (const transition of transitions)
		for (const item of transition.items)
			for (const endpoint of [item.startValue, item.endValue]) {
				if (item.actionType === TransitionActionType.Sound || item.actionType === TransitionActionType.Icon) {
					const url = endpoint[0];
					if (typeof url === 'string' && url)
						visit(url, item.actionType === TransitionActionType.Sound ? ['sound'] : visual);
				} else text(endpoint);
			}
}

function externalFont(resource: UamResource) {
	return resource.kind === 'font' && /\.(?:ttf|ttc|otf)$/i.test(resource.fileName ?? '');
}

// This is a source index, not a publish-only scan: retain saved Gear pages, overrides,
// list items and transition endpoints even when the current page does not display them.
function references(project: UamProject, sources: Source[], resources: IndexedResource[]) {
	const key = (pkg: string, id: string) => JSON.stringify([pkg, id]);
	const targets = new Map<string, number>();
	for (const [i, { pkg, resource, base }] of sources.entries()) {
		for (const id of new Set([resource.id, base.id])) {
			const identity = key(pkg.id, id);
			targets.set(identity, targets.has(identity) ? -1 : i);
		}
	}
	for (const { packageId, resourceId } of validateUamReferences(project)) {
		if (!packageId || !resourceId) continue;
		const index = targets.get(key(packageId, resourceId));
		if (index !== undefined && index >= 0 && sources[index].resource.id === resourceId)
			sources[index].restrictions.add('invalid_reference');
	}
	// Settings have no resource owner. Count only exact resolved URLs, not their paths or surrounding data.
	const settings = new Set<object>([project.settings]);
	for (const object of settings) {
		for (const { value } of Object.values(Object.getOwnPropertyDescriptors(object))) {
			if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) settings.add(value);
			if (typeof value !== 'string' || !value.startsWith('ui://')) continue;
			const match = resolveResource(project, value);
			if ('code' in match) continue;
			const index = targets.get(key(match.pkg.id, match.resource.id));
			if (index !== undefined && index >= 0) resources[index].settingsReferenceCount++;
		}
	}
	const parents = sources.map((): number[] => []);
	for (const [i, { pkg, resource, restrictions }] of sources.entries()) {
		const owner = resources[i];
		const packages = new Set<string>();
		function link(packageId: string, id: string, externalFontField = false) {
			const index = targets.get(key(packageId, id));
			if (!id || index === undefined || index < 0) {
				restrictions.add('unresolved_dependency');
				return;
			}
			const target = resources[index];
			if (packageId !== pkg.id && !target.crossPackage) restrictions.add('private_dependency');
			if (packageId !== pkg.id && !externalFontField) packages.add(packageId);
			owner.dependencies.push(target.identity);
			target.consumers.push(owner.identity);
			parents[index].push(i);
			return sources[index].resource;
		}
		if (resource.kind === 'component') {
			for (const node of resource.component.displayList) {
				if ('resource' in node) {
					const target = link(node.resource.packageId || pkg.id, node.resource.resourceId);
					if (
						node.kind === 'component' &&
						node.instanceProperties &&
						target?.kind === 'component' &&
						node.instanceProperties.extensionType !== target.component.properties.extensionType
					)
						restrictions.add('extension_mismatch');
				} else if ('packageId' in node) {
					const target = link(node.packageId || pkg.id, node.src);
					if (
						target?.kind === 'component' &&
						target.component.properties.extensionType !== node.kind[0].toUpperCase() + node.kind.slice(1)
					)
						restrictions.add('extension_mismatch');
				} else if ('src' in node && node.src && !node.src.startsWith('ui://')) {
					if (link(pkg.id, node.src)?.kind !== 'component') restrictions.add('invalid_reference');
				}
			}
			visitComponentUrls(resource.component, (url, expected) => {
				if (!url.startsWith('ui://')) {
					restrictions.add('external_dependency');
					return;
				}
				const match = resolveResource(project, url);
				if ('code' in match)
					restrictions.add(match.code === 'ambiguous' ? 'ambiguous_dependency' : 'unresolved_dependency');
				else {
					// Native publication replaces an exact ID URL in a font field with the family name.
					const font = expected?.[0] === 'font' && externalFont(match.resource) && parseURL(url);
					const target = link(
						match.pkg.id,
						match.resource.id,
						!!font && font.packageId === match.pkg.id && font.resourceId === match.resource.id,
					);
					if (target && expected && !expected.includes(target.kind)) restrictions.add('invalid_reference');
				}
			});
		} else if (resource.kind === 'font') {
			const texture = resource.metadata?.textureId;
			if (typeof texture === 'string' && texture) link(pkg.id, texture);
			// The complete glyph dependency set is in the .fnt bytes, outside this projection.
			if (!externalFont(resource)) restrictions.add('glyphs_unverified');
		} else if (resource.kind === 'spine' || resource.kind === 'dragonBones') {
			const ids = resource.metadata?.requireIds;
			if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) for (const id of ids) link(pkg.id, id);
			else restrictions.add('unresolved_dependency');
		}
		owner.packageDependencies = [...packages].sort();
	}
	// Remove leaves first. Remaining nodes are cycles or depend on them. Iterative even on deep graphs.
	const remaining = resources.map((r) => r.dependencies.length);
	const queue = remaining.flatMap((count, i) => (count ? [] : [i]));
	for (const child of queue)
		for (const parent of parents[child]) {
			if (sources[child].restrictions.size) sources[parent].restrictions.add('dependency_blocked');
			if (!--remaining[parent]) queue.push(parent);
		}
	for (const [i, source] of sources.entries()) {
		if (remaining[i]) source.restrictions.add('dependency_cycle');
		resources[i].restrictions = [...source.restrictions].sort();
	}
}

// Look/Text Gears cannot undo a hidden base or a Display binding that excludes a page.
function unrestrictedDisplay(component: UamComponentModel, node: UamDisplayNode): boolean {
	return (
		node.visible &&
		node.gears.every((gear) => {
			if ((gear.kind !== 'display' && gear.kind !== 'display2') || !gear.visibleOnPageIds.length) return true;
			const controller = component.controllers.find((c) => c.name === gear.controllerName);
			return (
				!!controller?.pages.length && controller.pages.every((page) => gear.visibleOnPageIds.includes(page.id))
			);
		})
	);
}

/** Pure projection of a readable snapshot. Only the host can attest to the supplied digest. */
export function indexProject(project: UamProject, { projectId, branch, digest }: IndexKey): ProjectIndex {
	if (
		!projectId?.trim() ||
		projectId !== project.projectId ||
		!digest?.trim() ||
		typeof branch !== 'string' ||
		(branch !== '' && project.branches.filter((b) => b === branch).length !== 1)
	)
		throw new RangeError('Use the saved project ID, a unique branch and a content digest.');
	const packageIds = project.packages.map((p) => p.id).sort();
	if (packageIds.includes('') || new Set(packageIds).size !== packageIds.length)
		throw new RangeError('Use unique package IDs.');
	const sources = project.packages.flatMap((pkg) => activeSources(pkg, branch));
	sources.sort(
		(a, b) =>
			compare(a.pkg.id, b.pkg.id) ||
			compare(a.resource.id, b.resource.id) ||
			compare(a.resource.path, b.resource.path),
	);
	// Native title/icon forwarding must follow the active definition, including nested base IDs.
	const active = new Map<UamResource, UamResource>();
	for (const { base, resource } of sources) active.set(base, resource);
	const effective = {
		...project,
		packages: project.packages.map((pkg) => ({
			...pkg,
			resources: pkg.resources.map((r) => {
				const override = active.get(r);
				return override?.kind === 'component' && override !== r ? { ...override, id: r.id } : r;
			}),
		})),
	};
	const resources = sources.map((source) => {
		const entry = describe(effective, source);
		const { base, resource, restrictions } = source;
		if (base === resource) return entry;
		// childTemplate instantiates the referenced base, not the active source used for discovery.
		const reference = describe(project, { ...source, resource: base });
		if (entry.size && (entry.size[0] !== reference.size?.[0] || entry.size[1] !== reference.size?.[1]))
			restrictions.add('reference_size_mismatch');
		if (
			(base.kind === 'component' &&
				resource.kind === 'component' &&
				base.component.properties.extensionType !== resource.component.properties.extensionType) ||
			entry.buttonMode !== reference.buttonMode ||
			entry.capabilities.some((capability) => !reference.capabilities.includes(capability))
		)
			restrictions.add('reference_behavior_mismatch');
		return entry;
	});
	references(project, sources, resources);
	// Named creation resolves across physical branches, not just active reuse candidates.
	const packages = project.packages
		.map(({ id, name, resources }) => ({
			id,
			name,
			occupiedRootNames: [...new Set(resources.filter((r) => /^\/*$/.test(r.path)).map((r) => r.name))].sort(),
		}))
		.sort((a, b) => compare(a.id, b.id));
	const components = sources.flatMap(({ resource, pkg }, i) =>
		resource.kind === 'component'
			? [
					{
						identity: resources[i].identity,
						extensionType: resource.component.properties.extensionType,
						controllers: resource.component.controllers.map(({ name, homePageType, homePage, pages }) => ({
							name,
							homePageType,
							homePage,
							pages: pages.map(({ id, name }) => ({ id, name })),
						})),
						children: resource.component.displayList.map((node) => ({
							id: node.id,
							name: node.name,
							kind: node.kind,
							unrestrictedDisplay: unrestrictedDisplay(resource.component, node),
							...('resource' in node && {
								resourceId: node.resource.resourceId,
								packageId: node.resource.packageId || pkg.id,
							}),
						})),
					},
				]
			: [],
	);
	return {
		key: { projectId, branch, digest },
		packageIds,
		packages,
		components,
		resources,
		...styles(project, sources),
	};
}
