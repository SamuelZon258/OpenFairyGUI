import {
	type ProjectSourceSnapshot,
	captureProjectSources,
	staleProjectSources,
	commitUamProjectSourcePaths,
	materializeUamProject,
	validateUamProject,
} from '@openfairygui/core/uam';
import type { BackendDiagnostic } from '../contracts.js';
import { normalizeComparablePath, type PathPolicyViolationError, validateSaveTarget } from '../path-policy.js';
import type {
	BackendCapabilityUnavailableError,
	BackendFileSystem,
	BackendResult,
	BackendSessionSnapshot,
	InProcessLockConflictError,
	MaterializeSessionInput,
	MaterializeSessionSnapshot,
	MaterializeValidationFailedError,
	MaterializeWriteFailedError,
	ComponentSaveBlockedError,
	SaveComponentInput,
	SaveComponentSnapshot,
	SavePartialFailureError,
	SaveSessionInput,
	SessionNotFoundError,
	SessionStaleWriteError,
	ResourceMoveBlockedError,
	UamFidelityUnsupportedError,
} from '../runtime/contracts.js';
import { checkResourceMoves, moveDestinations } from './resource-move-policy.js';
import type { CacheService } from './cache-service.js';
import {
	captureComponentSaveInput,
	invalidateComponentSave,
	recordSaveFailure,
	saveSessionComponent,
} from './component-save-service.js';
import { type BackendContext, type BackendSessionState, failure, success } from './context.js';
import type { EventService } from './event-service.js';
import type { SessionOperationQueue } from './session-operation-queue.js';
import { createSessionNotFoundError, createStaleWriteError, toSessionSnapshot } from './session-utils.js';
import { type ProjectWriteAttempt, writeSessionProject } from './session-project-writer.js';

function createCapabilityUnavailableError(message: string): BackendCapabilityUnavailableError {
	return {
		code: 'capability_unavailable',
		message,
		capability: 'fileSystem',
		requiredAdapter: 'BackendFileSystem',
	};
}

function createUamFidelityUnsupportedError(session: BackendSessionState): UamFidelityUnsupportedError {
	return {
		code: 'uam_fidelity_unsupported',
		message: 'The source project contains formal properties that the current UAM cannot preserve.',
		sessionId: session.sessionId,
		canonicalPathKey: session.canonicalPathKey,
	};
}

function materializationFailureMessage(error: unknown): string {
	try {
		if (error && typeof error === 'object') {
			const message: unknown = Object.getOwnPropertyDescriptor(error, 'message')?.value;
			if (typeof message === 'string') return message;
		}
	} catch {
		// A thrown proxy may reject inspection. Never coerce it into a diagnostic.
	}
	return 'UAM materialization failed.';
}

function validationDiagnostics(sessionProject: Parameters<typeof validateUamProject>[0]): BackendDiagnostic[] {
	const issues = validateUamProject(sessionProject);
	return issues.map((issue) => ({
		code: 'materialize_validation_failed',
		message: issue.message,
		severity: 'error',
		path: issue.path,
		operationKind: 'materializeSession',
	}));
}

function toMaterializeSnapshot(
	session: BackendSessionState,
	capabilities: Parameters<typeof toSessionSnapshot>[1],
	input: {
		reason?: string;
		writtenPaths: string[];
		skippedPaths: string[];
		diagnostics: BackendDiagnostic[];
	},
): MaterializeSessionSnapshot {
	return {
		...toSessionSnapshot(session, capabilities),
		mode: 'fullProject',
		reason: input.reason,
		materializeRevision: session.revision,
		saveRevision: session.lastSavedRevision,
		writtenPaths: [...input.writtenPaths],
		skippedPaths: [...input.skippedPaths],
		diagnostics: input.diagnostics.map((diagnostic) => ({ ...diagnostic })),
	};
}

