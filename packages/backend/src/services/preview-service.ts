import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { UamProject } from '@openfairygui/core/uam';
import { isPublishPath, parsePublishProfile, type Blocker, type PublishProfile } from '@openfairygui/functions';
import {
	convertWebPreview,
	diagnoseFrames,
	recheckVerifiedOutput,
	visiblePixels,
	type FrameEvidence,
	type PreviewNode,
	type PreviewSpec,
	type WebPreviewHost,
} from '@openfairygui/functions/node';
import type { AuthorHost, AuthorRequest, Draft, PreviewIndex } from '../runtime/authoring.js';
import { draftOrigin, requestData } from './authoring-draft.js';
import { hash, inventory } from './authoring-storage.js';
import { digest, directory, disjoint, ensure, readEntry } from './commit-storage.js';
import type { VerifiedPublication } from './output-ownership.js';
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

function validSpec(spec: PreviewSpec, host: PreviewHost, project: UamProject) {
	const { component, pages, viewports, frames, transition } = spec;
	const { runtime, packages, mode } = host;
	const [packageName, name] = component.split('/');
	const matches = project.packages
		.filter((pkg) => pkg.name === packageName)
		.flatMap((pkg) => pkg.resources.filter((item) => item.name === name));
	if (matches.length !== 1 || matches[0].kind !== 'component') return false;
	const panel = matches[0].component;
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
				runtime.scripts.length > 0 &&
				runtime.scripts.every(sha) &&
				!('unity' in runtime)) &&
		pages.length > 0 &&
		pages.every(
			(page) =>
				!Array.isArray(page) &&
				Object.entries(page).every(([k, v]) => k.trim() && typeof v === 'string' && v.trim()),
		) &&
		viewports.length > 0 &&
		viewports.every((view) => view.length === 2 && view.every((n) => Number.isSafeInteger(n) && n > 0)) &&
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
	const { authorized, check, expect, capture, read, correct, target } = host;
	const pinnedTarget = target && { plan: structuredClone(target.plan), verified: target.verified };
	const current = () =>
		host.authorized === authorized &&
		host.check === check &&
		host.expect === expect &&
		host.capture === capture &&
		host.read === read &&
		host.correct === correct &&
		host.target === target &&
		(!target || (target.verified === pinnedTarget?.verified && equal(target.plan, pinnedTarget.plan))) &&
		equal(pins, settings(host)) &&
		authorized.call(host) === true;
	return { host, spec: structuredClone(spec), current };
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

export async function checkPreview(
	gate: Gate | undefined,
	profile: PublishProfile | undefined,
	component: string | undefined,
	project: UamProject,
	publishing: boolean,
	candidateDigest: () => Promise<string>,
): Promise<Blocker[]> {
	if (!gate) return [unavailable()];
	const { host, spec, current } = gate;
	const blockers: Blocker[] = [];
	try {
		if (
			!validSpec(spec, host, project) ||
			(component !== undefined && spec.component !== component) ||
			(profile &&
				((profile.preview !== 'none' && profile.preview !== host.mode) ||
					profile.branch !== host.branch ||
					(host.mode === 'unity' && profile.target !== 'Unity')))
		)
			blockers.push(unavailable());
		if (host.mode === 'unity' && !publishing) {
			const job = host.target;
			const verified =
				job &&
				(await recheckVerifiedOutput(job.verified, job.plan, await candidateDigest()).catch(() => undefined));
			if (!verified || !job || !matchesUnity(job, host, profile))
				blockers.push(
					blocker(
						'target_required',
						'Supply a separately authorized verified Unity job for this exact candidate; save and preview never dispatch one.',
					),
				);
		}
		const ready = await host.check(structuredClone(project), structuredClone(spec));
		for (const key of ['runtime', 'fonts', 'glyphs', 'materials'] as const)
			if (ready?.[key] !== true)
				blockers.push(blocker(key, `Provide the approved preview ${key} for every requested state.`));
		if (!current()) blockers.push(blocker('authorization', 'Renew the preview grant and pinned runtime.'));
	} catch {
		blockers.push(unavailable());
	}
	return blockers;
}

