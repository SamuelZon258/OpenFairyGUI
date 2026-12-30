import { capturedDirectoriesEqual, capturedFilesEqual, createCaptureFileSystem } from './capture-project.js';
import { type ProjectReadResult, unsupportedResourceAttributeDiagnostic } from '@openfairygui/core';
import { type FileSystem, ProjectReader, ProjectWriter } from '@openfairygui/core/project-io';
import {
	liftDocumentToUamProject,
	captureProjectSources,
	materializeUamProject,
	normalizeUamProject,
	type UamProject,
} from '@openfairygui/core/uam';
import {
	assertProjectPathContained,
	createProjectReadFailure,
	normalizeComparablePath,
	resolveCanonicalProjectRoot,
} from '../path-policy.js';
import type {
	AdvisoryLockConflictError,
	BackendCapabilityUnavailableError,
	BackendResult,
	BackendSessionLock,
	BackendSessionSnapshot,
	InProcessLockConflictError,
	OpenProjectSessionInput,
	ProjectRootNotAllowedError,
	SessionIdConflictError,
	SessionLimitExceededError,
	SessionNotFoundError,
	SessionCloseFailedError,
} from '../runtime.js';
import type { CacheService } from './cache-service.js';
import { ComponentSaveImport, createComponentSaveBaseline } from './component-save-baseline.js';
import { type BackendContext, type BackendSessionState, failure, success } from './context.js';
import type { EventService } from './event-service.js';
import type { SessionOperationQueue } from './session-operation-queue.js';
import { createSessionNotFoundError, toSessionSnapshot } from './session-utils.js';

function randomId(): string {
	return crypto.randomUUID();
}

function createCapabilityUnavailableError(
	capability: BackendCapabilityUnavailableError['capability'],
): BackendCapabilityUnavailableError {
	const artifactCapability = capability === 'artifact.publish' || capability === 'artifact.restore';
	return {
		code: 'capability_unavailable',
		message: artifactCapability
			? `${capability} requires the Node bridge boundary exposed by @openfairygui/backend/node.`
			: `${capability} requires an injected BackendFileSystem adapter.`,
		capability,
		requiredAdapter: capability === 'fileSystem' ? 'BackendFileSystem' : undefined,
		requiredHost: artifactCapability ? 'node' : undefined,
		bridgeBoundary: artifactCapability ? 'external-bridge' : undefined,
	};
}

export function createProjectReaderFileSystem(
	fileSystem: NonNullable<BackendContext['fileSystem']>,
	projectRoot: string,
	capture?: ComponentSaveImport,
): FileSystem {
	const contained = async <T>(filePath: string, operation: () => Promise<T>): Promise<T> => {
		await assertProjectPathContained(capture?.pathPolicy ?? fileSystem, projectRoot, filePath);
		return operation();
	};
	return {
		stat: (path) => contained(path, () => fileSystem.stat(path)),
		readFile(filePath: string): Promise<string> {
			return contained(filePath, () => (capture ? capture.readFile(filePath) : fileSystem.readFile(filePath)));
		},
		readFileRaw(filePath: string): Promise<Uint8Array> {
			return contained(filePath, () => fileSystem.readFileRaw(filePath));
		},
		writeFile(filePath: string, content: string): Promise<void> {
			return contained(filePath, () => fileSystem.writeFile(filePath, content));
		},
		writeFileRaw(filePath: string, data: Uint8Array): Promise<void> {
			return contained(filePath, () => fileSystem.writeFileRaw(filePath, data));
		},
		async mkdir(dirPath: string): Promise<void> {
			await contained(dirPath, () => fileSystem.mkdir(dirPath, { recursive: true }));
		},
		readdir(dirPath: string): Promise<string[]> {
			return contained(dirPath, () => (capture ? capture.readdir(dirPath) : fileSystem.readdir(dirPath)));
		},
		async exists(filePath: string): Promise<boolean> {
			try {
				await contained(filePath, () => fileSystem.stat(filePath));
				return true;
			} catch {
				return false;
			}
		},
		join(...paths: string[]): string {
			return capture ? capture.join(...paths) : fileSystem.join(...paths);
		},
		dirname(filePath: string): string {
			return fileSystem.dirname(filePath);
		},
	};
}