function storageCanonicalTarget(input: NonNullable<MaterializeSessionInput['storage']>): {
	fileSystem: BackendFileSystem;
	fairyPath: string;
	canonicalProjectPath: string;
	canonicalPathKey: string;
} {
	const canonicalProjectPath = input.canonicalProjectPath ?? (input.fileSystem.dirname(input.fairyPath) || '.');
	return {
		fileSystem: input.fileSystem,
		fairyPath: input.fairyPath,
		canonicalProjectPath,
		canonicalPathKey:
			input.canonicalPathKey ??
			normalizeComparablePath(canonicalProjectPath, input.fileSystem.caseSensitivePaths),
	};
}

export class PersistenceService {
	public constructor(
		private readonly context: Pick<
			BackendContext,
			'capabilities' | 'verifyResourceMove' | 'isolatedScratchFileSystem'
		> & {
			sessions: Pick<BackendContext['sessions'], 'get' | 'reserve'>;
		},
		private readonly cacheService: CacheService,
		private readonly eventService: EventService,
		private readonly sessionOperations: SessionOperationQueue,
	) {}

	public async saveComponent(
		input: SaveComponentInput,
	): Promise<
		BackendResult<
			SaveComponentSnapshot,
			SessionNotFoundError | SessionStaleWriteError | ComponentSaveBlockedError | SavePartialFailureError
		>
	> {
		const startedAt = Date.now();
		const captured = captureComponentSaveInput(input);
		if ('code' in captured) return failure('authoring', startedAt, captured);
		const { sessionId, expectedRevision, selector } = captured;
		return this.sessionOperations.run(sessionId, async () => {
			const session = this.context.sessions.get(sessionId);
			if (!session || session.closed)
				return failure('authoring', startedAt, createSessionNotFoundError(sessionId));
			if (expectedRevision !== session.revision)
				return failure(
					'authoring',
					startedAt,
					createStaleWriteError(session, expectedRevision),
					toSessionSnapshot(session, this.context.capabilities),
					{ sessionId, revision: session.revision },
				);
			return saveSessionComponent(
				session,
				selector,
				startedAt,
				this.context.capabilities,
				this.cacheService,
				this.eventService,
			);
		});
	}

	public async saveSession(
		input: SaveSessionInput,
	): Promise<
		BackendResult<
			BackendSessionSnapshot | MaterializeSessionSnapshot,
			| SessionNotFoundError
			| SessionStaleWriteError
			| SavePartialFailureError
			| ResourceMoveBlockedError
			| UamFidelityUnsupportedError
			| MaterializeValidationFailedError
			| MaterializeWriteFailedError
			| PathPolicyViolationError
			| InProcessLockConflictError
			| BackendCapabilityUnavailableError
		>
	> {
		if (input.force === true || input.mode === 'materializeCleanSession') {
			return this.materializeSession({
				sessionId: input.sessionId,
				expectedRevision: input.expectedRevision,
				targetPath: input.targetPath,
				fileSystem: input.fileSystem,
				mode: 'fullProject',
				reason: 'force_save',
			});
		}
		const captured = { ...input };
		return this.sessionOperations.run(captured.sessionId, () => this.saveSessionExclusive(captured));
	}

	private async writeProject(
		session: BackendSessionState,
		fileSystem: BackendFileSystem,
		fairyPath: string,
		document: ReturnType<typeof materializeUamProject>,
		attempt: ProjectWriteAttempt,
	) {
		const key = await fileSystem.resolvePath(fairyPath);
		const targets = session.committedSources.get(fileSystem) ?? new Map<string, ProjectSourceSnapshot>();
		const previous = targets.get(key);
		if (session.lockHeld && !previous) throw new Error('Cannot verify imported project ownership at this target.');
		const current = captureProjectSources(session.project);
		const warnings = await writeSessionProject({
			fileSystem,
			document,
			fairyPath,
			importedFiles: session.lockHeld ? previous?.files : undefined,
			outputFiles: current.files,
			moveDestinations: moveDestinations(this.context, session, fileSystem, previous?.files, current.files),
			...staleProjectSources(previous, current),
			attempt,
		});
		// Full writes (including materialization and rebinding) supersede the original imported bytes.
		invalidateComponentSave(session);
		targets.set(key, current);
		session.committedSources.set(fileSystem, targets);
		return warnings;
	}

