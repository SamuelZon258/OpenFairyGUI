import { TransitionActionType } from '../constants.js';
import { highResolutionVariantNames } from '../utils/high-resolution.js';
import { parseFnt } from '../utils/fnt-parser.js';
import { normalizeResourceFolderPath } from '../utils/resource-folder.js';
import type { UamComponentResource, UamImageResource, UamPackage, UamProject, UamResource } from './model.js';
import { normalizeUamProject } from './normalize.js';
import { isSafeBranchName } from './preflight/values.js';
import { serializedAssetFileName } from './project-source-files.js';
import { reopenedImageName, validateUamReferences } from './reference-validation.js';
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

function reopenedName(resource: UamResource): string {
	if (resource.kind === 'component') return resource.name;
	if (resource.kind === 'image') return reopenedImageName(resource);
	const filename = serializedAssetFileName(resource);
	return filename.replace(resource.kind === 'swf' ? /\.swf$/i : /\.\w+$/, '');
}

function sameResourceName(a: UamResource, b: UamResource) {
	return a.kind === b.kind && (a.name === b.name || reopenedName(a) === reopenedName(b));
}

export function matchesResourceName(item: UamResource, name: string, candidate = item.name): boolean {
	return item.id === name || candidate === name || candidate.replace(/\.[^.]+$/, '') === name;
}

export function resolveUrl(project: UamProject, url: string): Target {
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
		pkg.resources.filter((item) => matchesResourceName(item, name)),
		url,
	);
	if (
		unique(
			pkg.resources.filter((item) => matchesResourceName(item, name, reopenedName(item))),
			`serialized ${url}`,
		) !== resource
	)
		throw new Error(`Changed URL identity after serialization: ${url}.`);
	return { pkg, resource };
}