function matchesUnity({ plan }: VerifiedPublication, host: PreviewHost, profile?: PublishProfile) {
	return (
		plan.profile.target === 'Unity' &&
		plan.profile.branch === host.branch &&
		(!profile || equal(profile, plan.profile)) &&
		host.packages.every((name) => plan.publishPackages.includes(name)) &&
		plan.loadPackages.every((name) => host.packages.includes(name))
	);
}

async function unityAssets(draft: Draft, host: PreviewHost, job: VerifiedPublication, profile?: PublishProfile) {
	const { plan, verified } = job;
	const { sandbox, baseline } = await recheckVerifiedOutput(verified, plan, draft.digest);
	const origin = draftOrigin(draft);
	ensure(baseline === draft.baseline && matchesUnity(job, host, profile));
	disjoint(origin.scope.root, origin.scope.privateRoot, path.dirname(sandbox.projectPath));
	const { dev } = await directory(sandbox.resourceRoot);
	const assets = [];
	for (const file of verified.files) {
		if (file.root !== 'resource') continue;
		const output = plan.outputs.find((o) => o.root === file.root && o.path === file.path);
		if (!output?.package || !host.packages.includes(output.package)) continue;
		const bytes = await readEntry(sandbox.resourceRoot, file.path, dev);
		ensure(Buffer.isBuffer(bytes) && hash(bytes) === file.digest);
		assets.push({ name: file.path, bytes });
	}
	ensure(assets.length);
	return { assets, manifestDigest: digest(assets.map(({ name, bytes }) => [name, hash(bytes)])) };
}

function validateRegion(region: Pick<PreviewNode, 'quad' | 'clips' | 'masked'>) {
	ensure(typeof region.masked === 'boolean' && Array.isArray(region.clips));
	for (const quad of [region.quad, ...region.clips])
		ensure(
			Array.isArray(quad) &&
				quad.length === 4 &&
				quad.every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)),
		);
}

