import { type Document, type GTextField, PropertyType } from '@openfairygui/core';
import { type FileSystem, ProjectReader, serializeComponentXml } from '@openfairygui/core/project-io';
import {
	liftDocumentToUamProject,
	materializeUamProject,
	type UamComponentSelector,
	type UamProject,
} from '@openfairygui/core/uam';
import { assertProjectPathContained } from '../path-policy.js';
import type { BackendFileSystem } from '../runtime.js';

interface ComponentSaveInput {
	fileSystem: BackendFileSystem;
	projectRoot: string;
	fairyPath: string;
	targetPath: string;
	guards: readonly { path: string; bytes: Uint8Array }[];
	project: UamProject;
	selector: UamComponentSelector;
}

function unique<T>(items: readonly T[]): T {
	if (items.length !== 1) throw new Error('Missing or ambiguous component source.');
	return items[0]!;
}

function selectedResource(project: UamProject, selector: UamComponentSelector) {
	const pkg = unique(project.packages.filter((pkg) => pkg.id === selector.packageId));
	const resource = unique(pkg.resources.filter((item) => item.id === selector.componentResourceId));
	if (resource.kind !== 'component' || resource.branch) throw new Error('Expected an unbranched component.');
	return resource;
}

function selectedComponent(document: Document, selector: UamComponentSelector) {
	const pkg = unique(
		document
			.getRoot()
			.listPackages()
			.filter((pkg) => pkg.getId() === selector.packageId),
	);
	const component = unique(pkg.listResources().filter((item) => item.getId() === selector.componentResourceId));
	if (component.propertyType !== PropertyType.COMPONENT || component.getBranch())
		throw new Error('Expected an unbranched component.');
	return { pkg, component };
}

function guardedReader({ fileSystem, projectRoot }: ComponentSaveInput, overlay: ReadonlyMap<string, Uint8Array>) {
	// Containment alone permits a sibling to resolve to the component being replaced.
	const pathPolicy: BackendFileSystem = {
		...fileSystem,
		caseSensitivePaths: fileSystem.caseSensitivePaths,
		async resolvePath(path) {
			const resolved = await fileSystem.resolvePath(path);
			if (resolved !== path) throw new Error('Noncanonical component verification path.');
			return resolved;
		},
	};
	const check = (path: string) => assertProjectPathContained(pathPolicy, projectRoot, path);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const readOnly = async (): Promise<never> => {
		throw new Error('Component verification is read-only.');
	};
	const reader: FileSystem = {
		async readFile(path) {
			await check(path);
			const bytes = overlay.get(path);
			return bytes ? decoder.decode(bytes) : fileSystem.readFile(path);
		},
		async readFileRaw(path) {
			await check(path);
			const bytes = overlay.get(path);
			return bytes ? new Uint8Array(bytes) : fileSystem.readFileRaw(path);
		},
		async stat(path) {
			await check(path);
			return fileSystem.stat(path);
		},
		async readdir(path) {
			await check(path);
			return fileSystem.readdir(path);
		},
		async exists(path) {
			await check(path);
			try {
				await fileSystem.stat(path);
				return true;
			} catch {
				return false;
			}
		},
		join: (...paths) => fileSystem.join(...paths),
		dirname: (path) => fileSystem.dirname(path),
		mkdir: readOnly,
		writeFile: readOnly,
		writeFileRaw: readOnly,
	};
	return new ProjectReader(reader);
}

async function readCanonicalComponent(input: ComponentSaveInput, overlay: ReadonlyMap<string, Uint8Array>) {
	const { fileSystem, projectRoot, fairyPath, targetPath, selector } = input;
	const read = await guardedReader(input, overlay).readDetailed(fairyPath);
	if (!read.document || !read.complete || read.diagnostics.some((entry) => entry.severity === 'error'))
		throw new Error('Incomplete project during component verification.');
	if (read.document.getRoot().listBranches().length) throw new Error('Expected an unbranched project.');
	const { pkg, component } = selectedComponent(read.document, selector);
	const source = unique(
		(read.componentSourceNames ?? []).filter(
			(entry) => entry.packageId === selector.packageId && entry.resourceId === selector.componentResourceId,
		),
	);
	const dir = fileSystem.join(projectRoot, 'assets', pkg.getName());
	if (
		!overlay.has(fileSystem.join(dir, 'package.xml')) ||
		fileSystem.join(dir, component.getPath().replace(/^\//, ''), source.fileName) !== targetPath
	)
		throw new Error('Unexpected component source path.');
	const bytes = overlay.get(targetPath);
	const canonical = new TextEncoder().encode(serializeComponentXml(component));
	if (!bytes || bytes.length !== canonical.length || !bytes.every((byte, index) => byte === canonical[index]))
		throw new Error('Component XML is not byte-for-byte canonical.');
	return { document: read.document, component };
}

/** Verify both exact byte streams without relying on other pending edits or mutating the session. */
export async function prepareComponentSaveCandidate(input: ComponentSaveInput): Promise<Uint8Array> {
	const { guards, project, selector, fairyPath, targetPath } = input;
	const overlay = new Map(guards.map(({ path, bytes }) => [path, bytes]));
	if (overlay.size !== 3 || guards.length !== 3 || !overlay.has(fairyPath) || !overlay.has(targetPath))
		throw new Error('Expected unique project, package and component guards.');
	const intended = selectedResource(project, selector).component;
	const original = await readCanonicalComponent(input, overlay);
	const projection = liftDocumentToUamProject(original.document);
	selectedResource(projection, selector).component = intended;
	const xml = serializeComponentXml(selectedComponent(materializeUamProject(projection), selector).component);

	// Replay only plain text on the detached original. Its serialization must explain the entire edit.
	const children = original.component.listChildren();
	const ids = new Set<string>();
	if (children.length !== intended.displayList.length) throw new Error('Unexpected display list change.');
	for (const [index, node] of intended.displayList.entries()) {
		const child = children[index]!;
		if (!node.id || ids.has(node.id) || child.getId() !== node.id)
			throw new Error('Ambiguous display node identity.');
		ids.add(node.id);
		if (node.kind !== 'text') continue;
		// Core's validator accepts some forbidden XML 1.0 characters, including NUL.
		if (
			child.propertyType !== PropertyType.G_TEXT_FIELD ||
			typeof node.text !== 'string' ||
			/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(node.text)
		)
			throw new Error('Expected XML-safe plain text.');
		(child as GTextField).setText(node.text);
	}
	if (serializeComponentXml(original.component) !== xml) throw new Error('Unexpected non-text component change.');

	const bytes = new TextEncoder().encode(xml);
	overlay.set(targetPath, bytes);
	const candidate = await readCanonicalComponent(input, overlay);
	const actual = selectedResource(liftDocumentToUamProject(candidate.document), selector).component.displayList;
	if (actual.length !== intended.displayList.length) throw new Error('Unexpected display list change.');
	for (const [index, node] of intended.displayList.entries()) {
		const parsed = actual[index]!;
		if (
			parsed.id !== node.id ||
			parsed.kind !== node.kind ||
			(node.kind === 'text' && (parsed.kind !== 'text' || parsed.text !== node.text))
		)
			throw new Error('Component text did not round-trip exactly.');
	}
	return bytes;
}