function fileName(resource: UamResource): string {
	return resource.kind === 'component' ? `${resource.name}.xml` : serializedAssetFileName(resource);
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
			sameResourceName(item, resource)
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

/** The publishing parser is tolerant. Migration additionally needs every glyph row to be accounted for. */
export function bitmapGlyphImages(bytes: Uint8Array, label: string): string[] {
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	const { glyphs } = parseFnt(text);
	const ids = new Set<number>();
	let declaredCount: number | undefined;
	const invalid = () => new Error(`Unproven bitmap glyph references in ${label}.`);
	for (const line of text.split(/\r?\n/)) {
		const [kind, ...tokens] = line.trim().split(/\s+/);
		if (!kind) continue;
		if (kind === 'chars') {
			if (declaredCount !== undefined || tokens.length !== 1 || !/^count=\d+$/.test(tokens[0]!)) throw invalid();
			declaredCount = Number(tokens[0]!.slice('count='.length));
			continue;
		}
		if (kind !== 'char') {
			if (
				!/^(info|common|page|kerning|kernings)$/.test(kind) ||
				tokens.some((token) => /^(img|char)\b/i.test(token))
			)
				throw invalid();
			continue;
		}
		const glyph = glyphs[ids.size];
		if (!glyph || ids.has(glyph.charId) || glyph.charId <= 0 || glyph.charId > 0x10ffff) throw invalid();
		const keys = new Set<string>();
		for (const token of tokens) {
			const match = /^(id|img|x|y|width|height|xoffset|yoffset|xadvance|page|chnl)=([^=\s]+)$/.exec(token);
			if (!match || keys.has(match[1]!)) throw invalid();
			const key = match[1]!;
			const value = match[2]!;
			if (key === 'img' ? !/^[\w-]+$/.test(value) || glyph.img !== value : !/^-?\d+$/.test(value))
				throw invalid();
			keys.add(key);
		}
		if (!keys.has('id') || keys.has('img') !== Boolean(glyph.img)) throw invalid();
		ids.add(glyph.charId);
	}
	if (!ids.size || ids.size !== glyphs.length || (declaredCount !== undefined && declaredCount !== ids.size))
		throw invalid();
	return glyphs.flatMap((glyph) => (glyph.img ? [glyph.img] : []));
}

// Compare the affected native @Nx edges in final package coordinates. Moving an entire
// set preserves its edges regardless of operation order; an equal ID in another package does not.
export function checkHighResolutionMoves(
	baseline: UamProject,
	projected: UamProject,
	operations: UamResourceMoveOperation[],
) {
	const mask =
		(baseline.settings.publish?.includeHighResolution ?? 0) |
		(projected.settings.publish?.includeHighResolution ?? 0);
	if (!(mask & 7) || !operations.length) return;
	const original = new Map<string, string>();
	const final = new Map<string, string>();
	const key = (pkg: string, id: string) => JSON.stringify([pkg, id]);
	for (const op of operations) {
		if (op.kind === 'moveComponent') continue;
		const { packageId, resourceId } = op.selector;
		const destination = op.kind === 'relocateResource' ? op.destination.packageId : packageId;
		original.set(key(packageId, resourceId), destination);
		final.set(key(destination, resourceId), destination);
	}
	if (!original.size) return;
	function links(project: UamProject, moves: Map<string, string>, serialized: boolean) {
		const edges = new Set<string>();
		const nameOf = (image: UamImageResource) => (serialized ? reopenedImageName(image) : image.name);
		const imageKey = (image: UamImageResource, name: string) => JSON.stringify([image.branch, image.path, name]);
		for (const pkg of project.packages) {
			const destination = (image: UamImageResource) => moves.get(key(pkg.id, image.id));
			const images = pkg.resources.filter(
				(r): r is UamImageResource => r.kind === 'image' && !pkg.publish?.excludedResourceIds.includes(r.id),
			);
			if (!images.some(destination)) continue;
			const byKey = new Map<string, UamImageResource[]>();
			for (const image of images) {
				const id = imageKey(image, nameOf(image));
				const entries = byKey.get(id) ?? [];
				entries.push(image);
				byKey.set(id, entries);
			}
			for (const base of images) {
				for (const [slot, name] of highResolutionVariantNames(nameOf(base), mask).entries()) {
					const matches = name && byKey.get(imageKey(base, name));
					if (!matches || !(destination(base) || matches.some(destination))) continue;
					const variant = unique(matches, `high-resolution image ${pkg.id}/${name}`);
					edges.add(
						JSON.stringify([
							destination(base) ?? pkg.id,
							base.id,
							slot,
							destination(variant) ?? pkg.id,
							variant.id,
						]),
					);
				}
			}
		}
		return edges;
	}
	const before = links(baseline, original, false);
	for (const next of [
		links(baseline, original, true),
		links(projected, final, false),
		links(projected, final, true),
	]) {
		if (before.size !== next.size || [...before].some((edge) => !next.has(edge)))
			throw new Error('Cannot preserve high-resolution image variants. Move the linked set together.');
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
	imageTransferPackageIds?: ReadonlySet<string>,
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
		if (resource.kind === 'image' && !resource.fileName)
			throw new Error(`Missing image file name for ${pkg.id}/${id}.`);
		if (
			resource.branch ||
			resource.branchItemIds.some(Boolean) ||
			pkg.resources.some(
				(item) => item.branchItemIds.includes(id) || (item.branch && sameResourceName(item, resource)),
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
	const imagePackages = new Set(imageTransferPackageIds);
	for (const { resource, pkg, destination } of moves) {
		if (resource.kind === 'image' && destination !== pkg) {
			imagePackages.add(pkg.id);
			imagePackages.add(destination.id);
		}
	}
	for (const pkg of project.packages) {
		if (!imagePackages.has(pkg.id)) continue;
		for (const font of pkg.resources) {
			if (font.kind !== 'font' || /\.(ttf|ttc|otf)$/i.test(font.fileName ?? '')) continue;
			for (const id of bitmapGlyphImages(font.sourceBytes!, `${pkg.id}/${font.id}`)) {
				const { resource } = resolve(project, pkg.id, id);
				if (resource.kind !== 'image' || (destinations.get(resource) ?? pkg) !== pkg)
					throw new Error(`Cannot preserve glyph image ${pkg.id}/${id} for ${font.id}.`);
			}
		}
	}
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
			if ((node.kind === 'list' || node.kind === 'tree') && node.src && !node.src.startsWith('ui://')) {
				const original = resolve(project, owner.id, node.src);
				if (
					original.resource.kind !== 'component' ||
					(destinations.get(original.resource) ?? owner) !== finalOwner
				)
					throw new Error(`Cannot preserve bare ${node.kind} src at ${base}.${node.id}.`);
				bind(original, `displayList.${node.id}.src`);
				continue;
			}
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
	checkHighResolutionMoves(baseline, project, operations);
	for (const check of checks) check();
	checkCycles(edges);
	assertValidGraph(project);
	return { project: normalizeUamProject(project), references };
}

export function describeResourceMoves(
	project: UamProject,
	operations: UamResourceMoveOperation[],
	imageTransferPackageIds?: ReadonlySet<string>,
): string[] {
	return projectResourceMoves(project, operations, imageTransferPackageIds).references;
}
