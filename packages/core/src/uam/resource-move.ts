import { TransitionActionType } from '../constants.js';
import { normalizeResourceFolderPath } from '../utils/resource-folder.js';
import type { UamComponentResource, UamPackage, UamProject, UamResource } from './model.js';
import { normalizeUamProject } from './normalize.js';
import { isSafeBranchName } from './preflight/values.js';
import { primaryResourceFileName } from './preflight/resources.js';
import { validateUamReferences } from './reference-validation.js';
import type { UamResourceMoveOperation } from './transaction-shared.js';
import { asTransactionError } from './transaction-shared.js';
import { validateUamProject } from './validate.js';

type Target = { pkg: UamPackage; resource: UamResource };

function unique<T>(matches: T[], label: string): T {
	if (matches.length !== 1) throw new Error(`Missing or ambiguous ${label}.`);
	return matches[0]!;
}

function resolve(project: UamProject, packageId: string, id: string): Target {
	const pkg = unique(
		project.packages.filter((item) => item.id === packageId),
		`package ${packageId}`,
	);
	const resource = unique(
		pkg.resources.filter((item) => item.id === id),
		`resource ${packageId}/${id}`,
	);
	return { pkg, resource };
}

function resolveUrl(project: UamProject, url: string): Target {
	const key = url.slice(5);
	const slash = key.indexOf('/');
	if (slash < 0) {
		const matches = project.packages
			.filter((pkg) => key.startsWith(pkg.id))
			.sort((a, b) => b.id.length - a.id.length);
		const pkg = matches[0];
		if (!pkg || matches.slice(1).some((item) => item.resources.some((r) => item.id + r.id === key)))
			throw new Error(`Ambiguous or missing ${url}.`);
		return resolve(project, pkg.id, key.slice(pkg.id.length));
	}
	const prefix = key.slice(0, slash);
	const name = key.slice(slash + 1);
	const pkg = unique(
		project.packages.filter((p) => p.name === prefix || p.id === prefix),
		url,
	);
	const resource = unique(
		pkg.resources.filter((r) => r.id === name || r.name === name || r.name.replace(/\.[^.]+$/, '') === name),
		url,
	);
	return { pkg, resource };
}

function fileName(resource: UamResource): string {
	return resource.kind === 'component' ? `${resource.name}.xml` : primaryResourceFileName(resource);
}

function filePath(resource: UamResource): string {
	return normalizeResourceFolderPath(resource.path) + fileName(resource);
}

