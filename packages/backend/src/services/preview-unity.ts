import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { EaseType, OverflowType, TransitionActionType } from '@openfairygui/core';
import type { UamComponentModel, UamProject } from '@openfairygui/core/uam';
import type { PublishPlan, PublishProfile } from '@openfairygui/functions';
import { recheckVerifiedOutput } from '@openfairygui/functions/node';
import type { Draft } from '../runtime/authoring.js';
import { draftOrigin } from './authoring-draft.js';
import { hash } from './authoring-storage.js';
import { directory, disjoint, ensure, digest, readEntry, type CommitHost } from './commit-storage.js';
import type { VerifiedPublication } from './output-ownership.js';
import type { PreviewHost } from './preview-service.js';

/** Controller actions and configured Gear tweens are not publicly inspectable without mutating the Unity objects. */
export function deterministicUnity(
	project: UamProject,
	packageId: string,
	panel: UamComponentModel,
	transition?: string,
) {
	const visiting = new Set<UamComponentModel>();
	const checked = new Set<UamComponentModel>();
	function visit(owner: string, model: UamComponentModel): boolean {
		if (checked.has(model)) return true;
		if (
			visiting.has(model) ||
			// Unity attaches scrollbar components to rootContainer, outside displayList.
			model.properties.overflow === OverflowType.Scroll ||
			model.controllers.some((c) => c.actions.length) ||
			model.transitions.length !== (model === panel && transition ? 1 : 0)
		)
			return false;
		visiting.add(model);
		for (const node of model.displayList) {
			if (node.gears.some((g) => 'tween' in g && g.tween)) return false;
			if (node.kind === 'text' || node.kind === 'graph' || node.kind === 'image') continue;
			if (node.kind !== 'component' && node.kind !== 'button') return false;
			const ref = node.kind === 'component' ? node.resource : { resourceId: node.src, packageId: node.packageId };
			const pkg = project.packages.find((p) => p.id === (ref.packageId || owner));
			const child = pkg?.resources.find((r) => r.id === ref.resourceId);
			if (!pkg || child?.kind !== 'component' || !visit(pkg.id, child.component)) return false;
		}
		visiting.delete(model);
		checked.add(model);
		return true;
	}
	if (!visit(packageId, panel)) return false;
	if (!transition) return true;
	const [intro] = panel.transitions;
	return (
		intro.name === 'intro' &&
		intro.fps === 30 &&
		intro.autoPlayTimes === 1 &&
		intro.autoPlayDelay === 0 &&
		intro.options === 0 &&
		intro.items.length === 2 &&
		new Set(intro.items.map((i) => i.actionType)).size === 2 &&
		intro.items.every((item) => {
			if (
				item.time !== 0 ||
				item.targetNodeId ||
				!item.tween ||
				item.duration !== 12 ||
				item.easeType !== EaseType.QuadOut ||
				item.repeat !== 0 ||
				item.yoyo ||
				item.path ||
				item.customEasePath
			)
				return false;
			const start = item.startValue.map(String),
				end = item.endValue.map(String);
			if (item.actionType === TransitionActionType.Alpha) return equal(start, ['0']) && equal(end, ['1']);
			return (
				item.actionType === TransitionActionType.XY &&
				['-', '0'].some((x) => equal(start, [x, '24']) && equal(end, [x, '0']))
			);
		})
	);
}

export interface UnitySelection {
	scope: Pick<ReturnType<typeof draftOrigin>['scope'], 'root' | 'privateRoot'>;
	plan: PublishPlan;
	target?: VerifiedPublication;
	commit?: CommitHost;
}

/** P3 inspects every selected source→destination mapping against decoded bytes. A load-only mapping in the
 * main plan alone is not proof: it must also occur in a verified job selecting that package. */
