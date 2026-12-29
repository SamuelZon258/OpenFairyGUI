import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
	materializeUamProject,
	normalizeUamProject,
	projectSourceFiles,
	type UamProject,
} from '@openfairygui/core/uam';
import { applyUamTransactionAppAsync } from '@openfairygui/functions/uam';
import { compileIntent, type Blocker, type EditPlan } from '@openfairygui/functions';
import type { BackendFileSystem, BackendResult, BackendRuntime, BackendTransactionPreview } from '../runtime.js';
import type { AuthorHost, AuthorRequest, AuthorResult, Draft } from '../runtime/authoring.js';
import { captureProject } from './capture-project.js';
import { authorize, checkEntry, checkPlan, DraftFailure, hash, inventory, statIfPresent } from './authoring-storage.js';

function fail(code: string, next: string): never {
	throw new DraftFailure(code, next);
}
function stale(): never {
	fail('stale_baseline', 'Plan again against the saved project and current authorization.');
}
// The reader discovers folders depth-first; UAM appends missing ancestors. Only this collection
// is unordered. Sort complete normalized entries, retaining duplicates and all folder metadata.
function reopenSnapshot(project: UamProject) {
	const normalized = normalizeUamProject(project);
	const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
	for (const pkg of normalized.packages)
		pkg.folders.sort((a, b) => compare(a.branch, b.branch) || compare(a.path, b.path));
	return normalized;
}
function mismatch(): never {
	fail('candidate_mismatch', 'Inspect unexpected file or model changes before planning again.');
}
function fidelity(): never {
	fail(
		'uam_fidelity_unsupported',
		'Use a complete project that can be serialized without changing unrequested bytes.',
	);
}

// Snapshot only data, without invoking getters, toJSON or iterators supplied by a caller.
export function requestData(value: unknown, depth = 0, budget = { nodes: 100_000 }): unknown {
	if (depth > 32 || --budget.nodes < 0) fail('invalid_request', 'Use a bounded data-only request.');
	if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))
		return value;
	if (typeof value === 'object' && value) {
		const array = Array.isArray(value);
		const proto = Object.getPrototypeOf(value);
		const keys = Object.keys(value);
		if (
			(array
				? proto === Array.prototype && keys.length === value.length && keys.every((key, i) => key === String(i))
				: proto === Object.prototype || proto === null) &&
			Reflect.ownKeys(value).length === keys.length + Number(array)
		) {
			const entries = keys.map((key) => {
				const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
				if (!('value' in descriptor)) fail('invalid_request', 'Use data fields, not accessors.');
				return [key, requestData(descriptor.value, depth + 1, budget)] as const;
			});
			return array ? entries.map(([, item]) => item) : Object.fromEntries(entries);
		}
	}
	fail('invalid_request', 'Use only JSON data.');
}

function data<T>(result: BackendResult<T>) {
	if (!result.ok) fail(result.error.code, 'Check the saved project and retry in a new session.');
	return result.data;
}

export function validatedProject(runtime: BackendRuntime, sessionId: string, revision: number) {
	const state = data(runtime.readSessionState({ sessionId, expectedRevision: revision }));
	if (state.revision !== revision) stale();
	if (!state.readComplete) fail('validation_incomplete', 'Resolve incomplete source reads before retrying.');
	if (state.uamFidelity !== 'full') fidelity();
	const validation = runtime.validateSession({ sessionId });
	const report = data(validation);
	if (validation.meta.revision !== revision) stale();
	if (!report.complete || report.status === 'incomplete')
		fail('validation_incomplete', 'Provide all required project sources and decoding capabilities.');
	if (report.status !== 'valid') fail('validation_failed', 'Resolve project validation errors before continuing.');
	return state.project;
}

export async function withSession<T>(
	runtime: BackendRuntime,
	projectPath: string,
	work: (sessionId: string, revision: number) => Promise<T>,
) {
	const opened = data(await runtime.openSession({ projectPath }));
	const { sessionId, revision } = opened;
	try {
		if (!opened.lockHeld || opened.dirty || opened.canonicalProjectPath !== path.dirname(projectPath)) mismatch();
		return await work(sessionId, revision);
	} finally {
		data(await runtime.closeSession({ sessionId }));
	}
}

// ProjectWriter projects every serialized model field. Primary bytes are omitted by readSessionState;
// validation checks them in the session and the raw inventory protects them and all unmodeled files.
async function projection(project: UamProject, fairy: string) {
	const { files, directories } = await captureProject(materializeUamProject(project), fairy);
	return { files: new Map([...files].map(([name, content]) => [name, hash(content)])), directories };
}