function checkDestination(pkg: UamPackage, resource: UamResource, path: string): void {
	const folder = normalizeResourceFolderPath(path);
	if (
		!path ||
		(path !== folder && `${path}/` !== folder) ||
		![...folder.split('/').filter(Boolean), fileName(resource)].every(
			(part) =>
				isSafeBranchName(part) &&
				!/[<>"|?*]/.test(part) &&
				!Array.from(part).some((char) => char.charCodeAt(0) < 32),
		)
	)
		throw new Error(`Unsafe resource path ${path}.`);
	const target = (folder + fileName(resource)).toLowerCase();
	if (
		target === '/package.xml' ||
		target === '/package_branch.xml' ||
		pkg.folders.some((item) => item.path.toLowerCase().startsWith(`${target}/`))
	)
		throw new Error(`Destination conflict at ${target}.`);
	for (const item of pkg.resources) {
		if (item === resource) continue;
		const current = filePath(item).toLowerCase();
		if (
			item.id === resource.id ||
			current === target ||
			target.startsWith(`${current}/`) ||
			current.startsWith(`${target}/`) ||
			(item.kind === resource.kind && item.name === resource.name)
		)
			throw new Error(`Destination conflict for ${pkg.id}/${resource.id} at ${target}.`);
	}
}

function checkCycles(edges: Map<string, Set<string>>): void {
	const active = new Set<string>();
	const done = new Set<string>();
	function visit(id: string): void {
		if (active.has(id)) throw new Error(`Circular dependency at ${id}.`);
		if (done.has(id)) return;
		active.add(id);
		for (const child of edges.get(id) ?? []) visit(child);
		active.delete(id);
		done.add(id);
	}
	for (const id of edges.keys()) visit(id);
}

/** Only exact, typed URL fields can be rewritten. Never replace substrings in free text or extension data. */
function visitUrls(value: unknown, path: string, visit: (url: string, path: string) => string): void {
	if (!value || typeof value !== 'object' || value instanceof Uint8Array) return;
	const record = value as Record<string, unknown>;
	for (const [key, entry] of Object.entries(record)) {
		const field = `${path}.${key}`;
		if (typeof entry !== 'string') {
			visitUrls(entry, field, visit);
			continue;
		}
		if (!entry.includes('ui://')) continue;
		const supported =
			/^(url|icon|selectedIcon|defaultItem|src|vtScrollBarRes|hzScrollBarRes|headerRes|footerRes|dropdown|designImage|font|sound|showSound|hideSound)$/.test(
				key,
			) ||
			path.endsWith('.icons') ||
			(key === 'value' && record.propertyId === 1 && path.includes('.propertyOverrides.'));
		if (!supported || !entry.startsWith('ui://')) throw new Error(`Unsupported resource reference at ${field}.`);
		record[key] = visit(entry, field);
	}
}

function assertValidGraph(project: UamProject): void {
	if (project.unsupportedResourceAttributes?.length)
		throw new Error('Unsupported resource attributes prevent lossless migration.');
	for (const pkg of project.packages)
		for (const resource of pkg.resources) {
			if (
				resource.kind !== 'component' &&
				(!(resource.sourceBytes instanceof Uint8Array) || !resource.sourceBytes.length)
			)
				throw new Error(`Missing source bytes for ${pkg.id}/${resource.id}.`);
		}
	const issue = validateUamProject(project)[0] ?? validateUamReferences(project)[0];
	if (issue) throw new Error(`${issue.path}: ${issue.message}`);
}

/** Resolve against the original owners first, then check every binding against the final graph. */
export function projectResourceMoves(
	baseline: UamProject,
	operations: UamResourceMoveOperation[],
): { project: UamProject; references: string[] } {
	const project = normalizeUamProject(baseline);
	assertValidGraph(project);
	const references: string[] = [];
	const destinations = new Map<UamResource, UamPackage>();
	function prepare(op: UamResourceMoveOperation) {
		const id = op.kind === 'moveComponent' ? op.selector.componentResourceId : op.selector.resourceId;
		const { pkg, resource } = resolve(project, op.selector.packageId, id);
		if (op.kind === 'moveComponent' && resource.kind !== 'component')
			throw new Error(`moveComponent requires a component: ${pkg.id}/${id}.`);
		if (!id.trim() || id === 'package.xml' || !pkg.id.trim() || id.includes('/') || pkg.id.includes('/'))
			throw new Error('Resource identities must be unambiguous.');
		const packageId =
			op.kind === 'moveComponent'
				? op.toPackageId
				: op.kind === 'moveResource'
					? pkg.id
					: op.destination.packageId;
		const path =
			op.kind === 'moveComponent' ? resource.path : op.kind === 'moveResource' ? op.toPath : op.destination.path;
		const destination = unique(
			project.packages.filter((p) => p.id === packageId),
			`package ${packageId}`,
		);
		if (
			!packageId.trim() ||
			packageId.includes('/') ||
			destinations.has(resource) ||
			(op.kind !== 'moveResource' && destination === pkg)
		)
			throw new Error(`Invalid or repeated move of ${pkg.id}/${id}.`);
		if (resource.kind !== 'component' && resource.kind !== 'image')
			throw new Error(`Unsupported move kind ${resource.kind}.`);
		if (
			resource.branch ||
			resource.branchItemIds.some(Boolean) ||
			pkg.resources.some(
				(item) =>
					item.branchItemIds.includes(id) ||
					(item.branch && item.name === resource.name && item.kind === resource.kind),
			)
		)
			throw new Error(`Unsupported branch mapping for ${pkg.id}/${id}.`);
		if (
			pkg !== destination &&
			(!resource.exported ||
				pkg.publish?.excludedResourceIds.includes(id) ||
				destination.publish?.excludedResourceIds.includes(id))
		)
			throw new Error(`Resource ${pkg.id}/${id} must be exported and included.`);
		checkDestination(destination, resource, path);
		destinations.set(resource, destination);
		references.push(`${pkg.id}/${id} -> ${packageId}/${id} (${resource.path} -> ${path})`);
		return { op, pkg, resource, destination, path };
	}
	const moves = operations.map((op, opIndex) => {
		try {
			return prepare(op);
		} catch (error) {
			throw asTransactionError(error, {
				code: 'transaction_unsupported',
				opIndex,
				opId: op.opId,
				opKind: op.kind,
			});
		}
	});
	const legacyComponents = new Set<UamResource>(
		moves.filter(({ op }) => op.kind === 'moveComponent').map((move) => move.resource),
	);
	const edges = new Map<string, Set<string>>();
	function link(from: string, to: string) {
		if (!edges.has(from)) edges.set(from, new Set());
		edges.get(from)!.add(to);
	}
	const checks: Array<() => void> = [];
	function scan(owner: UamPackage, component: UamComponentResource) {
		const base = `${owner.id}/${component.id}`;
		const finalOwner = destinations.get(component) ?? owner;
		function bind({ pkg, resource }: Target, path: string) {
			const target = destinations.get(resource) ?? pkg;
			if (legacyComponents.has(resource))
				throw new Error(`Use relocateResource to update references at ${base}.${path}.`);
			if (finalOwner !== owner || destinations.has(resource))
				references.push(`${base}.${path}: ${pkg.id}/${resource.id} -> ${target.id}/${resource.id}`);
			if (finalOwner !== target) {
				if (!resource.exported || target.publish?.excludedResourceIds.includes(resource.id))
					throw new Error(`Unpublished dependency at ${base}.${path}.`);
				link(finalOwner.id, target.id);
			}
			if (resource.kind === 'component') link(`${finalOwner.id}/${component.id}`, `${target.id}/${resource.id}`);
			return target;
		}
		for (const node of component.component.displayList) {
			const ref =
				'resource' in node
					? node.resource
					: 'packageId' in node
						? { packageId: node.packageId, resourceId: node.src }
						: null;
			if (!ref?.resourceId) continue;
			if (finalOwner !== owner && node.kind === 'movieClip' && (!ref.packageId || ref.packageId === owner.id))
				throw new Error(`Unsupported MovieClip dependency at ${base}.${node.id}.`);
			if (legacyComponents.has(component) && (!ref.packageId || ref.packageId === owner.id))
				throw new Error(`Use relocateResource to preserve the original owner at ${base}.${node.id}.`);
			const original = resolve(project, ref.packageId || owner.id, ref.resourceId);
			const target = bind(original, `displayList.${node.id}`);
			if (target !== original.pkg || finalOwner !== owner) {
				if ('resource' in node) node.resource.packageId = target === finalOwner ? undefined : target.id;
				else if ('packageId' in node) node.packageId = target === finalOwner ? '' : target.id;
			}
			if ('fileName' in node && node.fileName && destinations.has(original.resource))
				checks.push(() => {
					node.fileName = filePath(original.resource).slice(1);
				});
		}
		function rewrite(url: string, path: string) {
			const original = resolveUrl(project, url);
			const target = bind(original, path);
			const slash = url.indexOf('/', 5);
			let next = url;
			if (target !== original.pkg) {
				next =
					slash < 0
						? `ui://${target.id}${original.resource.id}`
						: `ui://${url.slice(5, slash) === original.pkg.id ? target.id : target.name}${url.slice(slash)}`;
			}
			checks.push(() => {
				if (resolveUrl(project, next).resource !== original.resource)
					throw new Error(`Changed URL identity at ${base}.${path}.`);
			});
			return next;
		}
		const { transitions, ...fields } = component.component;
		visitUrls(fields, 'component', rewrite);
		for (const transition of transitions) {
			for (const [index, item] of transition.items.entries()) {
				const path = `transitions.${transition.name}.items.${index}`;
				if (item.actionType !== TransitionActionType.Icon) {
					visitUrls(item, path, unsupported);
					continue;
				}
				for (const field of ['startValue', 'endValue'] as const) {
					const value = item[field][0];
					if (item[field].length > 1 || (value !== undefined && typeof value !== 'string'))
						throw new Error(`Unsupported Icon value at ${path}.${field}.`);
					if (typeof value === 'string' && value.startsWith('ui://'))
						item[field][0] = rewrite(value, `${path}.${field}`);
					else visitUrls(item[field], `${path}.${field}`, unsupported);
				}
			}
		}
	}
	function unsupported(_url: string, path: string): never {
		throw new Error(`Unsupported resource reference at ${path}.`);
	}
	visitUrls(project.settings, 'settings', unsupported);
	for (const pkg of project.packages)
		for (const resource of pkg.resources) {
			if (resource.kind === 'component') scan(pkg, resource);
			else if ('metadata' in resource)
				visitUrls(resource.metadata, `${pkg.id}/${resource.id}.metadata`, unsupported);
		}
	for (const { op, pkg, resource, destination, path } of moves) {
		checkDestination(destination, resource, path);
		resource.path = path;
		if (pkg === destination) continue;
		pkg.resources.splice(pkg.resources.indexOf(resource), 1);
		const index = op.kind === 'moveComponent' ? op.toIndex : destination.resources.length;
		if (!Number.isInteger(index) || index < 0 || index > destination.resources.length)
			throw new Error('Invalid destination index.');
		destination.resources.splice(index, 0, resource);
	}
	for (const check of checks) check();
	checkCycles(edges);
	assertValidGraph(project);
	return { project: normalizeUamProject(project), references };
}

export function describeResourceMoves(project: UamProject, operations: UamResourceMoveOperation[]): string[] {
	return projectResourceMoves(project, operations).references;
}
