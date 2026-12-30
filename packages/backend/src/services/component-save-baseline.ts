import { hasUnambiguousPackageResources } from '@openfairygui/core/project-io';
import type { ProjectSourceSnapshot, UamComponentSelector, UamProject } from '@openfairygui/core/uam';
import { isPublishPath } from '@openfairygui/functions';
import type { BackendFileSystem, BackendSessionLock } from '../runtime.js';
import type { BackendSessionState } from './context.js';

export interface ComponentSaveBaseline {
	readonly fileSystem: BackendFileSystem;
	readonly lock: BackendSessionLock;
	readonly projectRoot: string;
	readonly fairyPath: string;
	readonly sources: ProjectSourceSnapshot['files'];
	readonly xmlPaths: ReadonlyMap<string, string>;
	readonly bytes: Map<string, Uint8Array>;
}

/** Derive the expected spelling without trusting the adapter to bind a name to its own path. */
function expectedPath(base: string, ...parts: string[]): string {
	const separator = /^[a-z]:\\/i.test(base) ? '\\' : '/';
	const relative = parts
		.flatMap((part) => part.split('/'))
		.filter(Boolean)
		.join(separator);
	return base + (base.endsWith(separator) ? '' : separator) + relative;
}

/** Observe only the original locked read. Binary hydration never enters the XML map. */
export class ComponentSaveImport {
	public readonly files = new Map<string, Uint8Array>();
	public readonly pathPolicy: BackendFileSystem;
	public valid = true;
	// Node's readFile(..., 'utf8') preserves a leading BOM.
	private readonly decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });

	public constructor(
		private readonly fileSystem: BackendFileSystem,
		private readonly fairyPath: string,
	) {
		// Observe the existing containment checks rather than resolving the files again after reading.
		this.pathPolicy = {
			...fileSystem,
			caseSensitivePaths: fileSystem.caseSensitivePaths,
			resolvePath: async (path) => {
				const resolved = await fileSystem.resolvePath(path);
				if (resolved !== path) this.valid = false;
				return resolved;
			},
		};
	}

	public join(...parts: string[]): string {
		const path = this.fileSystem.join(...parts);
		if (path !== expectedPath(parts[0], ...parts.slice(1))) this.valid = false;
		return path;
	}

	public async readdir(path: string) {
		const names = await this.fileSystem.readdir(path);
		if (path === this.fileSystem.dirname(this.fairyPath)) {
			const projects = names.filter((name) => /\.fairy$/i.test(name));
			if (projects.length !== 1 || this.join(path, projects[0]) !== this.fairyPath) this.valid = false;
		}
		return names;
	}

	public async readFile(path: string) {
		if (path !== this.fairyPath && !/\.xml$/i.test(path)) return this.fileSystem.readFile(path);
		const bytes = new Uint8Array(await this.fileSystem.readFileRaw(path));
		if (this.files.has(path)) this.valid = false;
		this.files.set(path, bytes);
		try {
			return this.decoder.decode(bytes);
		} catch {
			// Malformed UTF-8 is not eligible for replacement. Preserve ordinary open's replacement characters.
			this.valid = false;
			return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
		}
	}
}

/** Reject file/file, file/directory and differently spelled directory aliases even on case-sensitive storage. */
function claimPath(paths: Map<string, string>, packageName: string, folder: string, fileName?: string): boolean {
	if (packageName.includes('/') || fileName?.includes('/') || folder.includes('//')) return false;
	const parts = [packageName, ...folder.split('/').filter(Boolean)];
	if (fileName !== undefined) parts.push(fileName);
	if (!isPublishPath(parts.join('/'))) return false;
	let path = '';
	for (const [i, part] of parts.entries()) {
		path += `/${part}`;
		const key = path.toLowerCase().normalize('NFC');
		const file = fileName !== undefined && i === parts.length - 1;
		if (paths.has(key) && (file || paths.get(key) !== path)) return false;
		paths.set(key, file ? '' : path);
	}
	return true;
}