function importedSources(project: UamProject, names: ProjectReadResult['componentSourceNames']) {
	const snapshot = captureProjectSources(project);
	const imported = new Map(
		(names ?? []).map((entry) => [
			JSON.stringify([entry.packageId, entry.resourceId, entry.branch]),
			entry.fileName,
		]),
	);
	if (imported.size !== names?.length) return null;
	const seen = new Set<string>();
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			const key = `${pkg.id}/${resource.id}`;
			if (seen.has(key) || pkg.id.includes('/') || resource.id.includes('/') || resource.id === 'package.xml')
				return null;
			seen.add(key);
			if (resource.kind !== 'component') continue;
			const identity = JSON.stringify([pkg.id, resource.id, resource.branch]);
			const name = imported.get(identity);
			if (!name || /[\\/:]/.test(name) || name.replace(/\.xml$/i, '') !== resource.name) return null;
			snapshot.files.get(key)!.fileName = name;
			imported.delete(identity);
		}
	}
	return imported.size ? null : snapshot;
}

async function hasFullUamFidelity(
	document: Awaited<ReturnType<ProjectReader['read']>>,
	project: UamProject,
): Promise<boolean> {
	const sourceFiles = new Map<string, string | Uint8Array>();
	const materializedFiles = new Map<string, string | Uint8Array>();
	const sourceDirectories = new Set<string>();
	const materializedDirectories = new Set<string>();
	try {
		// Materialization can throw synchronously. Do not leave a rejected writer outside Promise.all.
		const materialized = materializeUamProject(project);
		await Promise.all([
			new ProjectWriter(createCaptureFileSystem(sourceFiles, sourceDirectories)).write(document, 'Project.fairy'),
			new ProjectWriter(createCaptureFileSystem(materializedFiles, materializedDirectories)).write(
				materialized,
				'Project.fairy',
			),
		]);
	} catch {
		return false;
	}
	return (
		capturedFilesEqual(sourceFiles, materializedFiles) &&
		capturedDirectoriesEqual(sourceDirectories, materializedDirectories)
	);
}

export class RuntimeService {
	public constructor(
		private readonly context: BackendContext,
		private readonly cacheService: CacheService,
		private readonly eventService: EventService,
		private readonly sessionOperations: SessionOperationQueue,
	) {}

	public async expireIdleSession(sessionId: string, activity: number): Promise<void> {
		const sessions = this.context.sessions;
		if (this.sessionOperations.isBusy(sessionId)) {
			sessions.touch(sessionId);
			return;
		}
		await this.sessionOperations.run(sessionId, async () => {
			const session = sessions.peek(sessionId);
			if (!session || !sessions.isIdle(sessionId, activity)) return;
			if (session.dirty) {
				sessions.touch(sessionId);
				return;
			}
			const result = await this.closeSession({ sessionId });
			if (!result.ok) sessions.touch(sessionId);
		});
	}