// An existing component edit owns its XML, not the package descriptor. A new component or
// resource-level image edit also needs the corresponding descriptor. No intent owns a deletion.
async function checkedImpact(
	project: UamProject,
	plan: EditPlan,
	preview: BackendTransactionPreview,
	candidate: string,
	existingDirectories: ReadonlySet<string>,
) {
	const sources = projectSourceFiles(project);
	const targets = new Map<string, 'added' | 'updated'>();
	const addedDirectories = new Set<string>();
	for (const op of plan.operations) {
		if (!('selector' in op && 'packageId' in op.selector)) mismatch();
		const pkg = op.selector.packageId;
		if (op.kind === 'addComponent') {
			const descriptor = sources.get(`${pkg}/package.xml`);
			if (!descriptor) mismatch();
			const folder = `assets/${descriptor.packageName}`;
			targets.set(`${folder}/package.xml`, 'updated');
			const xml = path.posix.join(folder, op.component.path, `${op.component.name}.xml`);
			targets.set(xml, 'added');
			for (let dir = path.posix.dirname(xml); dir !== '.'; dir = path.posix.dirname(dir)) {
				if (!existingDirectories.has(dir)) addedDirectories.add(dir);
			}
		} else {
			const resourceId =
				op.kind === 'setImageResourceProps'
					? op.selector.resourceId
					: 'componentResourceId' in op.selector
						? op.selector.componentResourceId
						: mismatch();
			const source = sources.get(`${pkg}/${resourceId}`);
			if (!source) mismatch();
			const folder = `${source.branch ? `assets_${source.branch}` : 'assets'}/${source.packageName}`;
			targets.set(
				op.kind === 'setImageResourceProps'
					? `${folder}/${source.branch ? 'package_branch.xml' : 'package.xml'}`
					: path.posix.join(folder, source.path, source.fileName),
				'updated',
			);
		}
	}
	// Validate the entire projection before checking occupancy, including on plan-only calls.
	const files = new Set<string>();
	for (const change of preview.impact.files) {
		for (const name of change.path.split('/')) checkEntry(name);
		if (change.kind === 'directory') {
			if (change.change !== 'added' || !addedDirectories.delete(change.path)) mismatch();
		} else {
			const expected = targets.get(change.path);
			if (!expected || change.kind !== 'file' || files.has(change.path) || expected !== change.change) mismatch();
			files.add(change.path);
		}
	}
	if (!files.size || files.size !== targets.size || addedDirectories.size) mismatch();
	for (const [name, change] of targets) {
		if (change === 'added' && (await statIfPresent(path.join(candidate, name))))
			fail('source_occupied', 'Choose a new component path; an existing file is not owned by this intent.');
	}
	return [...files].sort();
}

export function authorEvidence(plan: EditPlan) {
	return [...plan.affected, ...plan.warnings];
}

interface DraftOrigin {
	/** Synchronous grant check for disclosure after an asynchronous inventory or adapter check. */
	authorized(): boolean;
	current(): Promise<void>;
	component?: string;
	project: UamProject;
	draft: Draft;
	scope: Awaited<ReturnType<typeof authorize>>;
	source: Map<string, string>;
	files: Map<string, string>;
}
const origins = new WeakMap<Draft, DraftOrigin>();

/** A staged manifest or caller-provided draft path cannot authorize source changes. */
export function draftOrigin(draft: Draft) {
	const origin = origins.get(draft);
	if (!origin || !isDeepStrictEqual(draft, origin.draft)) stale();
	return origin;
}

