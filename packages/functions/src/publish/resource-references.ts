import {
	GearType,
	TransitionActionType,
	parseURL,
	type Component,
	type Document,
	type GComponent,
	type Gear,
	type Package,
} from '@openfairygui/core';
import type { HasOptionalFont } from '../shared-types.js';

type PropertyOverrides = ReturnType<GComponent['getPropertyOverrides']>;

interface ReferenceItem {
	icon?: string | null;
	selectedIcon?: string | null;
	url?: string | null;
	propertyOverrides?: PropertyOverrides;
}

interface ReferenceTransitionItem {
	getActionType(): number;
	getStartValue(): unknown[];
	getEndValue(): unknown[];
}

interface ReferenceTransition {
	listItems?(): ReferenceTransitionItem[];
}

interface ReferenceChild extends HasOptionalFont {
	propertyType?: string;
	getPackageId?(): string;
	getSrc?(): string;
	getUrl?(): string;
	getClearOnPublish?(): boolean;
	getInstanceSound?(): string;
	getDefaultItem?(): string;
	getIcon?(): string;
	getSelectedIcon?(): string;
	getDropdown?(): string;
	getSound?(): string;
	getText?(): string;
	getAutoClearText?(): boolean;
	getInstanceIcon?(): string;
	getInstanceSelectedIcon?(): string;
	getVtScrollBarRes?(): string;
	getHzScrollBarRes?(): string;
	getHeaderRes?(): string;
	getFooterRes?(): string;
	getInstanceComboItems?(): Array<{ icon: string | null }>;
	getInstanceAutoClearItems?(): boolean;
	getListItems?(): ReferenceItem[];
	getAutoClearItems?(): boolean;
	getPropertyOverrides?(): PropertyOverrides;
	listGears?(): Gear[];
}

interface ReferenceComponent {
	listChildren(): ReferenceChild[];
	getAddedToStageSound?(): string;
	getRemovedFromStageSound?(): string;
	getDropdown?(): string;
	getHeaderRes?(): string;
	getFooterRes?(): string;
	getVtScrollBarRes?(): string;
	getHzScrollBarRes?(): string;
	getSound?(): string;
	getFont?(): string | string[] | null | undefined;
	listTransitions?(): ReferenceTransition[];
}

export interface PackageResourceReferences {
	localResourceIds: Set<string>;
	packageIds: Set<string>;
}

// Only these encoded fields can change IDs. Other URLs (gears, overrides,
// transition values, named URLs, etc.) must already name an emitted destination.
type ReferenceEncoding = 'literal' | 'local' | 'image';
interface ReferenceScan extends PackageResourceReferences {
	packages: Package[];
	visit?: (packageId: string, resourceId: string, encoding?: ReferenceEncoding) => void;
}

function addReference(
	target: ReferenceScan,
	ownerPackageId: string,
	packageId: string,
	resourceId: string,
	encoding: ReferenceEncoding = 'literal',
): void {
	target.visit?.(packageId, resourceId, encoding);
	if (!packageId || !resourceId) return;
	if (packageId === ownerPackageId) target.localResourceIds.add(resourceId);
	else target.packageIds.add(packageId);
}

function addUiReference(
	target: ReferenceScan,
	ownerPackageId: string,
	value: string | null | undefined,
	remap = false,
): void {
	if (!value?.startsWith('ui://')) return;
	const reference = value.slice(5);
	const slashIndex = reference.indexOf('/');
	if (slashIndex >= 0) {
		const prefix = reference.slice(0, slashIndex);
		const name = reference.slice(slashIndex + 1);
		const packages = target.packages.filter((pkg) => pkg.getId() === prefix || pkg.getName() === prefix);
		const pkg = packages[0];
		const resources = pkg
			?.listResources()
			.filter(
				(item) =>
					item.getId() === name || item.getName() === name || item.getName().replace(/\.[^.]+$/, '') === name,
			);
		if (packages.length > 1 || (resources && resources.length > 1))
			throw new Error(`publish: Ambiguous resource URL "${value}".`);
		// Without a document the scanner only sees the owner. Preserve explicit external IDs.
		addReference(target, ownerPackageId, pkg?.getId() ?? prefix, resources?.[0]?.getId() ?? name);
		return;
	}
	if (reference.length > 8) {
		addReference(target, ownerPackageId, reference.slice(0, 8), reference.slice(8), remap ? 'local' : 'literal');
	} else target.visit?.('', reference);
}

