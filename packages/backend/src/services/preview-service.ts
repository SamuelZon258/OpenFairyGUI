import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { UamProject } from '@openfairygui/core/uam';
import {
	isPublishPath,
	parsePublishProfile,
	type Blocker,
	type PublishProfile,
	type PublishPlan,
} from '@openfairygui/functions';
import {
	convertWebPreview,
	hasMeasuredLabel,
	isVerifiedOutput,
	visiblePixels,
	type FrameEvidence,
	type PreviewNode,
	type PreviewSpec,
	type WebPreviewHost,
} from '@openfairygui/functions/node';
import type { AuthorHost, AuthorRequest, Draft, PreviewIndex } from '../runtime/authoring.js';
import { draftOrigin, requestData } from './authoring-draft.js';
import { hash, inventory } from './authoring-storage.js';
import { digest, directory, ensure, readEntry, type CommitHost } from './commit-storage.js';
import type { VerifiedPublication } from './output-ownership.js';
import { indexFrame, PreviewLimit } from './preview-diagnostics.js';
import { checkUnity, deterministicUnity, unityAssets, type UnitySelection } from './preview-unity.js';
import { readPolicyData } from './publish-preflight.js';

interface ExpectedFrame {
	features: ReturnType<WebPreviewHost['features']>;
	nodes: Array<
		Pick<PreviewNode, 'name'> & Partial<Pick<PreviewNode, 'visible' | 'grayed' | 'touchable' | 'title' | 'text'>>
	>;
	click: { target: string; count: 0 | 1 };
}

/** Independently read the fresh probe log and both original images, never a caller-selected file. */
export interface PreviewRecord {
	captureId: string;
	frame: FrameEvidence;
	png: Uint8Array;
	background: Uint8Array;
	glyphs: boolean;
	materials: boolean;
}

/** Trusted Node capabilities, including isolation, session provenance and continuous revocation. */
export interface PreviewHost {
	mode: 'web' | 'unity';
	runtime: FrameEvidence['runtime'];
	packages: string[];
	branch: string;
	allowedClips?: string[];
	/** Already verified, separately authorized, read-only job for Unity outside publish mode. */
	target?: VerifiedPublication;
	/** Separately authorized read-only publication of exactly the load-only Unity packages. */
	dependencies?: VerifiedPublication;
	/** Independent readiness only. Never receives candidate data. */
	readiness?(): ReturnType<PreviewHost['check']>;
	authorized(): boolean;
	check(
		project: UamProject,
		spec: PreviewSpec,
	): Promise<{ runtime: boolean; fonts: boolean; glyphs: boolean; materials: boolean }>;
	expect(page: Record<string, string>, frame: number): ExpectedFrame;
	capture(input: {
		captureId: string;
		spec: PreviewSpec;
		digest: string;
		manifestDigest: string;
		assets: { name: string; bytes: Uint8Array }[];
	}): Promise<FrameEvidence[]>;
	read(captureId: string, index: number): Promise<PreviewRecord>;
	/** One deterministic correction of an existing explicit #id geometry patch, never an extra edit. */
	correct?(request: AuthorRequest, diagnostics: PreviewIndex): AuthorRequest;
}
export interface PreviewReport {
	ok: boolean;
	digest: string;
	evidence: string[];
	blockers: Blocker[];
	preview?: PreviewIndex;
}

function blocker(code: string, next: string): Blocker {
	return { code: `preview_${code}`, target: 'preview', candidates: [], next };
}
const unavailable = () =>
	blocker('required', 'Bind an authorized adapter for the required runtime and exact component.');
const sha = (value: string) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Read-only preview does not need publishing authority, but cannot silently downgrade project policy. */
export async function previewPolicy(root: string) {
	const raw = await readEntry(root, 'openfairygui.json', (await directory(root)).dev);
	if (raw === null) return;
	ensure(Buffer.isBuffer(raw));
	const { profile } = parsePublishProfile(readPolicyData(raw.toString('utf8')));
	ensure(profile);
	return profile;
}

