import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { UamComponentResource, UamProject } from '@openfairygui/core/uam';
import { designId, isPublishPath, type Blocker, type PublishPlan } from '@openfairygui/functions';
import {
	inspectOutput,
	runPublisher,
	verifyOutput,
	recheckVerifiedOutput,
	isVerifiedOutput,
} from '@openfairygui/functions/node';
import type { BackendFileSystem } from '../runtime.js';
import type { AuthorHost, AuthorRequest, AuthorResult, AuthorWorkflow, Draft } from '../runtime/authoring.js';
import type { DesignInput, DesignHost, DesignResult } from '../runtime/design.js';
import { designBlocked } from './design-intake.js';
import { authorEvidence, draftOrigin, requestData, stageNodeDraft } from './authoring-draft.js';
import { authorize, inventory } from './authoring-storage.js';
import { commitChanges, CommitOutcomeError } from './commit-journal.js';
import {
	context,
	digest,
	disjoint,
	ensure,
	fingerprint,
	grants,
	readEntry,
	readJournal,
	relative,
	uuid,
	type Context,
	type CommitHost,
} from './commit-storage.js';
import {
	needsUneditedPublication,
	ownedOutputConflicts,
	planCommit,
	planSourceCommit,
	prepareNodeOwnership,
	type VerifiedPublication,
} from './output-ownership.js';
import { checkPreview, correctGeometry, previewBinding, previewPolicy, verifyDraft } from './preview-service.js';
import { preflightNodePublish, type PublishPreflight } from './publish-preflight.js';

function issue(code: string, target: string, next: string): Blocker {
	return { code, target, next, candidates: [] };
}

/** Registered intake is preparation only. Never pass a design ID to the editing or publishing paths. */
export async function runRegisteredDesign(
	sourceId: string,
	host: DesignHost | undefined,
	prepare: (input: DesignInput, host: DesignHost) => Promise<DesignResult>,
): Promise<DesignResult> {
	try {
		const source = designId(sourceId) && host?.sources.get(sourceId);
		if (host && source && source.input.sourceId === sourceId) return await prepare(source.input, host);
	} catch {
		/* Registration failures are private. */
	}
	return designBlocked(issue('source_unavailable', 'design', 'Choose a registered design source ID.'));
}

