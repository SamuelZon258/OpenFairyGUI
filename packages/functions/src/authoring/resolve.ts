import type {
	UamComponentSelector,
	UamDisplayNodeSelector,
	UamPackage,
	UamProject,
	UamResource,
} from '@openfairygui/core/uam';
import type { Blocker } from './types.js';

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
	const nodes = resource.component.displayList;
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
	return { packageId, componentResourceId, displayNodeId: node.id };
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
	return match;
}