function dense(values: unknown) {
	if (!Array.isArray(values) || Object.getPrototypeOf(values) !== Array.prototype) return false;
	const keys = Reflect.ownKeys(values);
	return (
		keys.length === values.length + 1 &&
		keys.every(
			(key, i) =>
				key === 'length' || (key === String(i) && 'value' in Object.getOwnPropertyDescriptor(values, key)!),
		)
	);
}
function tuple(values: number[], length: number) {
	return dense(values) && values.length === length && values.every(Number.isFinite);
}
function sampleCount({ pages, viewports, frames }: PreviewSpec) {
	return pages.length * viewports.length * frames.length;
}
class UnsupportedTimeline extends Error {}
function validSpec(spec: PreviewSpec, host: PreviewHost, project: UamProject) {
	const { component, pages, viewports, frames, transition } = spec;
	const { runtime, packages, mode } = host;
	if (![pages, viewports, frames, packages].every(dense) || !sampleCount(spec)) return false;
	const [packageName, name] = component.split('/');
	const matches = project.packages
		.filter((pkg) => pkg.name === packageName)
		.flatMap((pkg) => pkg.resources.filter((item) => item.name === name));
	if (matches.length !== 1 || matches[0].kind !== 'component') return false;
	const panel = matches[0].component;
	if (
		mode === 'unity' &&
		!deterministicUnity(project, project.packages.find((p) => p.name === packageName)!.id, panel, transition)
	)
		throw new UnsupportedTimeline();
	for (const page of pages)
		for (const [key, value] of Object.entries(page)) {
			const controllers = panel.controllers.filter((item) => item.name === key);
			if (controllers.length !== 1 || controllers[0].pages.filter((p) => p.name === value).length !== 1)
				return false;
		}
	if (transition !== undefined && panel.transitions.filter((t) => t.name === transition).length !== 1) return false;
	if (component === 'Main/RewardPanel' && panel.transitions.some((t) => t.name === 'intro') && !transition)
		return false;
	if (typeof host.capture !== 'function' || typeof host.read !== 'function' || typeof host.expect !== 'function')
		return false;
	return (
		isPublishPath(component) &&
		component.split('/').length === 2 &&
		packages.includes(component.split('/')[0]) &&
		new Set(packages).size === packages.length &&
		packages.every((name) => isPublishPath(name) && !name.includes('/')) &&
		runtime.pixelRatio === 1 &&
		sha(runtime.font) &&
		sha(runtime.fairyGUI) &&
		(mode === 'unity'
			? 'unity' in runtime && !!runtime.unity.trim() && sha(runtime.probe) && !('laya' in runtime)
			: mode === 'web' &&
				'laya' in runtime &&
				runtime.laya === '3.3.10' &&
				!!runtime.chromium.trim() &&
				dense(runtime.scripts) &&
				runtime.scripts.length > 0 &&
				runtime.scripts.every(sha) &&
				!('unity' in runtime)) &&
		pages.length > 0 &&
		pages.every(
			(page) =>
				Object.getPrototypeOf(page) === Object.prototype &&
				Object.entries(page).every(([k, v]) => k.trim() && typeof v === 'string' && v.trim()),
		) &&
		viewports.length > 0 &&
		viewports.every((view) => tuple(view, 2) && view.every((n) => Number.isSafeInteger(n) && n > 0)) &&
		(transition === undefined
			? equal(frames, [0])
			: component === 'Main/RewardPanel' &&
				transition === 'intro' &&
				equal(frames, [0, 6, 12]) &&
				equal(
					pages,
					['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState })),
				))
	);
}

function settings(host: PreviewHost) {
	const { runtime, packages, branch, mode, allowedClips } = host;
	return { runtime, packages, branch, mode, allowedClips };
}
function createGate(spec: PreviewSpec, host: PreviewHost) {
	const pins = structuredClone(settings(host));
	const { authorized, readiness, check, expect, capture, read, correct, target, dependencies } = host;
	const pinnedDependency = dependencies && {
		plan: structuredClone(dependencies.plan),
		verified: dependencies.verified,
	};
	const pinnedTarget = target && { plan: structuredClone(target.plan), verified: target.verified };
	const pinned = () =>
		host.readiness === readiness &&
		host.dependencies === dependencies &&
		(!dependencies ||
			(dependencies.verified === pinnedDependency?.verified &&
				equal(dependencies.plan, pinnedDependency.plan))) &&
		host.authorized === authorized &&
		host.check === check &&
		host.expect === expect &&
		host.capture === capture &&
		host.read === read &&
		host.correct === correct &&
		host.target === target &&
		(!target || (target.verified === pinnedTarget?.verified && equal(target.plan, pinnedTarget.plan))) &&
		equal(pins, settings(host));
	const current = () => pinned() && authorized.call(host) === true && pinned();
	return { host, spec: structuredClone(spec), current, pinned, check, readiness, capture, read, expect, correct };
}
type Gate = ReturnType<typeof createGate>;
const bindings = new WeakMap<NonNullable<AuthorHost['preview']>, Gate>();
export function previewBinding(callback: AuthorHost['preview']) {
	return callback && bindings.get(callback);
}
export function bindPreview(spec: PreviewSpec, host: PreviewHost): NonNullable<AuthorHost['preview']> {
	const gate = createGate(spec, host);
	const callback = (draft: Draft) => verifyDraft(draft, gate);
	bindings.set(callback, gate);
	return callback;
}

const limit = () =>
	blocker('limit', 'Use at most 64 samples, 128 nodes and receivers per sample, and 256 issues per preview.');
export async function checkPreview(
	gate: Gate | undefined,
	profile: PublishProfile | undefined,
	component: string | undefined,
	project: UamProject,
	candidateDigest: () => Promise<string>,
	{
		scope,
		publishing = false,
		plan,
		commit,
		authorized = () => true,
		target,
	}: {
		scope: UnitySelection['scope'];
		publishing?: boolean;
		plan?: PublishPlan;
		commit?: CommitHost;
		authorized?: () => boolean;
		target?: VerifiedPublication;
	},
): Promise<Blocker[]> {
	if (!gate) return [unavailable()];
	const { host, spec } = gate;
	const current = () => authorized() && gate.current() && authorized();
	const blockers: Blocker[] = [];
	const denied = () => blocker('authorization', 'Renew the preview grant and pinned runtime.');
	try {
		if (!gate.pinned() || !authorized()) return [denied()];
		if (
			host.branch !== '' ||
			(profile && profile.branch !== '') ||
			![0, 1].includes(project.settings.publish?.branchProcessing ?? 0) ||
			new Set(project.branches).size !== project.branches.length
		)
			return [
				blocker('branch', 'Use the default branch, unique project branches and a supported processing mode.'),
			];
		if (sampleCount(spec) > 64) return [limit()];
		if (
			!validSpec(spec, host, project) ||
			(component !== undefined && spec.component !== component) ||
			(profile &&
				((profile.preview !== 'none' && profile.preview !== host.mode) ||
					(host.mode === 'unity' && profile.target !== 'Unity')))
		)
			return [unavailable()];
		if (!current()) blockers.push(denied());

		let renew: (() => Promise<void>) | undefined;
		if (host.mode === 'unity') {
			const job = publishing ? target : host.target;
			const selected = plan ?? job?.plan;
			if (!selected || (!publishing && !job))
				blockers.push(
					blocker(
						'target_required',
						'Supply a separately authorized verified Unity job for this exact candidate; save and preview never dispatch one.',
					),
				);
			else if (!blockers.length) {
				let sum: Promise<string> | undefined;
				renew = async () => {
					try {
						await checkUnity(
							host,
							project,
							spec.component,
							profile,
							{ scope, plan: selected, target: job, commit },
							() => (sum ??= candidateDigest()),
							current,
						);
					} catch {
						blockers.push(
							selected.loadPackages.some((n) => !selected.publishPackages.includes(n))
								? blocker(
										'dependencies_required',
										'Supply matching verified Unity artifacts for exactly the load-only packages.',
									)
								: blocker(
										'target_required',
										'Supply a current verified Unity job for the selected candidate and policy.',
									),
						);
					}
				};
				await renew();
			}
		}
		let ready: Awaited<ReturnType<PreviewHost['check']>> | undefined;
		if (!blockers.length) {
			if (!current()) return [denied()];
			ready = await gate.check.call(host, structuredClone(project), structuredClone(spec));
			if (current()) await renew?.();
			else blockers.push(denied());
		} else if (gate.pinned() && gate.readiness) ready = await gate.readiness.call(host);
		if (ready || !blockers.length)
			for (const key of ['runtime', 'fonts', 'glyphs', 'materials'] as const)
				if (ready?.[key] !== true)
					blockers.push(blocker(key, `Provide the approved preview ${key} for every requested state.`));
		if (!current() && !blockers.some((b) => b.code === 'preview_authorization')) blockers.push(denied());
	} catch (error) {
		blockers.push(
			error instanceof UnsupportedTimeline
				? blocker(
						'timeline',
						'Use only the paired intro tracks and static descendants without scroll panes, actions or Gear tweens.',
					)
				: unavailable(),
		);
	}
	return blockers;
}

function expectation(gate: Gate, page: Record<string, string>, frame: number, current: () => boolean) {
	ensure(current());
	const expected = structuredClone(gate.expect.call(gate.host, { ...page }, frame));
	ensure(
		current() &&
			dense(expected.nodes) &&
			expected.nodes.length &&
			dense(expected.features) &&
			expected.features.length &&
			expected.features.every(
				(f) =>
					(f.part === undefined || f.part === 'label') &&
					tuple(f.rgb, 3) &&
					f.rgb.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
					Number.isSafeInteger(f.minimum) &&
					f.minimum > 0 &&
					(!f.stageAnchor ||
						[f.stageAnchor.x, f.stageAnchor.y, f.stageAnchor.width, f.stageAnchor.height].every(
							Number.isFinite,
						)),
			),
	);
	return expected;
}
function validateRegion(region: Pick<PreviewNode, 'quad' | 'clips' | 'masked'>) {
	ensure(typeof region.masked === 'boolean' && dense(region.clips));
	for (const quad of [region.quad, ...region.clips])
		ensure(dense(quad) && quad.length === 4 && quad.every((point) => tuple(point, 2)));
}

function validateFrame(
	frame: FrameEvidence,
	expected: ExpectedFrame,
	{ lookup, mismatch }: ReturnType<typeof indexFrame>,
) {
	const { nodes, click, component, offsetX, offsetY } = frame;
	const panel = nodes[0];
	ensure(
		panel?.name === component &&
			new Set(nodes.map((n) => n.name)).size === nodes.length &&
			[offsetX, offsetY].every(Number.isFinite),
	);
	for (const node of nodes) {
		validateRegion(node);
		const xs = node.quad.map((p) => p[0]),
			ys = node.quad.map((p) => p[1]);
		ensure(
			Math.abs(node.x - Math.min(...xs)) <= 0.001 &&
				Math.abs(node.y - Math.min(...ys)) <= 0.001 &&
				Math.abs(node.x + node.width - Math.max(...xs)) <= 0.001 &&
				Math.abs(node.y + node.height - Math.max(...ys)) <= 0.001,
		);
		ensure(
			[node.x, node.y, node.width, node.height, node.alpha, node.order].every(Number.isFinite) &&
				node.alpha >= 0 &&
				node.alpha <= 1 &&
				node.width >= 0 &&
				node.height >= 0 &&
				[node.touchable, node.grayed, node.visible].every((v) => typeof v === 'boolean'),
		);
		if (node.visible && (node.title || node.text)) ensure(node.measurement);
		if (node.measurement) {
			if (node.measurement.label) validateRegion(node.measurement.label);
			const { width, height, textWidth, textHeight, overflow } = node.measurement;
			ensure(overflow && [width, height, textWidth, textHeight].every((n) => Number.isFinite(n) && n >= 0));
		}
	}

	mismatch(panel, 'visible', panel.visible, true);
	for (const feature of expected.features) {
		const node = lookup(feature.node);
		if (node) mismatch(node, 'feature_visible', node.visible && node.alpha > 0, true);
	}
	for (const state of expected.nodes) {
		const node = lookup(state.name);
		if (!node) continue;
		ensure(Object.keys(state).length > 1);
		for (const [key, value] of Object.entries(state)) {
			if (key === 'name') continue;
			ensure(
				['visible', 'grayed', 'touchable', 'text', 'title'].includes(key) &&
					typeof value === (key === 'text' || key === 'title' ? 'string' : 'boolean'),
			);
			mismatch(node, key, node[key as keyof PreviewNode], value);
		}
	}
	const target = lookup(expected.click.target);
	ensure(
		dense(click.receivers) &&
			click.receivers.every((r) => typeof r === 'string') &&
			typeof click.trusted === 'boolean' &&
			typeof click.target === 'string' &&
			click.x >= 0 &&
			click.y >= 0 &&
			click.x < frame.viewport[0] &&
			click.y < frame.viewport[1] &&
			[click.x, click.y].every(Number.isFinite) &&
			Number.isSafeInteger(click.count) &&
			click.count >= 0,
	);
	ensure(expected.click.count === 0 || expected.click.count === 1);
	if (!target) return;
	ensure(target.width > 0 && target.height > 0);
	mismatch(target, 'visible', target.visible, true);
	if (frame.transition) {
		const i = frame.frame / 6;
		const page = ['Locked', 'Claimable', 'Claimed'].indexOf(frame.page.rewardState);
		const button = lookup('claimButton'),
			mark = lookup('claimedMark');
		if (!button || !mark) return;
		ensure(target === button && (frame.frame !== 12 || expected.click.count === Number(page === 1)));
		const near = (key: string, value: number, want: number) => {
			if (Math.abs(value - want) > 0.001) mismatch(panel, key, value, want);
		};
		near('offsetX', offsetX, 0);
		near('offsetY', offsetY, [24, 6, 0][i]);
		near('alpha', panel.alpha, [0, 0.75, 1][i]);
		mismatch(button, 'measured_label', hasMeasuredLabel(frame.viewport, panel, button), true);
		mismatch(button, 'title', button.title, ['未达成', '领取奖励', '已领取'][page]);
		mismatch(button, 'touchable', button.touchable, page === 1);
		mismatch(button, 'grayed', button.grayed, page !== 1);
		mismatch(mark, 'visible', mark.visible, page === 2);
	} else mismatch(panel, 'alpha', panel.alpha, 1);
}

async function candidateCurrent(draft: Draft) {
	const { current, files } = draftOrigin(draft);
	await current();
	ensure(
		equal(files, await inventory(path.dirname(draft.projectPath))) &&
			digest({ baseline: draft.baseline, files: [...files] }) === draft.digest,
	);
}

function recordDigest({ captureId, frame, png, background, glyphs, materials }: PreviewRecord) {
	return digest([captureId, frame, hash(png), hash(background), glyphs, materials]);
}

/** The workflow supplies its own verified job only for a publishing Unity preview. */
export async function verifyDraft(
	draft: Draft,
	gate: Gate,
	publication?: VerifiedPublication,
	retain?: (renew: () => Promise<void>) => void,
	workflowAuthorized: () => boolean = () => true,
): Promise<PreviewReport> {
	const result: PreviewReport = { ok: false, digest: draft.digest, blockers: [], evidence: [] };
	try {
		const { spec, host } = gate;
		const job = publication ?? host.target;
		const origin = draftOrigin(draft);
		const authorized = () => workflowAuthorized() && origin.authorized();
		const current = () =>
			authorized() &&
			gate.current() &&
			authorized() &&
			(host.mode !== 'unity' ||
				[host.dependencies, job].every((j) => !j || isVerifiedOutput(j.verified, j.plan, draft.digest)));
		const { scope, project, component, files } = origin;
		await candidateCurrent(draft);
		const profile = await previewPolicy(scope.root);
		result.blockers = await checkPreview(gate, profile, component, project, async () => draft.digest, {
			scope,
			publishing: !!publication,
			target: publication,
			authorized,
		});
		if (result.blockers.length) return result;
		await candidateCurrent(draft);

		ensure(current());
		const converted =
			host.mode === 'web'
				? await convertWebPreview(draft.projectPath, files, host.packages, host.branch)
				: await unityAssets(draft, host, spec.component, job!, profile, current);
		const { assets, manifestDigest } = converted;
		const renew = async () => {
			if ('renew' in converted) await converted.renew();
			ensure(current());
		};
		const captureId = randomUUID();
		const mode = host.mode === 'web' ? 'web-simulation' : 'unity-target';
		const index: PreviewIndex = { digest: draft.digest, mode, manifestDigest, images: [], issues: [] };
		const points = spec.viewports.flatMap((viewport) =>
			spec.pages.flatMap((page, pageIndex) =>
				spec.frames.map((frame) => ({
					viewport,
					page,
					pageIndex,
					frame,
					expected: expectation(gate, page, frame, current),
				})),
			),
		);
		ensure(points.length > 0 && points.length === sampleCount(spec));
		await candidateCurrent(draft);
		await renew();
		const receipts: string[] = [];
		ensure(current());
		const frames = structuredClone(
			await gate.capture.call(host, {
				captureId,
				digest: draft.digest,
				manifestDigest,
				spec: structuredClone(spec),
				assets: structuredClone(assets),
			}),
		);
		ensure(current() && dense(frames) && frames.length === points.length);
		for (const [i, { viewport, page, pageIndex, frame, expected }] of points.entries()) {
			const item = frames[i];
			ensure(current());
			const log = structuredClone(await gate.read.call(host, captureId, i));
			ensure(
				current() &&
					log.captureId === captureId &&
					item.captureId === captureId &&
					log.glyphs === true &&
					log.materials === true &&
					equal(log.frame, item) &&
					item.mode === mode &&
					equal(item.runtime, host.runtime) &&
					item.digest === draft.digest &&
					item.manifestDigest === manifestDigest &&
					item.component === spec.component &&
					item.transition === spec.transition &&
					item.frame === frame &&
					equal(item.page, page) &&
					equal(item.viewport, viewport) &&
					item.pngDigest === hash(log.png),
			);
			receipts.push(recordDigest(log));
			if (item.nodes.length > 128 || item.click.receivers.length > 128) throw new PreviewLimit();
			ensure(dense(item.nodes) && item.nodes.length);
			const diagnostics = indexFrame(index, item, `${captureId}:${i}`, pageIndex);
			validateFrame(item, expected, diagnostics);
			const visible = await visiblePixels(
				Buffer.from(log.png),
				Buffer.from(log.background),
				viewport,
				item.nodes,
				expected.features,
				item.nodes[0].alpha,
			).catch(() => false);
			diagnostics.mismatch(item.nodes[0], 'visible_pixels', visible, true);
			diagnostics.layout(host.allowedClips ?? [], expected.click.target, expected.click.count);
		}
		await renew();
		await candidateCurrent(draft);
		ensure(equal(profile, await previewPolicy(scope.root)) && current());
		result.preview = index;
		ensure(
			index.images.length > 0 &&
				index.images.length === sampleCount(spec) &&
				receipts.length === index.images.length,
		);
		if (index.issues.some((issue) => issue.severity === 'error'))
			result.blockers.push(blocker('layout', 'Review the indexed state, pixel, layout or input errors.'));
		else {
			retain?.(async () => {
				ensure(current());
				for (const [i, receipt] of receipts.entries())
					ensure(current() && recordDigest(await gate.read.call(host, captureId, i)) === receipt);
				await renew();
				ensure(current());
			});
			result.evidence = index.images.map((image) => image.id);
			ensure(result.evidence.length);
			result.ok = true;
		}
	} catch (error) {
		result.blockers.push(
			error instanceof PreviewLimit
				? limit()
				: blocker('failed', 'Check fresh runtime logs, images, state and candidate identity.'),
		);
	}
	return result;
}

export async function verifyPreview(draft: Draft, spec: PreviewSpec, host: PreviewHost): Promise<PreviewReport> {
	return verifyDraft(draft, createGate(spec, host));
}

export function correctGeometry(gate: Gate, request: AuthorRequest, preview: PreviewIndex) {
	const { host } = gate;
	if (
		!gate.correct ||
		!gate.current() ||
		!preview.issues.some((issue) => issue.code === 'text_truncated') ||
		preview.issues.some((issue) => issue.severity === 'error' && issue.code !== 'text_truncated')
	)
		return;
	function shape(value: AuthorRequest) {
		const { patch, ...rest } = value;
		ensure(Object.keys(rest).every((key) => key === 'component' || key === 'mode') && patch?.length);
		return {
			...rest,
			patch: patch.map((p) => {
				ensure(p.kind === 'set' && p.target.startsWith('#') && p.target.length > 1);
				const fields = Object.keys(p.props).sort();
				ensure(fields.length && fields.every((field) => field === 'size' || field === 'position'));
				return { target: p.target, fields };
			}),
		};
	}
	const original = shape(request);
	const next = requestData(
		gate.correct.call(host, structuredClone(request), structuredClone(preview)),
	) as AuthorRequest;
	ensure(gate.current() && equal(original, shape(next)) && !equal(next, request));
	return next;
}