function addTextReferences(
	target: ReferenceScan,
	ownerPackageId: string,
	value: string | null | undefined,
	remap = false,
): void {
	if (!value) return;
	for (const match of value.matchAll(/ui:\/\/(?:[0-9a-z_-]+\/[0-9a-z_-]+|[0-9a-z]{9,})/giu)) {
		addUiReference(target, ownerPackageId, match[0], remap);
	}
}

function addUnknownReferences(target: ReferenceScan, ownerPackageId: string, value: unknown): void {
	if (Array.isArray(value)) {
		for (const entry of value) addUnknownReferences(target, ownerPackageId, entry);
		return;
	}
	if (typeof value === 'string') {
		// Gear and override text can start with a URL immediately followed by inline markup.
		if (value.startsWith('ui://') && !/[\s<>[\]"']/.test(value) && !value.includes('ui://', 5)) {
			addUiReference(target, ownerPackageId, value);
		} else addTextReferences(target, ownerPackageId, value);
	}
}

function addOverrideReferences(target: ReferenceScan, ownerPackageId: string, overrides?: PropertyOverrides): void {
	for (const { propertyId, value } of overrides ?? []) {
		if (propertyId === 1) addUiReference(target, ownerPackageId, value);
		else addUnknownReferences(target, ownerPackageId, value);
	}
}

function addFontReferences(
	target: ReferenceScan,
	ownerPackageId: string,
	value: string | string[] | null | undefined,
	doc?: Document,
): void {
	for (const entry of Array.isArray(value) ? value : [value]) {
		const reference = entry ? parseURL(entry) : null;
		const resource =
			reference && doc?.getRoot().getPackageById(reference.packageId)?.getResourceById(reference.resourceId);
		if (resource?.propertyType === 'FontResource' && resource.isExternalFont()) continue;
		addUiReference(target, ownerPackageId, entry);
	}
}

function collectComponentReferences(
	target: ReferenceScan,
	ownerPackageId: string,
	component: Component,
	doc?: Document,
): void {
	const referenceComponent = component as unknown as ReferenceComponent;
	for (const child of referenceComponent.listChildren()) {
		const sourceId = child.getSrc?.();
		const sourcePackageId = child.getPackageId?.()?.trim() || ownerPackageId;
		if (sourceId?.startsWith('ui://')) addUiReference(target, ownerPackageId, sourceId);
		else if (sourceId)
			addReference(
				target,
				ownerPackageId,
				sourcePackageId,
				sourceId,
				child.propertyType === 'GImage' ? 'image' : 'local',
			);
		else if (sourcePackageId !== ownerPackageId) target.visit?.(sourcePackageId, '');
		if (sourcePackageId !== ownerPackageId) target.packageIds.add(sourcePackageId);

		addFontReferences(target, ownerPackageId, child.getFont?.(), doc);
		if (!child.getAutoClearText?.()) addTextReferences(target, ownerPackageId, child.getText?.(), true);
		for (const reference of [
			child.getClearOnPublish?.() ? undefined : child.getUrl?.(),
			child.getDefaultItem?.(),
			child.getIcon?.(),
			child.getSelectedIcon?.(),
			child.getDropdown?.(),
			child.getSound?.(),
			child.getInstanceSound?.(),
			child.getInstanceIcon?.(),
			child.getInstanceSelectedIcon?.(),
			child.getVtScrollBarRes?.(),
			child.getHzScrollBarRes?.(),
			child.getHeaderRes?.(),
			child.getFooterRes?.(),
		]) {
			addUiReference(target, ownerPackageId, reference, true);
		}
		for (const item of child.getInstanceAutoClearItems?.() ? [] : (child.getInstanceComboItems?.() ?? [])) {
			addUiReference(target, ownerPackageId, item.icon, true);
		}
		for (const item of child.getAutoClearItems?.() ? [] : (child.getListItems?.() ?? [])) {
			addUiReference(target, ownerPackageId, item.icon, true);
			addUiReference(target, ownerPackageId, item.selectedIcon, true);
			addUiReference(target, ownerPackageId, item.url, true);
			addOverrideReferences(target, ownerPackageId, item.propertyOverrides);
		}
		addOverrideReferences(target, ownerPackageId, child.getPropertyOverrides?.());
		for (const gear of child.listGears?.() ?? []) {
			if (gear.getGearType() === GearType.Icon) {
				for (const value of [...Object.values(gear.getPageValues()), gear.getDefaultValue()]) {
					if (typeof value === 'string') addUiReference(target, ownerPackageId, value);
				}
				continue;
			}
			const values =
				gear.getGearType() === GearType.Text ? Object.values(gear.getPageValues()) : gear.getValues();
			addUnknownReferences(target, ownerPackageId, values);
			addUnknownReferences(target, ownerPackageId, gear.getDefaultValue?.());
		}
	}

	addFontReferences(target, ownerPackageId, referenceComponent.getFont?.(), doc);
	addUiReference(target, ownerPackageId, referenceComponent.getAddedToStageSound?.());
	addUiReference(target, ownerPackageId, referenceComponent.getRemovedFromStageSound?.());
	for (const reference of [
		referenceComponent.getDropdown?.(),
		referenceComponent.getHeaderRes?.(),
		referenceComponent.getFooterRes?.(),
		referenceComponent.getVtScrollBarRes?.(),
		referenceComponent.getHzScrollBarRes?.(),
		referenceComponent.getSound?.(),
	]) {
		addUiReference(target, ownerPackageId, reference, true);
	}
	for (const transition of referenceComponent.listTransitions?.() ?? []) {
		for (const item of transition.listItems?.() ?? []) {
			const action = item.getActionType();
			for (const endpoint of [item.getStartValue(), item.getEndValue()]) {
				// The binary encoder uses only the first field for these URLs; Sound also carries volume.
				if (action === TransitionActionType.Icon || action === TransitionActionType.Sound) {
					const url = endpoint[0];
					if (typeof url === 'string') addUiReference(target, ownerPackageId, url);
				} else addUnknownReferences(target, ownerPackageId, endpoint);
			}
		}
	}
}

/** Keep the component and external item identities that the package-level summary collapses. */
export function visitComponentReferences(
	doc: Document,
	pkg: Package,
	component: Component,
	visit: NonNullable<ReferenceScan['visit']>,
) {
	collectComponentReferences(
		{ packages: doc.getRoot().listPackages(), localResourceIds: new Set(), packageIds: new Set(), visit },
		pkg.getId(),
		component,
		doc,
	);
}

/**
 * Enumerates package-local resource IDs and external package IDs referenced by
 * component content. Callers retain policy decisions such as atlas selection
 * and dependency ordering.
 */
export function collectPackageResourceReferences(pkg: Package, doc?: Document): PackageResourceReferences {
	const references: ReferenceScan = {
		packages: doc?.getRoot().listPackages() ?? [pkg],
		localResourceIds: new Set<string>(),
		packageIds: new Set<string>(),
	};
	const excludedResourceIds = new Set(pkg.getSourceAtlasSettings().excludedResourceIds);
	for (const resource of pkg.listResources()) {
		if (resource.propertyType === 'Component' && !excludedResourceIds.has(resource.getId())) {
			collectComponentReferences(references, pkg.getId(), resource, doc);
		}
	}
	return { localResourceIds: references.localResourceIds, packageIds: references.packageIds };
}