	public async openSession(input: {
		projectPath: string;
	}): Promise<
		BackendResult<
			BackendSessionSnapshot,
			| InProcessLockConflictError
			| AdvisoryLockConflictError
			| BackendCapabilityUnavailableError
			| ProjectRootNotAllowedError
			| SessionLimitExceededError
		>
	> {
		const startedAt = Date.now();
		if (!this.context.fileSystem) {
			return failure('runtime', startedAt, createCapabilityUnavailableError('fileSystem'));
		}
		const fileSystem = this.context.fileSystem;
		if (this.context.allowedProjectRoots) {
			let allowed = false;
			for (const root of this.context.allowedProjectRoots) {
				try {
					await assertProjectPathContained(fileSystem, root, input.projectPath);
					allowed = true;
					break;
				} catch (error) {
					if ((error as { code?: unknown }).code !== 'EACCES') throw error;
				}
			}
			if (!allowed) {
				return failure('runtime', startedAt, {
					code: 'project_root_not_allowed',
					message: 'Project path is outside the configured allowed roots.',
					projectPath: input.projectPath,
				});
			}
		}
		const resolved = await resolveCanonicalProjectRoot(fileSystem, input.projectPath);
		const { fairyPath, canonicalProjectPath, canonicalPathKey } = resolved;
		await fileSystem.validateProjectRoot?.(canonicalProjectPath);
		const lockFilePath =
			fileSystem.getSessionLockPath?.(canonicalProjectPath) ??
			fileSystem.join(canonicalProjectPath, '.openfairygui.backend.lock');
		const sessionId = randomId();
		const limit = this.context.sessions.checkCapacity();
		if (limit) return failure('runtime', startedAt, limit);
		const reservation = this.context.sessions.reserve(sessionId, {
			canonicalPathKey,
			canonicalProjectPath,
			lockFilePath,
		});
		if ('code' in reservation) return failure('runtime', startedAt, reservation);

		let sessionLock: BackendSessionLock | null = null;
		try {
			sessionLock = await fileSystem.acquireSessionLock(lockFilePath);
			await sessionLock.writeMetadata(
				JSON.stringify(
					this.context.host?.lockMetadata?.({
						canonicalPathKey,
						canonicalProjectPath,
						lockFilePath,
					}) ?? {
						createdAt: new Date().toISOString(),
						canonicalPathKey,
					},
				),
			);
			const capture = fileSystem.replaceComponentFile
				? new ComponentSaveImport(fileSystem, fairyPath)
				: undefined;
			const reader = new ProjectReader(createProjectReaderFileSystem(fileSystem, canonicalProjectPath, capture));
			const read = await reader.readDetailed(fairyPath, { hydrateResourceBytes: true });
			if (!read.document) throw createProjectReadFailure(read.diagnostics[0]?.message);
			const document = read.document;
			const project = liftDocumentToUamProject(document);
			const sources = importedSources(project, read.componentSourceNames);
			const session: BackendSessionState = {
				sessionId,
				fairyPath,
				canonicalProjectPath,
				canonicalPathKey,
				lockFilePath,
				sessionLock,
				fileSystem,
				project,
				committedSources: sources
					? new WeakMap([[fileSystem, new Map([[fairyPath, sources]])]])
					: new WeakMap(),
				readDiagnostics: read.diagnostics,
				readComplete: read.complete,
				uamFidelity:
					sources && read.complete && (await hasFullUamFidelity(document, project)) ? 'full' : 'unsupported',
				revision: 0,
				lastSavedRevision: 0,
				dirty: false,
				lockHeld: true,
				closed: false,
			};
			if (capture?.valid && sources) {
				session.componentSaveBaseline = createComponentSaveBaseline(session, sources, capture.files);
			}
			reservation.commit(session);
			this.cacheService.refreshSession(session);
			this.eventService.emit({ kind: 'session.opened', sessionId, canonicalPathKey, revision: session.revision });

			return success('runtime', startedAt, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
			});
		} catch (error) {
			if (sessionLock) await sessionLock.release().catch(() => undefined);
			if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
				return failure('runtime', startedAt, {
					code: 'lock_conflict',
					kind: 'advisory_lock_conflict',
					message: `Advisory lock already exists for project: ${canonicalProjectPath}`,
					canonicalPathKey,
					lockFilePath,
				});
			}
			if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOTSUP') {
				return failure('runtime', startedAt, {
					...createCapabilityUnavailableError('fileSystem'),
					message: error instanceof Error ? error.message : String(error),
				});
			}
			throw error;
		} finally {
			reservation.release();
		}
	}

	public openProjectSession(
		input: OpenProjectSessionInput,
	): BackendResult<
		BackendSessionSnapshot,
		InProcessLockConflictError | SessionIdConflictError | SessionLimitExceededError
	> {
		const startedAt = Date.now();
		const sessionId = input.sessionId ?? randomId();
		if (this.context.sessions.has(sessionId)) {
			return failure('runtime', startedAt, {
				code: 'session_id_conflict',
				message: `Session id is already in use: ${sessionId}`,
				sessionId,
			});
		}
		const storage = input.storage;
		const memoryProjectPath = `memory://${sessionId}`;
		const canonicalProjectPath =
			storage?.canonicalProjectPath ??
			input.canonicalProjectPath ??
			(storage ? storage.fileSystem.dirname(storage.fairyPath) || '.' : memoryProjectPath);
		const canonicalPathKey =
			storage?.canonicalPathKey ??
			input.canonicalPathKey ??
			(storage
				? normalizeComparablePath(canonicalProjectPath, storage.fileSystem.caseSensitivePaths)
				: canonicalProjectPath.toLowerCase());
		// Normalize before claiming a path: malformed native input must not leave a reservation behind.
		const project = normalizeUamProject(input.project);
		const readDiagnostics =
			project.unsupportedResourceAttributes?.map(unsupportedResourceAttributeDiagnostic) ?? [];
		const limit = this.context.sessions.checkCapacity();
		if (limit) return failure('runtime', startedAt, limit);
		const reservation = this.context.sessions.reserve(sessionId, { canonicalPathKey, canonicalProjectPath });
		if ('code' in reservation) return failure('runtime', startedAt, reservation);

		const session: BackendSessionState = {
			sessionId,
			fairyPath: storage?.fairyPath ?? canonicalProjectPath,
			canonicalProjectPath,
			canonicalPathKey,
			lockFilePath: '',
			sessionLock: null,
			fileSystem: storage?.fileSystem,
			committedSources: new WeakMap(),
			project,
			readDiagnostics,
			readComplete: readDiagnostics.length === 0,
			uamFidelity: readDiagnostics.length === 0 ? 'full' : 'unsupported',
			revision: 0,
			lastSavedRevision: 0,
			dirty: false,
			lockHeld: false,
			closed: false,
		};
		reservation.commit(session);
		this.cacheService.refreshSession(session);
		this.eventService.emit({ kind: 'session.opened', sessionId, canonicalPathKey, revision: session.revision });

		return success('runtime', startedAt, toSessionSnapshot(session, this.context.capabilities), {
			sessionId: session.sessionId,
			revision: session.revision,
		});
	}

	public async closeSession(input: {
		sessionId: string;
	}): Promise<BackendResult<{ sessionId: string; closed: true }, SessionNotFoundError | SessionCloseFailedError>> {
		const startedAt = Date.now();
		const session = this.context.sessions.get(input.sessionId);
		if (!session || session.closed) {
			return failure('runtime', startedAt, createSessionNotFoundError(input.sessionId));
		}

		this.eventService.emit({
			kind: 'session.closeRequested',
			sessionId: session.sessionId,
			canonicalPathKey: session.canonicalPathKey,
			revision: session.revision,
		});
		try {
			await session.sessionLock?.release();
		} catch (error) {
			return failure(
				'runtime',
				startedAt,
				{
					code: 'session_close_failed',
					message: error instanceof Error ? error.message : String(error),
					sessionId: session.sessionId,
					lockFilePath: session.lockFilePath,
				},
				toSessionSnapshot(session, this.context.capabilities),
				{ sessionId: session.sessionId, revision: session.revision },
			);
		}
		session.sessionLock = null;
		session.lockHeld = false;
		session.closed = true;
		this.context.sessions.remove(session);
		this.cacheService.removeSession(session.sessionId);
		this.eventService.emit({
			kind: 'session.closed',
			sessionId: session.sessionId,
			canonicalPathKey: session.canonicalPathKey,
			revision: session.revision,
		});
		this.eventService.removeSession(session.sessionId);

		return success(
			'runtime',
			startedAt,
			{
				sessionId: session.sessionId,
				closed: true,
			},
			{ sessionId: session.sessionId, revision: session.revision },
		);
	}
}
