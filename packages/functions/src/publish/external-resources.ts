import type { Package } from '@openfairygui/core';
import type { PublishFileSystem } from './contracts.js';
import {
	extname,
	type PackagePublishContext,
	getPublishedId,
	getPublishedSkeletonDependencyImageIds,
	isImageResource,
	isMiscResource,
	isSkeletonResource,
	isSoundResource,
	isSwfResource,
	resolveGenericResourcePath,
	resolveImageFileName,
	resolveImagePath,
	resolveSoundPath,
} from './package-context.js';

/** The writer and read-only planner must reserve the same deterministic loose file names. */
export function looseOutputName(
	pkg: Package,
	resource: ReturnType<Package['listResources']>[number],
	context: PackagePublishContext,
	skeletonImages?: ReadonlySet<string>,
): string | undefined {
	const id = resource.getId();
	const prefix = pkg.getPublishName() || pkg.getName();
	if (isSoundResource(resource) && context.publishedResourceIds.has(id))
		return `${prefix}_${getPublishedId(resource, context.effectiveResourceIds)}${extname(resource.getFile() || '')}`;
	if (isImageResource(resource) && skeletonImages?.has(id)) return resolveImageFileName(resource);
	if (!context.exportedResourceIds.has(id)) return;
	if (isMiscResource(resource) || isSwfResource(resource) || isSkeletonResource(resource)) {
		const file = context.publishedFiles.get(id) ?? resource.getFile();
		return isSkeletonResource(resource) ? file : `${prefix}_${file}`;
	}
}

export async function exportPackageSounds(
	pkg: Package,
	context: PackagePublishContext,
	outputDir: string,
	basePath: string | undefined,
	fs: PublishFileSystem,
	readFileRaw: PublishFileSystem['readFileRaw'] | undefined,
): Promise<void> {
	const { publishedResourceIds } = context;
	if (publishedResourceIds.size === 0) return;
	if (!basePath || !readFileRaw) {
		const hasPublishedSound = pkg.listResources().some((resource) => {
			return isSoundResource(resource) && publishedResourceIds.has(resource.getId());
		});
		if (hasPublishedSound) {
			throw new Error(
				`publish: Sound resources in package "${pkg.getName()}" require basePath and readFileRaw for output.`,
			);
		}
		return;
	}

	for (const resource of pkg.listResources()) {
		if (!isSoundResource(resource)) continue;
		const targetName = looseOutputName(pkg, resource, context);
		if (targetName === undefined) continue;
		const sourcePath = resolveSoundPath(resource, pkg, basePath);
		const targetPath = fs.join(outputDir, targetName);

		try {
			const data = await readFileRaw(sourcePath);
			await fs.writeFileRaw(targetPath, data);
		} catch {
			throw new Error(`publish: Could not export sound "${resource.getId()}" from package "${pkg.getName()}".`);
		}
	}
}

export async function exportPackageExternalResources(
	pkg: Package,
	context: PackagePublishContext,
	outputDir: string,
	basePath: string | undefined,
	fs: PublishFileSystem,
	readFileRaw: PublishFileSystem['readFileRaw'] | undefined,
): Promise<void> {
	const { exportedResourceIds } = context;
	const skeletonDependencyImageIds = getPublishedSkeletonDependencyImageIds(pkg, exportedResourceIds);
	if (exportedResourceIds.size === 0) return;
	if (!basePath || !readFileRaw) {
		const hasPublishedExternal = pkg.listResources().some((resource) => {
			return (
				((isMiscResource(resource) || isSwfResource(resource) || isSkeletonResource(resource)) &&
					exportedResourceIds.has(resource.getId())) ||
				skeletonDependencyImageIds.has(resource.getId())
			);
		});
		if (hasPublishedExternal) {
			throw new Error(
				`publish: External resources in package "${pkg.getName()}" require basePath and readFileRaw for output.`,
			);
		}
		return;
	}

	for (const resource of pkg.listResources()) {
		if (isSoundResource(resource)) continue;
		const targetName = looseOutputName(pkg, resource, context, skeletonDependencyImageIds);
		if (targetName === undefined) continue;
		let sourcePath: string;
		if (isImageResource(resource)) sourcePath = resolveImagePath(resource, pkg, basePath);
		else if (isMiscResource(resource) || isSwfResource(resource) || isSkeletonResource(resource))
			sourcePath = resolveGenericResourcePath(resource, pkg, basePath);
		else continue;
		const targetPath = fs.join(outputDir, targetName);

		try {
			const data = await readFileRaw(sourcePath);
			await fs.writeFileRaw(targetPath, data);
		} catch {
			throw new Error(
				`publish: Could not export external resource "${resource.getId()}" from package "${pkg.getName()}".`,
			);
		}
	}
}
