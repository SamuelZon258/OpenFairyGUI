import type { ProjectBranchDirectory, ProjectResourceFolder, ProjectSourceFile } from '../io/project-io-contracts.js';
import type { UamAssetResource, UamProject } from './model.js';

export function defaultAssetSourcePath(resource: UamAssetResource): string {
	const fileName = resource.fileName ?? ('file' in resource ? resource.file : '') ?? '';
	const path = resource.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
	return `/${[path, fileName].filter(Boolean).join('/')}`;
}

/** Match the concrete getter used by ProjectWriter, not an unused field of a generic asset. */
export function serializedAssetFileName(resource: UamAssetResource): string {
	switch (resource.kind) {
		case 'movieClip':
			return resource.fileName || `${resource.name}.jta`;
		case 'image':
		case 'font':
			return resource.fileName || resource.name;
		default:
			return resource.file || resource.name;
	}
}

function sourceFileReference(
	packageName: string,
	resource: UamAssetResource,
	committed: boolean,
): ProjectSourceFile | null {
	if (committed && !(resource.sourceBytes instanceof Uint8Array)) return null;
	const fileName = committed
		? serializedAssetFileName(resource)
		: (resource.fileName ?? ('file' in resource ? resource.file : '') ?? '');
	if (!fileName) return null;
	return {
		packageName,
		branch: resource.branch,
		path: resource.path,
		fileName,
	};
}

function sourceFileKey(source: ProjectSourceFile): string {
	return [source.branch, source.packageName, source.path, source.fileName].join('\0');
}

export function projectSourceFiles(project: UamProject): Map<string, ProjectSourceFile> {
	return collectProjectSourceFiles(project, false);
}

function collectProjectSourceFiles(project: UamProject, committed: boolean) {
	const sources = new Map<string, ProjectSourceFile>();
	for (const pkg of project.packages) {
		sources.set(`${pkg.id}/package.xml`, {
			packageName: pkg.name,
			branch: '',
			path: '',
			fileName: 'package.xml',
		});
		const branches = new Set(pkg.branchNames);
		for (const folder of pkg.folders) {
			if (folder.branch) branches.add(folder.branch);
		}
		for (const resource of pkg.resources) {
			if (resource.branch) branches.add(resource.branch);
			const source =
				resource.kind === 'component'
					? {
							packageName: pkg.name,
							branch: resource.branch,
							path: resource.path,
							fileName: `${resource.name}.xml`,
						}
					: sourceFileReference(pkg.name, resource, committed);
			if (source) sources.set(`${pkg.id}/${resource.id}`, source);
		}
		for (const branch of branches) {
			sources.set(`${pkg.id}/branch/${branch}`, {
				packageName: pkg.name,
				branch,
				path: '',
				fileName: 'package_branch.xml',
			});
		}
	}
	return sources;
}

function removed<T>(previous: Iterable<T>, current: Iterable<T>, key: (item: T) => string): T[] {
	const nextKeys = new Set(Array.from(current, key));
	return Array.from(previous).filter((item) => !nextKeys.has(key(item)));
}

export function staleSourceFiles(previousProject: UamProject, nextProject: UamProject): ProjectSourceFile[] {
	return removed(
		projectSourceFiles(previousProject).values(),
		projectSourceFiles(nextProject).values(),
		sourceFileKey,
	);
}

function resourceFolderKey(folder: ProjectResourceFolder): string {
	return [folder.branch, folder.packageName, folder.path].join('\0');
}

function projectResourceFolders(project: UamProject): ProjectResourceFolder[] {
	return project.packages.flatMap((pkg) =>
		pkg.folders.map((folder) => ({
			packageName: pkg.name,
			branch: folder.branch,
			path: folder.path,
		})),
	);
}

export function staleResourceFolders(previousProject: UamProject, nextProject: UamProject): ProjectResourceFolder[] {
	return removed(projectResourceFolders(previousProject), projectResourceFolders(nextProject), resourceFolderKey);
}

function branchDirectoryKey(directory: ProjectBranchDirectory): string {
	return [directory.branch, directory.packageName ?? ''].join('\0');
}

function projectBranchDirectories(project: UamProject): ProjectBranchDirectory[] {
	return [
		...project.branches.map((branch) => ({ branch })),
		...project.packages.flatMap((pkg) => pkg.branchNames.map((branch) => ({ branch, packageName: pkg.name }))),
	];
}

export function staleBranchDirectories(previousProject: UamProject, nextProject: UamProject): ProjectBranchDirectory[] {
	return removed(
		projectBranchDirectories(previousProject),
		projectBranchDirectories(nextProject),
		branchDirectoryKey,
	);
}

export interface ProjectSourceSnapshot {
	files: Map<string, ProjectSourceFile>;
	folders: ProjectResourceFolder[];
	branches: ProjectBranchDirectory[];
}

/** Compact, detached output paths. ProjectWriter skips binary sources without hydrated bytes. */
export function captureProjectSources(project: UamProject): ProjectSourceSnapshot {
	const files = collectProjectSourceFiles(project, true);
	return { files, folders: projectResourceFolders(project), branches: projectBranchDirectories(project) };
}

/** Compare only the last imported or committed paths at the actual write destination. */
export function staleProjectSources(previous: ProjectSourceSnapshot | undefined, current: ProjectSourceSnapshot) {
	return {
		staleSourceFiles: previous ? removed(previous.files.values(), current.files.values(), sourceFileKey) : [],
		staleResourceFolders: previous ? removed(previous.folders, current.folders, resourceFolderKey) : [],
		staleBranchDirectories: previous ? removed(previous.branches, current.branches, branchDirectoryKey) : [],
	};
}

/** Marks hydrated resource bytes as committed at their current package-relative paths. */
export function commitUamProjectSourcePaths(project: UamProject): void {
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind === 'component' || !(resource.sourceBytes instanceof Uint8Array)) continue;
			resource.sourcePath = defaultAssetSourcePath(resource);
		}
	}
}
