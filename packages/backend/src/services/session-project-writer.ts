import type { Document } from '@openfairygui/core';
import {
	type FileSystem,
	type ProjectBranchDirectory,
	type ProjectSourceFile,
	ProjectWriter,
} from '@openfairygui/core/project-io';
import type { BackendMessage } from '../contracts.js';
import type { BackendFileSystem } from '../runtime.js';
import { assertProjectPathContained } from '../path-policy.js';

function createWriterFileSystem(
	fileSystem: BackendFileSystem,
	projectRoot: string,
	writtenPaths: string[],
	failedPaths: string[],
	strictStat: boolean,
): FileSystem {
	const contained = async <T>(targetPath: string, operation: () => Promise<T>): Promise<T> => {
		await assertProjectPathContained(fileSystem, projectRoot, targetPath);
		return operation();
	};
	async function trackWrite<T>(targetPath: string, write: () => Promise<T>): Promise<T> {
		try {
			const result = await contained(targetPath, write);
			writtenPaths.push(targetPath);
			return result;
		} catch (error) {
			failedPaths.push(targetPath);
			throw error;
		}
	}

	return {
		resolvePath: (path) => contained(path, () => fileSystem.resolvePath(path)),
		readFile: (path) => contained(path, () => fileSystem.readFile(path)),
		readFileRaw: (path) => contained(path, () => fileSystem.readFileRaw(path)),
		writeFile: (path, content) =>
			trackWrite(path, async () => {
				await fileSystem.mkdir(fileSystem.dirname(path), { recursive: true });
				await fileSystem.writeFile(path, content);
			}),
		writeFileRaw: (path, data) =>
			trackWrite(path, async () => {
				await fileSystem.mkdir(fileSystem.dirname(path), { recursive: true });
				await fileSystem.writeFileRaw(path, data);
			}),
		mkdir: (path) => contained(path, () => fileSystem.mkdir(path, { recursive: true })),
		readdir: (path) => contained(path, () => fileSystem.readdir(path)),
		async exists(path): Promise<boolean> {
			await assertProjectPathContained(fileSystem, projectRoot, path);
			try {
				await fileSystem.stat(path);
				return true;
			} catch (error) {
				if (strictStat && !(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
					throw error;
				return false;
			}
		},
		join: (...paths) => fileSystem.join(...paths),
		dirname: (path) => fileSystem.dirname(path),
		unlink: (path) => trackWrite(path, () => fileSystem.unlink(path)),
		rmdir: (path) => trackWrite(path, () => fileSystem.rmdir(path)),
	};
}

export interface ProjectWriteAttempt {
	writtenPaths: string[];
	failedPaths: string[];
	inTransaction: boolean;
}

export async function writeSessionProject(input: {
	fileSystem: BackendFileSystem;
	document: Document;
	fairyPath: string;
	importedFiles?: ReadonlyMap<string, ProjectSourceFile>;
	outputFiles: ReadonlyMap<string, ProjectSourceFile>;
	moveDestinations?: ProjectSourceFile[];
	staleSourceFiles: ProjectSourceFile[];
	staleResourceFolders: import('@openfairygui/core/project-io').ProjectResourceFolder[];
	staleBranchDirectories: ProjectBranchDirectory[];
	attempt: ProjectWriteAttempt;
}): Promise<BackendMessage[]> {
	const { attempt } = input;
	const projectRoot = input.fileSystem.dirname(input.fairyPath);
	const write = async (fileSystem: BackendFileSystem): Promise<void> => {
		const sourcePath = (source: ProjectSourceFile) =>
			fileSystem.join(
				projectRoot,
				source.branch ? `assets_${source.branch}` : 'assets',
				source.packageName,
				...source.path.split('/').filter(Boolean),
				source.fileName,
			);
		// A descriptor may have named Panel.XML while the writer emits Panel.xml. Only an
		// actual storage alias permits replacement of an existing case-variant output.
		const targets = new Map<string, string | undefined>();
		if (input.importedFiles) {
			const owned = new Set(Array.from(input.importedFiles.values(), sourcePath));
			for (const [key, output] of input.outputFiles) {
				if (!output.fileName.endsWith('.xml')) continue;
				const old = input.importedFiles.get(key);
				const previous = old && sourcePath(old);
				const target = sourcePath(output);
				if (!owned.has(target)) targets.set(target, previous);
			}
		}
		for (const source of input.moveDestinations ?? []) targets.set(sourcePath(source), undefined);
		for (const [target, previous] of targets) {
			await assertProjectPathContained(fileSystem, projectRoot, target);
			try {
				await fileSystem.stat(target);
			} catch (error) {
				if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
				attempt.failedPaths.push(target);
				throw error;
			}
			if (previous && previous.toLowerCase() === target.toLowerCase()) {
				await assertProjectPathContained(fileSystem, projectRoot, previous);
				await fileSystem.stat(previous);
				if ((await fileSystem.resolvePath(previous)) === (await fileSystem.resolvePath(target))) continue;
			}
			attempt.failedPaths.push(target);
			throw new Error(`Resource move destination is occupied: ${target}`);
		}
		const writer = new ProjectWriter(
			createWriterFileSystem(
				fileSystem,
				projectRoot,
				attempt.writtenPaths,
				attempt.failedPaths,
				input.moveDestinations !== undefined || targets.size > 0,
			),
		);
		await writer.write(input.document, input.fairyPath, {
			staleSourceFiles: input.staleSourceFiles,
			staleResourceFolders: input.staleResourceFolders,
			staleBranchDirectories: input.staleBranchDirectories,
		});
	};

	const runTransaction = input.fileSystem.runProjectWriteTransaction;
	if (!runTransaction) {
		if (input.moveDestinations) throw new Error('Resource migration requires a project write transaction.');
		await write(input.fileSystem);
		return [];
	}
	// Only a rejection from the transaction itself can prove that staged writes rolled back.
	attempt.inTransaction = true;
	const result = await runTransaction.call(input.fileSystem, projectRoot, write);
	attempt.inTransaction = false;
	return (result.retainedBackupPaths ?? []).map((backupPath) => ({
		code: 'save_backup_retained',
		message: `The project was saved, but the previous project copy could not be removed: ${backupPath}`,
	}));
}