export async function checkUnity(
	host: PreviewHost,
	project: UamProject,
	component: string,
	profile: PublishProfile | undefined,
	{ scope, plan, target, commit }: UnitySelection,
	candidate: () => Promise<string>,
	current: () => boolean,
) {
	const loadOnly = plan.loadPackages.filter((name) => !plan.publishPackages.includes(name));
	const dependency = host.dependencies;
	ensure(
		current() &&
			plan.profile.target === 'Unity' &&
			plan.profile.branch === host.branch &&
			(!profile || equal(plan.profile, profile)) &&
			equal([...host.packages].sort(), plan.loadPackages),
	);
	const [owner, name] = component.split('/');
	const pkg = project.packages.find((p) => p.name === owner);
	const panel = pkg?.resources.find((r) => r.kind === 'component' && r.name === name);
	ensure(
		plan.publishPackages.includes(owner) &&
			pkg &&
			panel &&
			plan.resources.some((r) => r.packageId === pkg.id && r.sourceId === panel.id),
	);
	ensure(loadOnly.length ? dependency && equal(dependency.plan.publishPackages, loadOnly) : !dependency);
	if (dependency) {
		ensure(
			equal(plan.profile, dependency.plan.profile) &&
				dependency.plan.loadPackages.every((name) => plan.loadPackages.includes(name)),
		);
		for (const name of loadOnly) {
			const id = project.packages.find((p) => p.name === name)?.id;
			const required = plan.resources.filter((r) => r.packageId === id);
			ensure(
				required.length && required.every((r) => dependency.plan.resources.some((other) => equal(r, other))),
			);
		}
	}
	if (!target && !dependency) return [];
	const sum = await candidate();
	const jobs = [];
	let toolchain = commit?.toolchainId,
		plugins = commit?.publish.plugins,
		official = commit?.publish.official;
	for (const job of [dependency, target]) {
		if (!job) continue;
		ensure(current());
		const snapshot = await recheckVerifiedOutput(job.verified, job.plan, sum);
		disjoint(scope.root, scope.privateRoot, path.dirname(snapshot.sandbox.projectPath));
		if (toolchain === undefined) {
			toolchain = snapshot.toolchainId;
			plugins = snapshot.plugins;
			official = snapshot.official;
		}
		ensure(
			current() &&
				toolchain === snapshot.toolchainId &&
				equal(plugins, snapshot.plugins) &&
				equal(official, snapshot.official),
		);
		jobs.push({ job, snapshot });
	}
	return jobs;
}

export async function unityAssets(
	draft: Draft,
	host: PreviewHost,
	component: string,
	target: VerifiedPublication,
	profile: PublishProfile | undefined,
	current: () => boolean,
) {
	const origin = draftOrigin(draft);
	const renew = () =>
		checkUnity(
			host,
			origin.project,
			component,
			profile,
			{ scope: origin.scope, plan: target.plan, target },
			async () => draft.digest,
			current,
		);
	const jobs = await renew();
	const assets = [];
	const names = new Set<string>();
	for (const {
		job: { plan, verified },
		snapshot: { baseline, sandbox },
	} of jobs) {
		ensure(baseline === draft.baseline && current());
		const { dev } = await directory(sandbox.resourceRoot);
		const missing = new Set(plan.publishPackages);
		for (const file of verified.files) {
			if (file.root !== 'resource') continue;
			const output = plan.outputs.find((o) => o.root === file.root && o.path === file.path);
			ensure(
				current() &&
					output?.package &&
					plan.publishPackages.includes(output.package) &&
					!names.has(file.path.toLowerCase()),
			);
			names.add(file.path.toLowerCase());
			if (output.role === 'resource') missing.delete(output.package);
			const bytes = await readEntry(sandbox.resourceRoot, file.path, dev);
			ensure(Buffer.isBuffer(bytes) && hash(bytes) === file.digest);
			assets.push({ name: file.path, bytes });
		}
		ensure(!missing.size);
	}
	ensure(assets.length && current());
	return { assets, manifestDigest: digest(assets.map(({ name, bytes }) => [name, hash(bytes)])), renew };
}