function blocked(...blockers: Blocker[]): AuthorResult {
	return { status: 'blocked', blockers, evidence: [] };
}
function decisions(blockers: Blocker[]) {
	const seen = new Set<string>();
	return blockers.filter(({ code, target, next, candidates }) => {
		const key = JSON.stringify(code === 'scope_unknown' ? [code, target, next, candidates] : [code, target]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

// Never present a partial list or a path-like name as a full-scope alternative.
function publishDecisions({ blockers, fullProposal }: PublishPreflight, project: UamProject) {
	if (
		!fullProposal.length ||
		!equal(fullProposal, project.packages.map((pkg) => pkg.name).sort()) ||
		!fullProposal.every((name) => isPublishPath(name) && !name.includes('/') && !name.startsWith('-'))
	)
		return blockers;
	return blockers.map((blocker) =>
		blocker.code === 'scope_unknown' ? { ...blocker, candidates: [...fullProposal] } : blocker,
	);
}

// Only proven presentation edits can skip reverse API consumers. A new ID has no baseline identity.
function api(resource: UamComponentResource) {
	const { component, ...metadata } = resource;
	const displayList = component.displayList.map((node) =>
		Object.fromEntries(
			Object.entries(node).filter(
				([field]) =>
					![
						'position',
						'size',
						'visible',
						'touchable',
						'grayed',
						'alpha',
						'rotation',
						'text',
						'color',
						'gears',
					].includes(field),
			),
		),
	);
	// Bindings expose transition names and indices, not tween timing, paths or endpoints.
	const transitions = component.transitions.map((transition) => transition.name);
	return { ...metadata, component: { ...component, displayList, transitions } };
}
// Core normalization spells the empty local package ID as undefined. Compare only
// that spelling here; do not normalize the saved snapshot or the candidate itself.
function localReferences(item: UamComponentResource) {
	const displayList = item.component.displayList.map((node) =>
		'resource' in node && (node.resource.packageId === '' || node.resource.packageId === undefined)
			? { ...node, resource: { ...node.resource, packageId: undefined } }
			: node,
	);
	return { ...item, component: { ...item.component, displayList } };
}
function classify(before: UamProject, after: UamProject) {
	const changed = new Set<string>();
	const targets: Array<{ packageId: string; sourceId: string; packageName: string }> = [];
	ensure(
		equal({ ...before, packages: [] }, { ...after, packages: [] }) &&
			before.packages.length === after.packages.length,
	);
	for (const [index, pkg] of after.packages.entries()) {
		const old = before.packages[index];
		ensure(pkg.id === old.id && pkg.name === old.name && pkg.name !== '*');
		const resources = new Map(old.resources.map((resource) => [resource.id, resource]));
		for (const item of pkg.resources) {
			const previous = resources.get(item.id);
			resources.delete(item.id);
			if (equal(previous, item)) continue;
			if (previous) ensure(item.kind === previous.kind);
			let type = false;
			if (item.kind === 'component' && previous?.kind === 'component') {
				const current = localReferences(item);
				const original = localReferences(previous);
				if (equal(current, original)) continue;
				type = item.exported && !equal(api(current), api(original));
			}
			targets.push({ packageId: pkg.id, sourceId: item.id, packageName: pkg.name });
			changed.add(!previous ? pkg.name : `${type ? 'type:' : ''}${pkg.id}/${item.id}`);
		}
		ensure(!resources.size);
	}
	ensure(changed.size);
	return { changed: [...changed].sort(), targets };
}

interface Preparation {
	targets: PublishPlan['resources'];
	ctx: Context;
	changed: string[];
	original?: PublishPlan;
	projected?: PublishPlan;
}

/** Pin even absent destinations. The exclusive T4 recheck protects the interval after planning. */
async function destinationBaseline(
	{ ctx, original, projected }: Preparation,
	workflow: AuthorWorkflow,
	blockers?: Blocker[],
) {
	const names = new Set<string>();
	if (projected)
		for (const entry of [...projected.outputs, ...(original?.outputs ?? []), ...(workflow.commit.obsolete ?? [])]) {
			const root =
				entry.root === 'resource' ? ctx.roots.resource : entry.root === 'code' ? ctx.roots.code : undefined;
			ensure(root);
			names.add(`${root}/${entry.path}`);
		}
	const files = new Map<string, string | null>();
	for (const name of names) files.set(name, fingerprint(await readEntry(ctx.root, name, ctx.dev)));
	const state = await readJournal(ctx);
	if (blockers && projected) blockers.push(...(await ownedOutputConflicts(ctx, state, projected, files)));
	return digest({ state, files: [...files] });
}

function diagnose(workflow: AuthorWorkflow | undefined, error: unknown) {
	try {
		workflow?.diagnose?.(error);
	} catch {
		/* Private observers must not change a blocker or an installed outcome. */
	}
}

async function publish(
	workflow: AuthorWorkflow,
	prepared: Preparation,
	draft: Draft,
	unedited: boolean,
	current: () => Promise<void>,
	authorized: () => boolean,
	result: AuthorResult,
): Promise<VerifiedPublication | undefined> {
	const { ctx, changed } = prepared;
	const plan = unedited ? prepared.original : prepared.projected;
	ensure(plan && workflow.job);
	const { baseline } = draft;
	const sum = unedited ? digest({ baseline, files: [...draftOrigin(draft).source] }) : draft.digest;
	await current();
	const job = await workflow.job({
		projectPath: unedited ? ctx.scope.fairyPath : draft.projectPath,
		baseline,
		digest: sum,
		changed: [...changed],
		plan: structuredClone(plan),
	});
	const { sandbox } = job;
	const project = path.dirname(sandbox.projectPath);
	disjoint(ctx.root, ctx.journalRoot, ctx.scope.privateRoot, path.dirname(project));
	ensure(
		sandbox.digest === sum &&
			path.basename(sandbox.projectPath) === path.basename(ctx.scope.fairyPath) &&
			relative(project, sandbox.resourceRoot) === ctx.roots.resource &&
			(!ctx.roots.code || relative(project, sandbox.codeRoot) === ctx.roots.code),
	);
	await current();
	const jobGuard = job.host.authorized;
	const run = await runPublisher(plan, sandbox, {
		authorized: () =>
			job.host.authorized === jobGuard &&
			(jobGuard === undefined || jobGuard.call(job.host) === true) &&
			authorized(),
		async acquire() {
			const lease = await job.host.acquire();
			try {
				await current();
				const { publish, toolchainId } = workflow.commit;
				const official = lease.official && {
					executable: lease.official.executable,
					version: lease.official.version,
					licensed: lease.official.licensed,
				};
				const plugins = lease.plugins.map(({ name, publisher, allowed, dependencies }) => ({
					name,
					publisher,
					allowed,
					dependencies,
				}));
				ensure(
					lease.inspection &&
						equal(lease.changed, changed) &&
						lease.baseline === baseline &&
						lease.toolchainId === toolchainId &&
						equal(lease.profile, plan.profile) &&
						equal(official, publish.official) &&
						equal(plugins, publish.plugins) &&
						grants(workflow.commit) === ctx.grant,
				);
				return lease;
			} catch (error) {
				await lease.release();
				throw error;
			}
		},
	});
	const observed = await inspectOutput(plan, run);
	const verified = verifyOutput(plan, run, observed);
	const delivered =
		unedited ||
		prepared.targets.every(({ packageId, id }) =>
			observed.packages.some((pkg) => pkg.id === packageId && pkg.resources.some((item) => item.id === id)),
		);
	if (!verified.ok || verified.digest !== sum || !delivered) {
		diagnose(workflow, verified);
		result.blockers.push(
			issue(
				verified.failures.includes('publisher_events') ? 'publisher_events' : 'verification_failed',
				plan.profile.publisher,
				'Inspect the private job, plugin events and verified output requirements.',
			),
		);
		return;
	}
	return { plan, verified };
}

// The low-level commit grant and the high-level permission must both remain live, including after queueing.
function guardedCommit(host: CommitHost, authorized: () => boolean, renew?: () => Promise<void>): CommitHost {
	const acquireExclusive: CommitHost['acquireExclusive'] = async (id, action) => {
		ensure(authorized());
		const lease = await host.acquireExclusive(id, action);
		ensure(typeof lease?.release === 'function');
		if (renew) {
			try {
				ensure(authorized() && lease.current() === true);
				await renew();
			} catch (error) {
				await lease.release();
				throw error;
			}
		}
		let lost = false;
		return {
			current() {
				lost = lease.current() !== true || !authorized();
				return !lost;
			},
			async release() {
				await lease.release();
				// A late revocation must preserve T4's installed outcome, never mask a prior guard failure.
				if (!lost) ensure(authorized());
			},
		};
	};
	return Object.create(host, { acquireExclusive: { value: acquireExclusive } });
}

export async function runNodeAuthoring(
	projectPath: string,
	request: AuthorRequest | undefined,
	host: AuthorHost,
	system: BackendFileSystem,
	createRuntime: NonNullable<AuthorHost['createRuntime']>,
	saved = false,
	retry?: { current: () => Promise<void>; authorized: () => boolean; files: Map<string, string>; changed?: string[] },
): Promise<AuthorResult> {
	const result = blocked();
	let phase = 'authorization';
	const destinationsByFile = new Map<string, { root: string; path: string; role: string }>();
	let workflow: AuthorWorkflow | undefined;
	try {
		let intent: AuthorRequest | undefined;
		try {
			if (!saved) intent = requestData(request) as AuthorRequest;
		} catch {
			return blocked(issue('invalid_request', 'request', 'Use a bounded data-only request.'));
		}
		if (intent?.mode === 'plan' || intent?.mode === 'draft') {
			const staged = await stageNodeDraft(projectPath, intent, host, system, createRuntime);
			return 'status' in staged
				? staged
				: { status: 'staged', draftId: staged.id, blockers: [], evidence: authorEvidence(staged.plan) };
		}
		if (
			!saved &&
			(!intent ||
				typeof intent !== 'object' ||
				Array.isArray(intent) ||
				(intent.mode !== undefined && !['save', 'publish', 'preview'].includes(intent.mode)))
		)
			return blocked(issue('invalid_request', 'mode', 'Use a supported intent and mode.'));
		const mode = saved ? 'saved' : (intent?.mode ?? 'publish');
		const previewOnly = mode === 'preview';
		const publishing = mode === 'publish' || saved;
		workflow = previewOnly ? undefined : host.workflow;
		if (previewOnly && typeof host.preview !== 'function')
			return blocked(issue('preview_required', 'preview', 'Provide an authorized preview adapter.'));
		if (!previewOnly && !workflow)
			return blocked(
				issue(
					'authorization_required',
					'authorization',
					'Provide a trusted workflow host, or explicitly request plan or draft.',
				),
			);
		let prepared: Preparation | undefined;
		let destinations: string | undefined;
		const preview = host.preview;
		const gate = previewBinding(preview);
		let required = previewOnly;
		let checked = false;
		const dependency = gate?.host.mode === 'unity' ? gate.host.dependencies : undefined;
		const commit = workflow?.commit;
		const selection = saved ? structuredClone(workflow?.selection) : undefined;
		const grant = commit && grants(commit);
		const job = publishing ? workflow?.job : undefined;
		// The outer grant may be a separate live object from commit.author, including on MCP calls.
		const { permissionId, privateRoot, planId } = host;
		const roots = [...host.allowedProjectRoots];
		const authorized = () =>
			host.permissionId === permissionId &&
			host.planId === planId &&
			host.privateRoot === privateRoot &&
			equal(host.allowedProjectRoots, roots) &&
			host.preview === preview &&
			(!retry || retry.authorized()) &&
			(!checked ||
				!required ||
				(gate?.current() === true &&
					(!dependency ||
						isVerifiedOutput(dependency.verified, dependency.plan, dependency.verified.digest)))) &&
			(previewOnly ||
				(workflow !== undefined &&
					workflow === host.workflow &&
					workflow.commit === commit &&
					commit !== undefined &&
					grant === grants(commit) &&
					(!publishing || job === workflow.job) &&
					(!saved || equal(selection, workflow.selection))));
		async function recoveryBlocker(ctx: Context) {
			const { pending } = await readJournal(ctx);
			ensure(authorized());
			if (!pending) return;
			ensure(uuid(pending.ref.id));
			result.commitId = pending.ref.id;
			return issue('recovery_required', 'authorization', 'Recover the pending transaction first.');
		}
		async function beforeEdit(
			scope: Context['scope'],
			before: UamProject,
			after: UamProject,
			candidateDigest: () => Promise<string>,
		) {
			const { fairyPath } = scope;
			await retry?.current();
			ensure(authorized());
			if (previewOnly) {
				const policy = await previewPolicy(path.dirname(fairyPath));
				const blockers = await checkPreview(gate, policy, intent?.component, after, candidateDigest, {
					scope,
					authorized,
				});
				checked = true;
				if (!blockers.length) ensure(authorized());
				return blockers;
			}
			ensure(workflow && commit);
			const blockers: Blocker[] = [];
			let ctx: Context | undefined;
			let original: PublishPlan | undefined, projected: PublishPlan | undefined;
			let changed: string[] = [];
			let edits: ReturnType<typeof classify>['targets'] = [];
			const targets: PublishPlan['resources'] = [];
			if (typeof commit.acquireExclusive !== 'function')
				blockers.push(issue('exclusive_required', 'authorization', 'Arrange exclusive access before editing.'));
			if (publishing) {
				if (typeof workflow.job !== 'function')
					blockers.push(
						issue('publisher_required', 'publisher', 'Provide a confined job and independent inspection.'),
					);
				if (saved) {
					if (
						!Array.isArray(selection) ||
						!selection.length ||
						new Set(selection).size !== selection.length ||
						(!(selection.length === 1 && selection[0] === '*') &&
							selection.some((name) => !before.packages.some((pkg) => pkg.name === name)))
					)
						blockers.push(issue('scope_unknown', 'packages', 'Authorize an exact package selection.'));
					else changed = selection;
				} else ({ changed, targets: edits } = classify(before, after));
				const baseline = await preflightNodePublish(fairyPath, changed, commit.publish, system, {
					exactSelection: saved,
				});
				const candidate = saved
					? baseline
					: await preflightNodePublish(fairyPath, changed, commit.publish, system, { projected: after });
				blockers.push(...publishDecisions(baseline, before));
				if (!saved) blockers.push(...publishDecisions(candidate, after));
				original = baseline.plan;
				projected = candidate.plan;
				if (projected)
					for (const { packageId, sourceId, packageName } of edits) {
						const target = projected.resources.find(
							(r) => r.packageId === packageId && r.sourceId === sourceId,
						);
						if (target && projected.publishPackages.includes(packageName)) targets.push(target);
						else
							blockers.push(
								issue(
									'target_unpublished',
									`${packageId}/${sourceId}`,
									'Save only, or explicitly export or reference this resource on the selected branch.',
								),
							);
					}
				if (
					original &&
					projected &&
					changed.length &&
					(original.scope === 'none' ||
						!equal(original.publishPackages, projected.publishPackages) ||
						original.scope !== projected.scope)
				)
					blockers.push(
						issue('scope_unknown', 'packages', 'Resolve the saved and projected publication scope.'),
					);
				ensure(blockers.length || (original && projected && changed.length));
			}
			try {
				ensure(fairyPath === commit.publish.projectPath && grant === grants(commit));
				ctx = await context(commit, system, false);
				ensure(
					equal(ctx.scope, await authorize(system, projectPath, host)) &&
						(!original || equal(original.profile, ctx.profile)) &&
						(!projected || equal(projected.profile, ctx.profile)),
				);
				const recovery = await recoveryBlocker(ctx);
				if (recovery) blockers.push(recovery);
				required = ctx.profile.preview !== 'none';
				if (required)
					blockers.push(
						...(await checkPreview(gate, ctx.profile, intent?.component, after, candidateDigest, {
							scope,
							publishing,
							plan: projected,
							commit,
							authorized,
						})),
					);
				checked = true;
				if (retry) ensure(equal(retry.changed, changed));
				prepared = { ctx, changed, original, projected, targets };
				destinations = await destinationBaseline(prepared, workflow, blockers);
			} catch {
				blockers.push(
					issue(
						'commit_unavailable',
						'authorization',
						'Check the exact profile, grants, private journal and destinations.',
					),
				);
			}
			try {
				blockers.push(...(await workflow.check(mode, structuredClone(projected), structuredClone(intent))));
			} catch {
				blockers.push(
					issue('preparation_failed', 'authorization', 'Confirm host readiness and exclusive access.'),
				);
			}
			if (!blockers.length) {
				ensure(
					ctx &&
						prepared &&
						(await destinationBaseline(prepared, workflow)) === destinations &&
						equal(ctx, await context(commit, system, publishing)) &&
						authorized(),
				);
			}
			return decisions(blockers);
		}
		const staged = await stageNodeDraft(
			projectPath,
			intent && { ...intent, mode: 'draft' },
			host,
			system,
			createRuntime,
			{ saved, previewOnly, beforeEdit },
		);
		if ('status' in staged) {
			// Zero operations bypass beforeEdit. A source rename may already have landed
			// while its outputs or terminal journal head are still pending.
			if (staged.status === 'unchanged' && !previewOnly) {
				ensure(commit && authorized());
				const ctx = await context(commit, system, false);
				ensure(equal(ctx.scope, await authorize(system, projectPath, host)) && authorized());
				const recovery = await recoveryBlocker(ctx);
				if (recovery) return { ...blocked(recovery), commitId: result.commitId };
			}
			return result.commitId ? { ...staged, commitId: result.commitId } : staged;
		}
		const draft = staged;
		if (retry) ensure(!equal(draftOrigin(draft).files, retry.files));
		result.draftId = draft.id;
		result.evidence = authorEvidence(draft.plan);
		const current = async () => {
			await retry?.current();
			const origin = draftOrigin(draft);
			ensure(
				equal(origin.scope, await authorize(system, projectPath, host)) &&
					equal(origin.source, await inventory(origin.scope.root, path.basename(origin.scope.fairyPath))) &&
					equal(origin.files, await inventory(path.dirname(draft.projectPath))),
			);
			ensure(authorized());
			if (!previewOnly) {
				ensure(
					workflow &&
						prepared &&
						commit &&
						equal(prepared.ctx, await context(commit, system, publishing)) &&
						destinations === (await destinationBaseline(prepared, workflow)) &&
						authorized(),
				);
			}
		};
		await current();
		let candidate: VerifiedPublication | undefined;
		let renew: (() => Promise<void>) | undefined;
		if (required) {
			phase = 'preview';
			ensure(gate && authorized());
			if (publishing && gate.host.mode === 'unity') {
				phase = 'publisher';
				ensure(workflow && prepared);
				if (dependency) await recheckVerifiedOutput(dependency.verified, dependency.plan, draft.digest);
				candidate = await publish(workflow, prepared, draft, false, current, authorized, result);
				if (!candidate) return result;
				await current();
				phase = 'preview';
			}
			const report = await verifyDraft(
				draft,
				gate,
				candidate,
				(recheck) => {
					renew = recheck;
				},
				authorized,
			);
			await current();
			result.preview = report.preview;
			result.evidence.push(...report.evidence);
			if (!report.ok) {
				result.blockers.push(...report.blockers);
				if (!retry && intent && planId === undefined && report.preview) {
					const correction = correctGeometry(gate, intent, report.preview);
					if (correction) {
						await current();
						const revised = await runNodeAuthoring(
							projectPath,
							correction,
							host,
							system,
							createRuntime,
							false,
							{ current, authorized, files: draftOrigin(draft).files, changed: prepared?.changed },
						);
						if (revised.status === 'unchanged') return result;
						return { ...revised, draftId: revised.draftId ?? draft.id };
					}
				}
				return result;
			}
			if (previewOnly) return { ...result, status: 'previewed' };
		}
		ensure(workflow && commit && prepared);
		// A source-only plan has no publication in its ownership guard. Keep the inspected target live too.
		const target = required && !publishing && gate?.host.mode === 'unity' ? gate.host.target : undefined;
		const writer = guardedCommit(
			commit,
			() => authorized() && (!target || isVerifiedOutput(target.verified, target.plan, draft.digest)),
			renew,
		);
		let changes;
		if (publishing) {
			phase = 'publisher';
			candidate ??= await publish(workflow, prepared, draft, false, current, authorized, result);
			if (!candidate) return result;
			let unedited: VerifiedPublication | undefined;
			await current();
			if (await needsUneditedPublication(prepared.ctx, candidate)) {
				if (saved) {
					const origin = draftOrigin(draft);
					ensure(
						equal(origin.files, origin.source) &&
							draft.digest === digest({ baseline: draft.baseline, files: [...origin.source] }) &&
							equal(prepared.original, candidate.plan),
					);
					unedited = candidate;
				} else {
					unedited = await publish(workflow, prepared, draft, true, current, authorized, result);
					if (!unedited) return result;
				}
			}
			await current();
			phase = 'ownership';
			const ownership = await prepareNodeOwnership(draft, candidate, writer, unedited, system);
			changes = planCommit(draft, candidate.verified, ownership);
			result.evidence.push(`verified:${candidate.plan.profile.publisher}:${draft.digest}`);
		} else {
			phase = 'source_planning';
			changes = await planSourceCommit(draft, writer, system);
		}
		if (changes.blockers.length) return { ...result, blockers: changes.blockers };
		// Only names in the authorized change set may cross the wire, never raw conflict or backup paths.
		for (const { root, role, path } of changes.changes) {
			const dir =
				root === 'source'
					? ''
					: root === 'resource'
						? prepared.ctx.roots.resource
						: root === 'code'
							? prepared.ctx.roots.code
							: undefined;
			ensure(dir !== undefined && isPublishPath(path));
			destinationsByFile.set(dir ? `${dir}/${path}` : path, { root, path, role });
		}
		await current();
		phase = 'commit';
		const commitId = await commitChanges(changes, writer);
		return {
			...result,
			status: 'committed',
			commitId,
			outcome: 'committed',
			changes: changes.changes.map(({ root, path, kind }) => ({ root, path, kind })),
		};
	} catch (error) {
		diagnose(workflow, error);
		if (phase === 'commit' && error instanceof CommitOutcomeError && uuid(error.id)) {
			result.commitId = error.id;
			result.outcome = error.outcome;
			result.unrecovered = error.unrecovered.flatMap((name) => destinationsByFile.get(name) ?? []);
			if (result.unrecovered.length !== error.unrecovered.length)
				result.evidence.push('additional_private_conflicts');
		}
		result.blockers.push(
			issue(`${phase}_failed`, phase, 'Review host diagnostics and retained evidence before retrying.'),
		);
		return result;
	}
}
