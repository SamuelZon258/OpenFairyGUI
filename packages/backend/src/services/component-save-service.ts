import { assertProjectPathContained } from '../path-policy.js';
import {
	type BackendCapabilities,
	type BackendResult,
	type ComponentSaveBlockedError,
	ProjectWriteTransactionError,
	type ProjectWriteTransactionResult,
	type SaveComponentInput,
	type SaveComponentSnapshot,
	type SavePartialFailureError,
} from '../runtime/contracts.js';
import type { CacheService } from './cache-service.js';
import { type ComponentSaveBaseline, resolveComponentSaveTarget } from './component-save-baseline.js';
import { prepareComponentSaveCandidate } from './component-save-candidate.js';
import {
	canSaveComponent,
	commitComponentSave,
	createComponentSaveLedger,
	isComponentPending,
} from './component-save-ledger.js';
import { type BackendSessionState, failure, success } from './context.js';
import type { EventService } from './event-service.js';
import type { ProjectWriteAttempt } from './session-project-writer.js';
import { toSessionSnapshot } from './session-utils.js';

function exactFields(value: unknown, keys: string[]): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return (
		(prototype === Object.prototype || prototype === null) &&
		Reflect.ownKeys(value).length === keys.length &&
		keys.every((key) => {
			const field = Object.getOwnPropertyDescriptor(value, key);
			return field?.enumerable && 'value' in field;
		})
	);
}

function validId(id: unknown): id is string {
	return typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id && !/\p{Cc}/u.test(id);
}

/** Snapshot only the SDK contract; never accept storage overrides or deferred accessors. */
export function captureComponentSaveInput(input: SaveComponentInput): SaveComponentInput | ComponentSaveBlockedError {
	let sessionId = '';
	try {
		const id = input && Object.getOwnPropertyDescriptor(input, 'sessionId')?.value;
		if (validId(id)) sessionId = id;
		if (sessionId && exactFields(input, ['sessionId', 'expectedRevision', 'selector'])) {
			const { expectedRevision, selector } = input;
			if (
				Number.isSafeInteger(expectedRevision) &&
				expectedRevision >= 0 &&
				exactFields(selector, ['packageId', 'componentResourceId'])
			) {
				const { packageId, componentResourceId } = selector;
				if (validId(packageId) && validId(componentResourceId))
					return { sessionId, expectedRevision, selector: { packageId, componentResourceId } };
			}
		}
	} catch {
		// Uninspectable native inputs fail closed before entering the session queue.
	}
	return { code: 'component_save_blocked', sessionId, message: 'Invalid saveComponent input.' };
}

export function invalidateComponentSave(session: BackendSessionState): void {
	delete session.componentSaveBaseline;
	delete session.componentSaveLedger;
}

function ownValue(source: object, key: PropertyKey): unknown {
	return Object.getOwnPropertyDescriptor(source, key)?.value;
}

/** Validate only detached data: a rejection can be a proxy or change between reads. */
function captureTransactionFailure(error: unknown) {
	if (!error || typeof error !== 'object') return;
	try {
		const paths = ownValue(error, 'recoveryPaths');
		if (!Array.isArray(paths)) return;
		const length = ownValue(paths, 'length');
		if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return;
		const recoveryPaths: string[] = [];
		for (let index = 0; index < length; index++) {
			const path = ownValue(paths, index);
			if (typeof path !== 'string') return;
			recoveryPaths.push(path);
		}
		const snapshot = {
			code: ownValue(error, 'code'),
			message: ownValue(error, 'message'),
			diskMayBePartiallyUpdated: ownValue(error, 'diskMayBePartiallyUpdated'),
			recoveryPaths,
		};
		if (ProjectWriteTransactionError.is(snapshot)) return snapshot;
	} catch {
		// Uninspectable rejections cannot establish rollback.
	}
}

export function recordSaveFailure(
	session: BackendSessionState,
	error: unknown,
	attempt: ProjectWriteAttempt | 'component',
) {
	const transaction = attempt === 'component' || attempt.inTransaction ? captureTransactionFailure(error) : undefined;
	const diskMayBePartiallyUpdated = transaction?.diskMayBePartiallyUpdated ?? true;
	if (diskMayBePartiallyUpdated) invalidateComponentSave(session);
	else if (attempt !== 'component') attempt.writtenPaths.length = 0;
	return {
		message:
			transaction?.message ??
			(attempt === 'component' ? 'Component replacement failed.' : 'Project write failed.'),
		diskMayBePartiallyUpdated,
		...(transaction?.recoveryPaths.length ? { recoveryPaths: transaction.recoveryPaths } : {}),
	};
}

export function componentSaveLedger(session: BackendSessionState) {
	const baseline = session.componentSaveBaseline;
	if (!baseline) return;
	if (
		session.fileSystem !== baseline.fileSystem ||
		session.sessionLock !== baseline.lock ||
		session.fairyPath !== baseline.fairyPath ||
		session.canonicalProjectPath !== baseline.projectRoot
	) {
		invalidateComponentSave(session);
		return;
	}
	// A later clean revision must already have an accounted ledger; it is not a fresh import.
	if (!session.componentSaveLedger && !session.dirty && session.revision === 0 && session.lastSavedRevision === 0)
		session.componentSaveLedger = createComponentSaveLedger(session.revision);
	return session.componentSaveLedger;
}