export async function stageNodeDraft(
	projectPath: string,
	request: AuthorRequest | undefined,
	host: AuthorHost,
	fileSystem: BackendFileSystem,
	createRuntime: NonNullable<AuthorHost['createRuntime']>,
	execution?: {
		saved: boolean;
		previewOnly: boolean;
		beforeEdit(
			scope: DraftOrigin['scope'],
			before: UamProject,
			after: UamProject,
			candidateDigest: () => Promise<string>,
		): Promise<Blocker[]>;
	},
): Promise<Draft | AuthorResult> {
	let scratch: { id: string; directory: string } | undefined;
	async function dispose(result: AuthorResult): Promise<AuthorResult> {
		if (scratch) {
			try {
				await fs.rm(scratch.directory, { recursive: true, force: true });
			} catch {
				result.evidence.push('scratch_cleanup_failed');
				result.draftId ??= scratch.id;
			}
		}
		return result;
	}
	let recovery: { id: string; baseline: string; request: AuthorRequest } | undefined;
	let phase = 'authorization';
	try {
		const intent = execution?.saved ? undefined : (requestData(request) as AuthorRequest);
		if (!execution?.saved && (!intent || (intent.mode !== 'plan' && intent.mode !== 'draft')))
			fail(
				'mode_unavailable',
				'Explicitly request plan or draft. Full editing, preview, save and publish are unavailable.',
			);
		const { mode, ...description } = intent ?? { mode: 'draft', saved: true };
		const { planId, permissionId, privateRoot: store } = host;
		const roots = [...host.allowedProjectRoots];
		if (planId !== undefined && (mode !== 'draft' || execution?.saved)) stale();
		const scope = await authorize(fileSystem, projectPath, host);
		const { root, privateRoot, fairyPath } = scope;
		const fairy = path.basename(fairyPath);
		const { getInstalledDocumentationVersion } = await import('../docs.js');
		const version = getInstalledDocumentationVersion();
		const source = await inventory(root, fairy);
		// Page order is meaningful. Do not sort request maps or normalize raw file bytes.
		const baseline = hash(JSON.stringify({ scope, version, description, files: [...source] }));
		if (planId !== undefined) await checkPlan(privateRoot, planId, baseline);
		async function current() {
			if (
				host.planId !== planId ||
				!isDeepStrictEqual(scope, await authorize(fileSystem, projectPath, host)) ||
				!isDeepStrictEqual(source, await inventory(root, fairy))
			)
				stale();
			if (planId !== undefined) await checkPlan(privateRoot, planId, baseline);
		}
		phase = 'copy';
		await fs.mkdir(privateRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'EEXIST') throw error;
		});
		if (!isDeepStrictEqual(scope, await authorize(fileSystem, projectPath, host))) stale();
		const id = randomUUID();
		const directory = path.join(privateRoot, id);
		await fs.mkdir(directory, { mode: 0o700 });
		scratch = { id, directory };
		const candidate = path.join(directory, 'project');
		const copy = path.join(candidate, fairy);
		if (
			!isDeepStrictEqual(source, await inventory(root, fairy, candidate)) ||
			!isDeepStrictEqual(source, await inventory(candidate))
		)
			stale();
		const runtime = createRuntime({ allowedProjectRoots: [candidate] });
		phase = 'preflight';
		const prepared = await withSession(runtime, copy, async (sessionId, revision) => {
			const project = validatedProject(runtime, sessionId, revision);
			const { files: before, directories } = await projection(project, fairy);
			for (const [name, digest] of before) if (source.get(name) !== digest) fidelity();
			const plan: EditPlan = execution?.saved
				? { operations: [], affected: [], warnings: [], blockers: [] }
				: compileIntent(project, intent!);
			if (plan.blockers.length) return { plan };
			if (!plan.operations.length) {
				if (!execution?.saved && !execution?.previewOnly) return { plan };
				plan.blockers = await execution.beforeEdit(scope, project, project, async () =>
					hash(JSON.stringify({ baseline, files: [...source] })),
				);
				return { plan, expected: source, edited: project, changedSources: [] };
			}
			const input = { sessionId, expectedRevision: revision, operations: plan.operations };
			const preview = data(await runtime.preflightTransaction(input));
			if (
				preview.baseRevision !== revision ||
				preview.projectedRevision !== revision + 1 ||
				data(runtime.getSession({ sessionId })).revision !== revision
			)
				stale();
			if (preview.persistence.uamFidelity !== 'full') fidelity();
			const projected = await checkedImpact(project, plan, preview, candidate, directories);
			if (mode === 'plan') return { plan, changedSources: projected };
			let expectedModel: UamProject | undefined;
			if (execution) {
				// The bounded transaction preview omits the model. Project the same batch without mutating the session.
				const projectedEdit = await applyUamTransactionAppAsync({
					project: structuredClone(project),
					operations: plan.operations,
				});
				if (!projectedEdit.ok) mismatch();
				expectedModel = projectedEdit.project;
				// Bounded readSessionState omits sourceBytes; lifting an unhydrated projection writes null.
				// Never discard actual bytes, including an empty typed array.
				for (const pkg of expectedModel.packages)
					for (const resource of pkg.resources)
						if (resource.kind !== 'component' && resource.sourceBytes === null) delete resource.sourceBytes;
				plan.blockers = await execution.beforeEdit(scope, project, expectedModel, async () => {
					// Only an already verified Unity job needs byte identity before applying the projection.
					const projectedFiles = new Map(source);
					for (const [name, sum] of (await projection(projectedEdit.project, fairy)).files)
						projectedFiles.set(name, sum);
					for (const change of preview.impact.files)
						if (change.kind === 'directory' && change.change === 'added')
							projectedFiles.set(change.path, 'directory');
					const files = [...projectedFiles].sort(([a], [b]) => {
						const x = a.split('/'),
							y = b.split('/');
						for (let i = 0; i < Math.min(x.length, y.length); i++)
							if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
						return x.length - y.length;
					});
					return hash(JSON.stringify({ baseline, files }));
				});
				if (plan.blockers.length) return { plan };
			}
			await current();
			phase = 'apply';
			recovery = { id, baseline, request: intent! };
			const applied = data(await runtime.applyTransaction(input));
			if (applied.revision !== preview.projectedRevision || !applied.dirty) stale();
			const edited = validatedProject(runtime, sessionId, applied.revision);
			if (expectedModel && !isDeepStrictEqual(edited, expectedModel)) mismatch();
			const { files: after } = await projection(edited, fairy);
			const expected = new Map(source);
			for (const name of before.keys()) if (!after.has(name)) mismatch();
			for (const [name, digest] of after) {
				if (!before.has(name) && source.has(name)) mismatch();
				expected.set(name, digest);
			}
			const changes = [...expected.keys()].filter((name) => expected.get(name) !== source.get(name)).sort();
			if (!isDeepStrictEqual(changes, projected)) mismatch();
			for (const change of preview.impact.files)
				if (change.kind === 'directory' && change.change === 'added') expected.set(change.path, 'directory');
			phase = 'save';
			const saved = data(await runtime.saveSession({ sessionId, expectedRevision: applied.revision }));
			const actual = data(runtime.getSession({ sessionId }));
			if (
				saved.revision !== applied.revision ||
				actual.revision !== saved.revision ||
				actual.lastSavedRevision !== saved.revision ||
				actual.dirty
			)
				stale();
			return { plan, expected, edited, changedSources: changes };
		});
		const { plan, changedSources } = prepared;
		const evidence = authorEvidence(plan);
		if (plan.blockers.length) return dispose({ status: 'blocked', blockers: plan.blockers, evidence });
		await current();
		if (!plan.operations.length && !prepared.edited)
			return dispose({ status: 'unchanged', blockers: [], evidence });
		const manifest = path.join(directory, 'manifest.json');
		if (mode === 'plan') {
			await fs.rm(candidate, { recursive: true });
			await fs.writeFile(
				manifest,
				JSON.stringify({ id, baseline, status: 'planned', version, evidence, changedSources }),
				{ flag: 'wx' },
			);
			return { status: 'planned', draftId: id, blockers: [], evidence };
		}
		phase = 'reopen';
		if (!prepared.expected || !prepared.edited || !isDeepStrictEqual(await inventory(candidate), prepared.expected))
			mismatch();
		const reopened = await withSession(runtime, copy, async (sessionId, revision) =>
			validatedProject(runtime, sessionId, revision),
		);
		if (!isDeepStrictEqual(reopenSnapshot(reopened), reopenSnapshot(prepared.edited))) mismatch();
		await current();
		const files = await inventory(candidate);
		if (!isDeepStrictEqual(files, prepared.expected)) mismatch();
		const digest = hash(JSON.stringify({ baseline, files: [...files] }));
		await fs.writeFile(
			manifest,
			JSON.stringify({
				id,
				status: 'staged',
				baseline,
				digest,
				version,
				evidence,
				changedSources,
				files: [...files],
			}),
			{ flag: 'wx' },
		);
		const draft = { id, baseline, digest, projectPath: copy, plan };
		origins.set(draft, {
			authorized: () =>
				host.planId === planId &&
				host.permissionId === permissionId &&
				host.privateRoot === store &&
				isDeepStrictEqual(host.allowedProjectRoots, roots),
			current,
			component: intent?.component,
			project: prepared.edited,
			draft: structuredClone(draft),
			scope,
			source,
			files,
		});
		return draft;
	} catch (error) {
		const { code, next } =
			error instanceof DraftFailure
				? error
				: new DraftFailure('authoring_failed', 'Check the project and host storage before retrying.');
		const result: AuthorResult = {
			status: 'blocked',
			blockers: [{ code, target: phase, candidates: [], next }],
			evidence: [],
		};
		if (!scratch || !recovery) return dispose(result);
		result.draftId = recovery.id;
		try {
			await fs.writeFile(
				path.join(scratch.directory, 'manifest.json'),
				JSON.stringify({ ...recovery, status: 'blocked', phase, code }),
				{ flag: 'wx' },
			);
		} catch {
			result.evidence.push('recovery_manifest_unavailable');
		}
		return result;
	}
}