function validateFrame(frame: FrameEvidence, expected: ExpectedFrame) {
	const { nodes, click, component, offsetX, offsetY } = frame;
	const panel = nodes[0];
	ensure(
		panel?.name === component &&
			panel.visible === true &&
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
	ensure(
		expected.nodes.length &&
			expected.features.length &&
			expected.features.every((f) => nodes.some((n) => n.name === f.node && n.visible && n.alpha > 0)),
	);
	for (const state of expected.nodes) {
		const node = nodes.find((n) => n.name === state.name);
		ensure(
			node &&
				Object.keys(state).length > 1 &&
				Object.entries(state).every(([key, value]) => equal(node[key as keyof PreviewNode], value)),
		);
	}
	const target = nodes.find((n) => n.name === expected.click.target);
	ensure(
		target?.visible &&
			target.width > 0 &&
			target.height > 0 &&
			click.x >= 0 &&
			click.y >= 0 &&
			click.x < frame.viewport[0] &&
			click.y < frame.viewport[1] &&
			click.target === target.name &&
			click.trusted === true &&
			[click.x, click.y].every(Number.isFinite) &&
			Math.abs(click.x - target.x - target.width / 2) < 1 &&
			Math.abs(click.y - target.y - target.height / 2) < 1 &&
			Number.isSafeInteger(click.count) &&
			click.count >= 0 &&
			Array.isArray(click.receivers),
	);
	if (expected.click.count === 0) ensure(click.count === 0 && !click.receivers.includes(target.name));
	else ensure(expected.click.count === 1);
	if (frame.transition) {
		const i = frame.frame / 6;
		const page = ['Locked', 'Claimable', 'Claimed'].indexOf(frame.page.rewardState);
		const button = nodes.find((n) => n.name === 'claimButton');
		ensure(
			Math.abs(offsetX) <= 0.001 &&
				Math.abs(offsetY - [24, 6, 0][i]) <= 0.001 &&
				Math.abs(panel.alpha - [0, 0.75, 1][i]) <= 0.001 &&
				button?.visible &&
				button.title === ['未达成', '领取奖励', '已领取'][page] &&
				button.touchable === (page === 1) &&
				button.grayed === (page !== 1) &&
				nodes.find((n) => n.name === 'claimedMark')?.visible === (page === 2) &&
				click.target === button.name &&
				(frame.frame !== 12 || expected.click.count === Number(page === 1)),
		);
	} else ensure(panel.alpha === 1);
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
): Promise<PreviewReport> {
	const result: PreviewReport = { ok: false, digest: draft.digest, blockers: [], evidence: [] };
	try {
		const { spec, host, current } = gate;
		const { scope, project, component, files } = draftOrigin(draft);
		await candidateCurrent(draft);
		const profile = await previewPolicy(scope.root);
		result.blockers = await checkPreview(
			gate,
			profile,
			component,
			project,
			!!publication,
			async () => draft.digest,
		);
		if (result.blockers.length) return result;
		await candidateCurrent(draft);
		const job = publication ?? host.target;
		ensure(current());
		const { assets, manifestDigest } =
			host.mode === 'web'
				? await convertWebPreview(draft.projectPath, files, host.packages, host.branch)
				: await unityAssets(draft, host, job!, profile);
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
					expected: structuredClone(host.expect({ ...page }, frame)),
				})),
			),
		);
		ensure(current());
		const receipts: string[] = [];
		const frames = structuredClone(
			await host.capture({
				captureId,
				digest: draft.digest,
				manifestDigest,
				spec: structuredClone(spec),
				assets: structuredClone(assets),
			}),
		);
		ensure(current() && Array.isArray(frames) && frames.length === points.length);
		for (const [i, { viewport, page, pageIndex, frame, expected }] of points.entries()) {
			const item = frames[i];
			const log = structuredClone(await host.read(captureId, i));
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
			validateFrame(item, expected);
			ensure(
				await visiblePixels(
					Buffer.from(log.png),
					Buffer.from(log.background),
					viewport,
					item.nodes,
					expected.features,
					item.nodes[0].alpha,
				),
			);
			const id = `${captureId}:${i}`;
			index.images.push({ id, page: pageIndex, viewport, frame, pngDigest: item.pngDigest });
			const issues = diagnoseFrames([item], {
				allowedClips: host.allowedClips ?? [],
				targets: expected.click.count === 1 ? [{ node: expected.click.target }] : [],
			});
			for (const { node, code, severity } of issues) {
				const position = item.nodes.findIndex((n) => n.name === node);
				const measurement = item.nodes[position]?.measurement;
				const issue: PreviewIndex['issues'][number] = { image: i, node: position, code, severity };
				if (measurement && (code === 'text_truncated' || code === 'text_overflow')) {
					issue.measured = [measurement.textWidth, measurement.textHeight];
					issue.allocated = [measurement.width, measurement.height];
				}
				index.issues.push(issue);
			}
		}
		if (host.mode === 'unity') await recheckVerifiedOutput(job!.verified, job!.plan, draft.digest);
		await candidateCurrent(draft);
		ensure(equal(profile, await previewPolicy(scope.root)) && current());
		result.preview = index;
		result.evidence = index.images.map((image) => image.id);
		if (index.issues.some((issue) => issue.severity === 'error'))
			result.blockers.push(blocker('layout', 'Review the measured layout or input errors.'));
		else {
			retain?.(async () => {
				ensure(current());
				for (const [i, receipt] of receipts.entries())
					ensure(current() && recordDigest(await host.read(captureId, i)) === receipt);
				if (host.mode === 'unity') await recheckVerifiedOutput(job!.verified, job!.plan, draft.digest);
				ensure(current());
			});
			result.ok = true;
		}
	} catch {
		result.blockers.push(blocker('failed', 'Check fresh runtime logs, images, state and candidate identity.'));
	}
	return result;
}

export async function verifyPreview(draft: Draft, spec: PreviewSpec, host: PreviewHost): Promise<PreviewReport> {
	return verifyDraft(draft, createGate(spec, host));
}

export function correctGeometry(gate: Gate, request: AuthorRequest, preview: PreviewIndex) {
	const { host } = gate;
	if (
		!host.correct ||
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
	const next = requestData(host.correct(structuredClone(request), structuredClone(preview))) as AuthorRequest;
	ensure(gate.current() && equal(original, shape(next)) && !equal(next, request));
	return next;
}