/** Use the exact imported leaf, never the writer's normalized `${name}.xml`. Recheck ownership against live UAM. */
function ownedXmlPaths(
	project: UamProject,
	sources: ProjectSourceSnapshot['files'],
	fileSystem: BackendFileSystem,
	root: string,
): Map<string, string> | undefined {
	if (project.branches.length) return;
	const paths = new Map<string, string>();
	const xml = new Map<string, string>();
	const seen = new Set<string>();
	for (const pkg of project.packages) {
		const descriptor = `${pkg.id}/package.xml`;
		const source = sources.get(descriptor);
		if (
			!pkg.id.trim() ||
			pkg.id.includes('/') ||
			pkg.branchNames.length ||
			seen.has(descriptor) ||
			source?.packageName !== pkg.name ||
			source.branch ||
			source.path ||
			source.fileName !== 'package.xml' ||
			!claimPath(paths, pkg.name, '', source.fileName)
		)
			return;
		seen.add(descriptor);
		const dir = fileSystem.join(root, 'assets', pkg.name);
		const descriptorPath = fileSystem.join(dir, source.fileName);
		if (descriptorPath !== expectedPath(root, 'assets', pkg.name, source.fileName)) return;
		xml.set(descriptor, descriptorPath);
		for (const folder of pkg.folders) {
			if (folder.branch || !claimPath(paths, pkg.name, folder.path)) return;
		}
		for (const resource of pkg.resources) {
			const key = `${pkg.id}/${resource.id}`;
			const file = sources.get(key);
			if (
				!resource.id.trim() ||
				resource.id.includes('/') ||
				seen.has(key) ||
				resource.branch ||
				resource.branchItemIds.length ||
				file?.packageName !== pkg.name ||
				file.branch ||
				file.path !== resource.path ||
				!claimPath(paths, pkg.name, file.path, file.fileName)
			)
				return;
			seen.add(key);
			if (resource.kind === 'component') {
				if (!/^.+\.xml$/i.test(file.fileName) || file.fileName.slice(0, -4) !== resource.name) return;
				const path = fileSystem.join(dir, file.path.replace(/^\//, ''), file.fileName);
				if (path !== expectedPath(root, 'assets', pkg.name, file.path, file.fileName)) return;
				xml.set(key, path);
			} else if (file.fileName !== ('file' in resource ? resource.file : resource.fileName)) return;
		}
	}
	return seen.size === sources.size ? xml : undefined;
}

export function createComponentSaveBaseline(
	session: BackendSessionState,
	sources: ProjectSourceSnapshot,
	files: Map<string, Uint8Array>,
): ComponentSaveBaseline | undefined {
	const { fileSystem, sessionLock: lock, canonicalProjectPath: projectRoot, fairyPath } = session;
	if (
		!fileSystem?.replaceComponentFile ||
		!lock ||
		!session.lockHeld ||
		!session.readComplete ||
		session.uamFidelity !== 'full' ||
		!/^(?:\/|[a-z]:[\\/])/i.test(projectRoot) ||
		fileSystem.dirname(fairyPath) !== projectRoot ||
		fileSystem.resolve(projectRoot) !== projectRoot ||
		!files.has(fairyPath)
	)
		return;
	const xmlPaths = ownedXmlPaths(session.project, sources.files, fileSystem, projectRoot);
	if (!xmlPaths || files.size !== xmlPaths.size + 1 || new Set(xmlPaths.values()).size !== xmlPaths.size) return;
	const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
	for (const [key, path] of xmlPaths) {
		const bytes = files.get(path);
		if (!bytes || path === fairyPath) return;
		// The ordinary reader projects only the first resources section. Inspect the same locked bytes.
		if (key.endsWith('/package.xml') && !hasUnambiguousPackageResources(decoder.decode(bytes))) return;
	}
	return {
		fileSystem,
		lock,
		projectRoot,
		fairyPath,
		sources: structuredClone(sources.files),
		xmlPaths,
		bytes: files,
	};
}

export function resolveComponentSaveTarget(session: BackendSessionState, selector: UamComponentSelector) {
	const baseline = session.componentSaveBaseline;
	if (
		!baseline ||
		session.closed ||
		!session.lockHeld ||
		!session.readComplete ||
		session.uamFidelity !== 'full' ||
		!session.fileSystem?.replaceComponentFile ||
		session.fileSystem !== baseline.fileSystem ||
		session.sessionLock !== baseline.lock ||
		session.canonicalProjectPath !== baseline.projectRoot ||
		session.fairyPath !== baseline.fairyPath ||
		typeof selector.packageId !== 'string' ||
		typeof selector.componentResourceId !== 'string' ||
		selector.componentResourceId === 'package.xml'
	)
		return;
	const { fileSystem, projectRoot, fairyPath, sources, xmlPaths, bytes } = baseline;
	const live = ownedXmlPaths(session.project, sources, fileSystem, projectRoot);
	if (!live || live.size !== xmlPaths.size) return;
	for (const [key, path] of xmlPaths) if (live.get(key) !== path) return;
	const descriptor = xmlPaths.get(`${selector.packageId}/package.xml`);
	const targetPath = xmlPaths.get(`${selector.packageId}/${selector.componentResourceId}`);
	if (!descriptor || !targetPath) return;
	const guards: { path: string; bytes: Uint8Array }[] = [];
	for (const path of [fairyPath, descriptor, targetPath]) {
		const original = bytes.get(path);
		if (!original) return;
		guards.push({ path, bytes: new Uint8Array(original) });
	}
	return {
		targetPath,
		guards,
		/** Call only after the adapter confirms replacement, inside the same session operation. */
		confirm(committed: Uint8Array) {
			bytes.set(targetPath, new Uint8Array(committed));
		},
	};
}