	private finishSuccessfulSave(session: BackendSessionState): void {
		session.lastSavedRevision = session.revision;
		session.dirty = false;
		const cacheEntry = this.cacheService.refreshSession(session);
		this.eventService.emit({
			kind: 'save.completed',
			sessionId: session.sessionId,
			canonicalPathKey: session.canonicalPathKey,
			revision: session.revision,
		});
		this.eventService.emit({
			kind: 'cache.updated',
			sessionId: session.sessionId,
			canonicalPathKey: session.canonicalPathKey,
			revision: session.revision,
			cacheRevision: cacheEntry.revision,
		});
	}

	private rejectResourceAttributeLoss(
		session: BackendSessionState,
		expectedRevision: number | undefined,
		startedAt: number,
	) {
		const error =
			expectedRevision !== undefined && expectedRevision !== session.revision
				? createStaleWriteError(session, expectedRevision)
				: createUamFidelityUnsupportedError(session);
		return failure('authoring', startedAt, error, toSessionSnapshot(session, this.context.capabilities), {
			sessionId: session.sessionId,
			revision: session.revision,
		});
	}

	private async saveSessionExclusive(
		input: SaveSessionInput,
	): Promise<
		BackendResult<
			BackendSessionSnapshot | MaterializeSessionSnapshot,
			| SessionNotFoundError
			| SessionStaleWriteError
			| SavePartialFailureError
			| ResourceMoveBlockedError
			| UamFidelityUnsupportedError
			| MaterializeValidationFailedError
			| MaterializeWriteFailedError
			| PathPolicyViolationError
			| InProcessLockConflictError
			| BackendCapabilityUnavailableError
		>
	> {
		const startedAt = Date.now();
		const session = this.context.sessions.get(input.sessionId);
		if (!session || session.closed) {
			return failure('authoring', startedAt, createSessionNotFoundError(input.sessionId));
		}
		if (session.project.unsupportedResourceAttributes?.length) {
			return this.rejectResourceAttributeLoss(session, input.expectedRevision, startedAt);
		}
		const fileSystem = session.fileSystem ?? input.fileSystem;
		if (!fileSystem) {
			return failure(
				'authoring',
				startedAt,
				createCapabilityUnavailableError('saveSession requires an injected BackendFileSystem adapter.'),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}
		if (input.expectedRevision !== undefined && input.expectedRevision !== session.revision) {
			return failure(
				'authoring',
				startedAt,
				createStaleWriteError(session, input.expectedRevision),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}
		const targetViolation = await validateSaveTarget(fileSystem, session.fairyPath, input.targetPath);
		if (targetViolation) {
			return failure(
				'authoring',
				startedAt,
				targetViolation,
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}
		if (!session.dirty) {
			return success('authoring', startedAt, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
			});
		}
		if (session.uamFidelity === 'unsupported') {
			return failure(
				'authoring',
				startedAt,
				createUamFidelityUnsupportedError(session),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}

		const blocked = await checkResourceMoves(this.context, session, {
			phase: 'save',
			fileSystem,
			fairyPath: session.fairyPath,
			expectedRevision: input.expectedRevision,
		});
		if (blocked)
			return failure('authoring', startedAt, blocked, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
			});
		const attempt: ProjectWriteAttempt = { writtenPaths: [], failedPaths: [], inTransaction: false };
		this.eventService.emit({
			kind: 'save.started',
			sessionId: session.sessionId,
			canonicalPathKey: session.canonicalPathKey,
			revision: session.revision,
		});
		try {
			const warnings = await this.writeProject(
				session,
				fileSystem,
				session.fairyPath,
				materializeUamProject(session.project),
				attempt,
			);
			session.fileSystem ??= fileSystem;
			commitUamProjectSourcePaths(session.project);
			this.finishSuccessfulSave(session);
			return success('authoring', startedAt, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
				warnings,
			});
		} catch (error) {
			const outcome = recordSaveFailure(session, error, attempt);
			this.cacheService.invalidateSession(session);
			this.eventService.emit({
				kind: 'save.failed',
				sessionId: session.sessionId,
				canonicalPathKey: session.canonicalPathKey,
				revision: session.revision,
			});
			return failure(
				'authoring',
				startedAt,
				{
					code: 'save_partial_failure',
					...outcome,
					sessionId: session.sessionId,
					canonicalPathKey: session.canonicalPathKey,
					attemptedRevision: session.revision,
					lastSavedRevision: session.lastSavedRevision,
					committedPaths: attempt.writtenPaths,
					failedPaths: attempt.failedPaths,
				},
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}
	}

	public async materializeSession(
		input: MaterializeSessionInput,
	): Promise<
		BackendResult<
			MaterializeSessionSnapshot,
			| SessionNotFoundError
			| SessionStaleWriteError
			| ResourceMoveBlockedError
			| UamFidelityUnsupportedError
			| MaterializeValidationFailedError
			| MaterializeWriteFailedError
			| PathPolicyViolationError
			| InProcessLockConflictError
			| BackendCapabilityUnavailableError
		>
	> {
		const captured = { ...input, storage: input.storage && { ...input.storage } };
		return this.sessionOperations.run(captured.sessionId, () => this.materializeSessionExclusive(captured));
	}

	private async materializeSessionExclusive(
		input: MaterializeSessionInput,
	): Promise<
		BackendResult<
			MaterializeSessionSnapshot,
			| SessionNotFoundError
			| SessionStaleWriteError
			| ResourceMoveBlockedError
			| UamFidelityUnsupportedError
			| MaterializeValidationFailedError
			| MaterializeWriteFailedError
			| PathPolicyViolationError
			| InProcessLockConflictError
			| BackendCapabilityUnavailableError
		>
	> {
		const startedAt = Date.now();
		const session = this.context.sessions.get(input.sessionId);
		if (!session || session.closed) {
			return failure('authoring', startedAt, createSessionNotFoundError(input.sessionId));
		}
		if (session.project.unsupportedResourceAttributes?.length) {
			return this.rejectResourceAttributeLoss(session, input.expectedRevision, startedAt);
		}
		if (input.expectedRevision !== undefined && input.expectedRevision !== session.revision) {
			return failure(
				'authoring',
				startedAt,
				createStaleWriteError(session, input.expectedRevision),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}

		const storageTarget = input.storage ? storageCanonicalTarget(input.storage) : null;
		const fileSystem = storageTarget?.fileSystem ?? input.fileSystem ?? session.fileSystem;
		if (!fileSystem) {
			return failure(
				'authoring',
				startedAt,
				createCapabilityUnavailableError('materializeSession requires an injected BackendFileSystem adapter.'),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}

		const fairyPath = storageTarget?.fairyPath ?? session.fairyPath;
		if (
			session.lockHeld &&
			(fileSystem !== session.fileSystem ||
				fairyPath !== session.fairyPath ||
				(storageTarget &&
					(storageTarget.canonicalPathKey !== session.canonicalPathKey ||
						storageTarget.canonicalProjectPath !== session.canonicalProjectPath)))
		) {
			return failure(
				'authoring',
				startedAt,
				{
					code: 'path_policy_violation',
					message: 'A locked file-backed session must keep its opened storage binding.',
					policy: 'save_target',
					attemptedPath: fairyPath,
					allowedPath: session.fairyPath,
				},
				toSessionSnapshot(session, this.context.capabilities),
				{ sessionId: session.sessionId, revision: session.revision },
			);
		}
		const targetViolation = await validateSaveTarget(fileSystem, fairyPath, input.targetPath);
		if (targetViolation) {
			return failure(
				'authoring',
				startedAt,
				targetViolation,
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}

		if (session.uamFidelity === 'unsupported') {
			return failure(
				'authoring',
				startedAt,
				createUamFidelityUnsupportedError(session),
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
				},
			);
		}

		const blocked = await checkResourceMoves(this.context, session, {
			phase: 'materialize',
			fileSystem,
			fairyPath,
			expectedRevision: input.expectedRevision,
		});
		if (blocked)
			return failure('authoring', startedAt, blocked, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
			});
		const diagnostics = validationDiagnostics(session.project);
		if (diagnostics.length > 0) {
			const error: MaterializeValidationFailedError = {
				code: 'materialize_validation_failed',
				message: `UAM materialize validation failed with ${diagnostics.length} issue(s).`,
				sessionId: session.sessionId,
				canonicalPathKey: session.canonicalPathKey,
				issueCount: diagnostics.length,
				diagnostics,
			};
			return failure('authoring', startedAt, error, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
				diagnostics,
			});
		}

		let document: ReturnType<typeof materializeUamProject>;
		try {
			document = materializeUamProject(session.project);
		} catch (error) {
			const message = materializationFailureMessage(error);
			const diagnosticsFromError: BackendDiagnostic[] = [
				{
					code: 'materialize_validation_failed',
					message,
					severity: 'error',
					operationKind: 'materializeSession',
				},
			];
			return failure(
				'authoring',
				startedAt,
				{
					code: 'materialize_validation_failed',
					message,
					sessionId: session.sessionId,
					canonicalPathKey: session.canonicalPathKey,
					issueCount: diagnosticsFromError.length,
					diagnostics: diagnosticsFromError,
				},
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
					diagnostics: diagnosticsFromError,
				},
			);
		}

		const attempt: ProjectWriteAttempt = { writtenPaths: [], failedPaths: [], inTransaction: false };
		const skippedPaths: string[] = [];
		const reservation = storageTarget ? this.context.sessions.reserve(session.sessionId, storageTarget) : null;
		if (reservation && 'code' in reservation) {
			return failure('authoring', startedAt, reservation, toSessionSnapshot(session, this.context.capabilities), {
				sessionId: session.sessionId,
				revision: session.revision,
			});
		}
		this.eventService.emit({
			kind: 'save.started',
			sessionId: session.sessionId,
			canonicalPathKey: storageTarget?.canonicalPathKey ?? session.canonicalPathKey,
			revision: session.revision,
		});
		try {
			const isSessionStorageTarget = fileSystem === session.fileSystem && fairyPath === session.fairyPath;
			const warnings = await this.writeProject(session, fileSystem, fairyPath, document, attempt);
			if (isSessionStorageTarget || storageTarget) {
				commitUamProjectSourcePaths(session.project);
			}
			reservation?.commit(session);
			this.finishSuccessfulSave(session);
			return success(
				'authoring',
				startedAt,
				toMaterializeSnapshot(session, this.context.capabilities, {
					reason: input.reason,
					writtenPaths: attempt.writtenPaths,
					skippedPaths,
					diagnostics: [],
				}),
				{
					sessionId: session.sessionId,
					revision: session.revision,
					warnings,
				},
			);
		} catch (error) {
			const outcome = recordSaveFailure(session, error, attempt);
			const diagnosticsFromError: BackendDiagnostic[] = [
				{
					code: 'write_failed',
					message: outcome.message,
					severity: 'error',
					path: attempt.failedPaths[0],
					operationKind: 'materializeSession',
				},
			];
			this.cacheService.invalidateSession(session);
			this.eventService.emit({
				kind: 'save.failed',
				sessionId: session.sessionId,
				canonicalPathKey: session.canonicalPathKey,
				revision: session.revision,
				diagnostics: diagnosticsFromError,
			});
			return failure(
				'authoring',
				startedAt,
				{
					code: 'write_failed',
					...outcome,
					sessionId: session.sessionId,
					canonicalPathKey: session.canonicalPathKey,
					attemptedRevision: session.revision,
					lastSavedRevision: session.lastSavedRevision,
					writtenPaths: attempt.writtenPaths,
					failedPaths: attempt.failedPaths,
					skippedPaths,
					diagnostics: diagnosticsFromError,
				},
				toSessionSnapshot(session, this.context.capabilities),
				{
					sessionId: session.sessionId,
					revision: session.revision,
					diagnostics: diagnosticsFromError,
				},
			);
		} finally {
			reservation?.release();
		}
	}
}