type Target = NonNullable<ReturnType<typeof resolveComponentSaveTarget>>;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** No replacement means no adapter lock-token check. Verify the live binding and guarded bytes, read-only. */
async function cleanTargetMatches(
	{ fileSystem, projectRoot, fairyPath }: ComponentSaveBaseline,
	target: Target,
	candidate: Uint8Array,
) {
	if ((await fileSystem.resolvePath(projectRoot)) !== projectRoot) return false;
	const projects = (await fileSystem.readdir(projectRoot)).filter((name) => /\.fairy$/i.test(name));
	if (projects.length !== 1 || fileSystem.join(projectRoot, projects[0]) !== fairyPath) return false;
	for (const { path, bytes } of target.guards) {
		if (path === target.targetPath && !sameBytes(bytes, candidate)) return false;
		await assertProjectPathContained(fileSystem, projectRoot, path);
		if ((await fileSystem.resolvePath(path)) !== path || !sameBytes(bytes, await fileSystem.readFileRaw(path)))
			return false;
	}
	return true;
}

/** Called exclusively on the existing session queue after checking the edit revision. */
export async function saveSessionComponent(
	session: BackendSessionState,
	selector: SaveComponentInput['selector'],
	startedAt: number,
	capabilities: BackendCapabilities,
	cache: CacheService,
	events: EventService,
): Promise<BackendResult<SaveComponentSnapshot, ComponentSaveBlockedError | SavePartialFailureError>> {
	const { sessionId, revision, canonicalPathKey } = session;
	const meta = { sessionId, revision };
	const blocked = (message: string) =>
		failure(
			'authoring',
			startedAt,
			{
				code: 'component_save_blocked' as const,
				sessionId,
				message,
			},
			toSessionSnapshot(session, capabilities),
			meta,
		);
	const snapshot = (written: boolean): SaveComponentSnapshot => ({
		...meta,
		selector: { ...selector },
		written,
		dirty: session.dirty,
		lastSavedRevision: session.lastSavedRevision,
	});
	const ledger = componentSaveLedger(session);
	const baseline = session.componentSaveBaseline;
	if (!baseline?.fileSystem.replaceComponentFile || !ledger || !canSaveComponent(ledger, session, selector))
		return blocked('Component save requires the original locked import and independent plain-text edits.');
	const { fileSystem, fairyPath, projectRoot, lock } = baseline;
	let target: Target | undefined;
	let bytes: Uint8Array;
	try {
		target = resolveComponentSaveTarget(session, selector);
		if (!target || (await fileSystem.resolvePath(projectRoot)) !== projectRoot)
			return blocked('Cannot verify the original component source.');
		await fileSystem.validateProjectRoot?.(projectRoot);
		bytes = await prepareComponentSaveCandidate({
			fileSystem,
			fairyPath,
			projectRoot,
			project: session.project,
			selector,
			targetPath: target.targetPath,
			guards: target.guards,
		});
		if (!isComponentPending(ledger, selector)) {
			if (!(await cleanTargetMatches(baseline, target, bytes)))
				return blocked('The component source no longer matches the saved state.');
			return success('authoring', startedAt, snapshot(false), meta);
		}
	} catch {
		return blocked('Cannot verify a lossless component XML replacement.');
	}

	const event = () => ({
		...meta,
		canonicalPathKey,
		payload: { scope: 'component', selector, dirty: session.dirty },
	});
	events.emit({ kind: 'componentSave.started', ...event() });
	let result: ProjectWriteTransactionResult;
	try {
		result = await baseline.fileSystem.replaceComponentFile({
			projectRoot,
			lock,
			targetPath: target.targetPath,
			guards: target.guards,
			bytes: new Uint8Array(bytes),
		});
	} catch (error) {
		const outcome = recordSaveFailure(session, error, 'component');
		cache.invalidateSession(session);
		events.emit({ kind: 'componentSave.failed', ...event() });
		return failure(
			'authoring',
			startedAt,
			{
				code: 'save_partial_failure',
				...outcome,
				sessionId,
				canonicalPathKey,
				attemptedRevision: revision,
				lastSavedRevision: session.lastSavedRevision,
				committedPaths: [],
				failedPaths: [target.targetPath],
			},
			toSessionSnapshot(session, capabilities),
			meta,
		);
	}

	// From this point the adapter has confirmed the file. Never report a rollback for bookkeeping errors.
	target.confirm(bytes);
	session.dirty = commitComponentSave(ledger, selector);
	session.lastSavedRevision = ledger.lastSavedRevision;
	const entry = cache.refreshSession(session);
	events.emit({ kind: 'componentSave.completed', ...event() });
	events.emit({ kind: 'cache.updated', ...meta, canonicalPathKey, cacheRevision: entry.revision });
	const warnings = result.retainedBackupPaths?.map((path) => ({
		code: 'save_backup_retained',
		message: `The component was saved, but the previous copy could not be removed: ${path}`,
	}));
	return success('authoring', startedAt, snapshot(true), { ...meta, warnings });
}
