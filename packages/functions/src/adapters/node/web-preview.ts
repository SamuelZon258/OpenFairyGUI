import fs from 'node:fs/promises';
import path from 'node:path';
import { array, name, record, tuple } from '../../authoring/types.js';
import type { FrameEvidence, PreviewInput, PreviewNode, PreviewQuad, PreviewSpec } from '../../preview/contracts.js';
import { measuredLabel, visiblePolygon } from '../../preview/diagnose.js';
import { isPublishSegment } from '../../publish/profile.js';
import { hash } from './run-publisher.js';

// A structural Playwright port: installing Functions does not install a browser or a browser driver.
interface Route {
	request(): { url(): string; method(): string; resourceType(): string };
	abort(): Promise<void>;
	fulfill(response: { contentType: string; body: Buffer; headers?: Record<string, string> }): Promise<void>;
}
interface Page {
	on(event: 'pageerror', handler: (error: Error) => void): void;
	on(event: 'console', handler: (message: { type(): string }) => void): void;
	goto(url: string): Promise<unknown>;
	evaluate<T, A>(fn: (arg: A) => Promise<T> | T, arg: A): Promise<T>;
	screenshot(options: { type: 'png' }): Promise<Buffer>;
	mouse: { click(x: number, y: number): Promise<void> };
}
interface Context {
	route(pattern: string, handler: (route: Route) => Promise<void>): Promise<void>;
	newPage(): Promise<Page>;
	close(): Promise<void>;
}
interface PinnedBytes {
	bytes: Uint8Array;
	sha256: string;
}
interface PixelFeature {
	node: string;
	/** Restrict title pixels to the independently measured nested label. */
	part?: 'label';
	rgb: [number, number, number];
	minimum: number;
	/** Trusted solid patch directly over the empty stage, in pixels from this node's top left. */
	stageAnchor?: { x: number; y: number; width: number; height: number };
}

/** Trusted capabilities only. The host owns engine approval, conversion and the isolated result root. */
export interface WebPreviewHost {
	captureId?: string;
	digest: string;
	manifestDigest: string;
	viewports: [number, number][];
	results: string;
	clickTarget: string;
	features(page: Record<string, string>): PixelFeature[];
	laya: PinnedBytes[];
	fairyGUI: PinnedBytes;
	font: PinnedBytes;
	browser: {
		version(): string;
		newContext(options: {
			viewport: { width: number; height: number };
			deviceScaleFactor: 1;
			offline: true;
			serviceWorkers: 'block';
		}): Promise<Context>;
	};
}

function requirePreview(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(`Web preview: ${reason}`);
}

function snapshotAssets(assets: PreviewInput['assets']) {
	const seen = new Set<string>();
	requirePreview(array(assets) && assets.length, 'empty assets');
	const entries = assets.map((asset) => {
		requirePreview(record(asset, ['name', 'bytes']), 'invalid asset');
		const { name, bytes } = asset;
		requirePreview(
			isPublishSegment(name) &&
				/^[A-Za-z0-9_-]+\.(fui|png)$/.test(name) &&
				!seen.has(name.toLowerCase()) &&
				bytes instanceof Uint8Array &&
				bytes.length,
			'invalid or duplicate asset',
		);
		seen.add(name.toLowerCase());
		return { name, bytes: Buffer.from(bytes) };
	});
	return { entries, digest: hash(JSON.stringify(entries.map(({ name, bytes }) => [name, hash(bytes)]))) };
}

/** The load order is significant. Each entry binds the exact flat filename to its byte digest. */
export function previewManifestDigest(assets: PreviewInput['assets']): string {
	return snapshotAssets(assets).digest;
}

function validate(spec: PreviewSpec, host: WebPreviewHost) {
	requirePreview(
		record(spec, ['component', 'pages', 'viewports', 'frames', 'transition']) &&
			name(spec.component) &&
			spec.component.split('/').length === 2 &&
			spec.component.split('/').every(isPublishSegment) &&
			array(spec.pages) &&
			spec.pages.length &&
			spec.pages.every(
				(page) => record(page) && Object.entries(page).every(([key, value]) => name(key) && name(value)),
			) &&
			(spec.transition === undefined || name(spec.transition)),
		'invalid spec',
	);
	const { frames } = spec;
	if (spec.transition) {
		requirePreview(spec.component === 'Main/RewardPanel' && spec.transition === 'intro', 'unsupported timeline');
		requirePreview(
			array(frames) &&
				frames.length &&
				frames.every(
					(frame, i) =>
						Number.isSafeInteger(frame) && frame >= 0 && frame <= 12 && (!i || frame > frames[i - 1]),
				) &&
				(frames[0] !== 0 || frames.at(-1) === 12),
			'unsupported frame sequence',
		);
	} else requirePreview(tuple(frames, 1) && frames[0] === 0, 'unsupported frame');
	requirePreview(
		array(spec.viewports) &&
			spec.viewports.length &&
			spec.viewports.every(
				(v) =>
					tuple(v, 2) &&
					v.every((n) => Number.isSafeInteger(n) && n > 0) &&
					host.viewports.some(([w, h]) => v[0] === w && v[1] === h),
			),
		'unapproved viewport',
	);
	return structuredClone(spec);
}

// visiblePolygon keeps the viewport's positive winding even for mirrored nodes.
function containsPixel(polygon: PreviewQuad[number][], x: number, y: number) {
	if (!polygon.length) return false;
	let [a, b] = polygon[polygon.length - 1];
	for (const [u, v] of polygon) {
		if ((u - a) * (y + 0.5 - b) < (v - b) * (x + 0.5 - a)) return false;
		a = u;
		b = v;
	}
	return true;
}

async function decodeImages(png: Buffer, background: Buffer, [width, height]: [number, number]) {
	const { default: sharp } = await import('sharp');
	const decode = async (bytes: Buffer) => {
		const image = sharp(bytes, { failOn: 'warning' });
		const meta = await image.metadata();
		if (meta.format !== 'png' || meta.width !== width || meta.height !== height) return;
		return image.toColourspace('srgb').ensureAlpha().raw().toBuffer();
	};
	return Promise.all([decode(png), decode(background)]);
}

export async function visiblePixels(
	png: Buffer,
	background: Buffer,
	[width, height]: [number, number],
	nodes: Pick<PreviewNode, 'name' | 'x' | 'y' | 'width' | 'height' | 'quad' | 'clips' | 'measurement'>[],
	features: PixelFeature[],
	alpha = 1,
) {
	const [pixels, blank] = await decodeImages(png, background, [width, height]);
	if (!pixels || !blank || !features.length || !nodes.length) return false;
	if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return false;
	if (alpha === 0)
		return (
			pixels.equals(blank) &&
			pixels.every((v, i) => i % 4 !== 3 || v === 255) &&
			features.every(
				({ node, part }) =>
					part === undefined ||
					(part === 'label' && !!measuredLabel(nodes.find((item) => item.name === node)?.measurement)),
			)
		);
	if (alpha < 1 && !features.some((feature) => feature.stageAnchor)) return false;
	const panel = nodes[0];
	const panelRegion = visiblePolygon([width, height], panel);
	const left = Math.max(0, Math.floor(panel.x)),
		top = Math.max(0, Math.floor(panel.y));
	const right = Math.min(width, panel.x + panel.width),
		bottom = Math.min(height, panel.y + panel.height);
	// A flat fill in the expected feature colour is still just a background.
	let first: number | undefined;
	let varied = false;
	for (let y = top; y < bottom && !varied; y++)
		for (let x = left; x < right; x++) {
			if (!containsPixel(panelRegion, x, y)) continue;
			const i = (y * width + x) * 4;
			if (pixels[i + 3] !== 255) continue;
			first ??= i;
			if (
				Math.abs(pixels[i] - pixels[first]) > 16 ||
				Math.abs(pixels[i + 1] - pixels[first + 1]) > 16 ||
				Math.abs(pixels[i + 2] - pixels[first + 2]) > 16
			) {
				varied = true;
				break;
			}
		}
	if (!varied) return false;
	return features.every(({ node, rgb, minimum, stageAnchor, part }) => {
		const box = nodes.find((item) => item.name === node);
		if (!box || !Number.isSafeInteger(minimum) || minimum < 1 || !tuple(rgb, 3)) return false;
		const region = stageAnchor ?? { x: 0, y: 0, width: box.width, height: box.height };
		if (
			stageAnchor &&
			(minimum < 512 ||
				region.x < 0 ||
				region.y < 0 ||
				region.x + region.width > box.width ||
				region.y + region.height > box.height)
		)
			return false;
		const label = part === 'label' ? measuredLabel(box.measurement) : undefined;
		if (part !== undefined && !label) return false;
		const polygon = label
			? visiblePolygon([width, height], panel, box, label)
			: visiblePolygon([width, height], panel, box);
		if (!polygon.length) return false;
		const x0 = box.x + region.x,
			y0 = box.y + region.y;
		let count = 0;
		for (let y = Math.max(top, Math.ceil(y0 - 0.5)); y < Math.min(bottom, y0 + region.height - 0.5); y++)
			for (let x = Math.max(left, Math.ceil(x0 - 0.5)); x < Math.min(right, x0 + region.width - 0.5); x++) {
				if (!containsPixel(polygon, x, y)) continue;
				const i = (y * width + x) * 4;
				if (pixels[i + 3] !== 255 || !rgb.some((_, j) => Math.abs(pixels[i + j] - blank[i + j]) > 16)) continue;
				if (stageAnchor && alpha < 1) {
					// Only an exposed patch has a known backdrop. Require an observable fade, not just plausible RGB.
					if (
						blank[i + 3] !== 255 ||
						!rgb.some((color, j) => {
							const contrast = Math.abs(color - blank[i + j]);
							return contrast * Math.min(alpha, 1 - alpha) > 16 && Math.abs(pixels[i + j] - color) > 16;
						})
					)
						continue;
					if (
						rgb.every(
							(color, j) => Math.abs(pixels[i + j] - (color * alpha + blank[i + j] * (1 - alpha))) <= 8,
						)
					)
						count++;
				} else if (
					rgb.every((color, j) => {
						// Other features can overlap animated layers. Preserve their existing color and count checks.
						const remainder = pixels[i + j] - color * alpha;
						return remainder >= -8 && remainder <= 255 * (1 - alpha) + 8;
					})
				)
					count++;
			}
		return count >= minimum;
	});
}

// Only these APIs cross the Playwright serialization boundary. The page has no Node bridge.
interface Sprite {
	parent?: Sprite;
	$owner?: { mask?: Sprite };
	mask?: Sprite;
	scrollRect?: { x: number; y: number; width: number; height: number };
	localToGlobal(point: { x: number; y: number }): { x: number; y: number };
	getChildIndex(child: Sprite): number;
	textWidth?: number;
	textHeight?: number;
	overflow?: string;
}
interface RuntimeController {
	name: string;
	pageCount: number;
	getPageName(index: number): string;
	selectedIndex: number;
	selectedPage: string;
	_actions?: unknown[];
}
interface RuntimeObject {
	name: string;
	onStage: boolean;
	internalVisible: boolean;
	internalVisible2: boolean;
	touchable: boolean;
	grayed?: boolean;
	alpha: number;
	width: number;
	height: number;
	title?: string;
	text?: string;
	displayObject: Sprite;
	getTextField?(): RuntimeObject | null;
	_gears: { _tweenConfig?: { tween: boolean } }[];
	_transitions?: RuntimeTransition[];
	controllers?: RuntimeController[];
	scrollPane?: object | null;
	numChildren?: number;
	getChildAt?(index: number): RuntimeObject;
	onClick(owner: unknown, handler: () => void): void;
}
interface TweenValue {
	f1: number;
	f2?: number;
	b1?: boolean;
	b2?: boolean;
	b3?: boolean;
}
interface RuntimeTransition {
	name: string;
	totalDuration: number;
	_autoPlay: boolean;
	_autoPlayTimes: number;
	_autoPlayDelay: number;
	playing: boolean;
	_items: {
		type: number;
		targetId: string;
		time: number;
		tweenConfig?: {
			duration: number;
			easeType: number;
			repeat: number;
			yoyo: boolean;
			path?: unknown;
			startValue: TweenValue;
			endValue: TweenValue;
		};
		tweener?: { _paused: boolean; _elapsedTime: number };
	}[];
	setAutoPlay(value: boolean): void;
	play(done: undefined, times: number, delay: number, startTime: number): void;
	setPaused(value: boolean): void;
}
interface Runtime {
	Laya: {
		LayaEnv: { version: string };
		Point: new (x: number, y: number) => { x: number; y: number };
		init(width: number, height: number): Promise<void>;
		Loader: { IMAGE: string };
		loader: { load(url: string, type: string): Promise<unknown> };
		Event: { CLICK: string };
		stage: {
			bgColor: string;
			addChild(child: unknown): void;
			on(type: string, owner: unknown, listener: (event: { target: Sprite }) => void): void;
		};
	};
	fgui: {
		UIConfig: { defaultFont: string };
		GImage: object;
		GGraph: object;
		GComponent: object;
		GButton: object;
		GTextField: object;
		EaseType: { QuadOut: number };
		GRoot: { inst: { displayObject: unknown; addChild(child: RuntimeObject): void } };
		UIPackage: {
			addPackage(
				key: string,
				bytes: ArrayBuffer,
			): { name: string; id: string; _dependencies: { name: string; id: string }[] };
			getByName(name: string): { getItems(): readonly { name: string }[] } | null;
			createObject(
				pkg: string,
				component: string,
			): RuntimeObject & {
				x: number;
				y: number;
				setXY(x: number, y: number): void;
				numChildren: number;
				getChildAt(index: number): RuntimeObject;
				controllers: RuntimeController[];
				_transitions: RuntimeTransition[];
			};
		};
	};
	click: FrameEvidence['click'];
}

async function initialize({ viewport, files }: { viewport: [number, number]; files: string[] }) {
	const { Laya, fgui } = globalThis as unknown as Runtime;
	if (
		Laya.LayaEnv.version !== '3.3.10' ||
		devicePixelRatio !== 1 ||
		innerWidth !== viewport[0] ||
		innerHeight !== viewport[1]
	)
		throw new Error('Unapproved runtime or viewport');
	const font = new FontFace('PreviewFont', 'url(/font)');
	document.fonts.add(await font.load());
	await Laya.init(...viewport);
	Laya.stage.bgColor = '#202020';
	fgui.UIConfig.defaultFont = font.family;
	Laya.stage.addChild(fgui.GRoot.inst.displayObject);
	for (const file of files)
		if (file.endsWith('.png') && !(await Laya.loader.load(file, Laya.Loader.IMAGE)))
			throw new Error('Missing atlas');
	const loaded = new Map<string, string>();
	for (const file of files)
		if (file.endsWith('.fui')) {
			const key = file.slice(0, -4);
			const pkg = fgui.UIPackage.addPackage(key, await (await fetch(file)).arrayBuffer());
			if (
				pkg.name !== key ||
				loaded.has(pkg.id) ||
				pkg._dependencies.some((dep) => loaded.get(dep.id) !== dep.name)
			)
				throw new Error('Missing, duplicate or unordered package');
			loaded.set(pkg.id, pkg.name);
		}
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	return Laya.LayaEnv.version;
}

export async function showPanel({
	component,
	viewport,
	page,
	transition,
	frame,
	clickTarget,
}: Pick<FrameEvidence, 'component' | 'viewport' | 'page' | 'transition' | 'frame'> & { clickTarget: string }) {
	const runtime = globalThis as unknown as Runtime;
	const { Laya, fgui } = runtime;
	const [pkg, name] = component.split('/');
	// Runtime name lookups can return the first/last match or silently fall back to page zero.
	if (
		fgui.UIPackage.getByName(pkg)
			?.getItems()
			.filter((item) => item.name === name).length !== 1
	)
		throw new Error('Ambiguous or missing package item');
	const panel = fgui.UIPackage.createObject(pkg, name);
	const selections = Object.entries(page).map(([key, value]) => {
		const matches = panel.controllers.filter((item) => item.name === key);
		if (matches.length !== 1) throw new Error('Ambiguous or missing controller');
		const controller = matches[0];
		const indices: number[] = [];
		for (let i = 0; i < controller.pageCount; i++) if (controller.getPageName(i) === value) indices.push(i);
		if (indices.length !== 1) throw new Error('Ambiguous or missing page');
		return { controller, index: indices[0], value };
	});
	const animations = panel._transitions.filter((item) => item.name === transition);
	if (transition && animations.length !== 1) throw new Error('Ambiguous or missing transition');
	const animation = transition ? animations[0] : undefined;
	// ScrollPane can attach clock-bearing scrollbars outside the ordinary child list.
	const checkStatic = (object: RuntimeObject) => {
		if (
			![fgui.GComponent, fgui.GButton, fgui.GTextField, fgui.GImage, fgui.GGraph].includes(object.constructor) ||
			object.scrollPane != null ||
			object._gears.some((gear) => gear?._tweenConfig?.tween) ||
			object.controllers?.some((controller) => controller._actions?.length) ||
			object._transitions?.some((item) => item !== animation || object !== panel || item.playing)
		)
			throw new Error('Unsupported concurrent timeline');
		for (let i = 0; i < (object.numChildren ?? 0); i++) checkStatic(object.getChildAt!(i));
	};
	checkStatic(panel);
	if (animation) {
		const duration = animation.totalDuration;
		// Layabox Transition.ActionType: XY=0, Alpha=4. Targets and times come from the loaded package.
		if (
			typeof animation._autoPlay !== 'boolean' ||
			animation._autoPlayTimes !== 1 ||
			animation._autoPlayDelay !== 0 ||
			duration !== Math.fround(12 / 30) ||
			animation._items.length !== 2 ||
			new Set(animation._items.map((item) => item.type)).size !== 2 ||
			!animation._items.every(({ type, time, targetId, tweenConfig: tween }) => {
				if (
					time !== 0 ||
					targetId !== '' ||
					!tween ||
					tween.duration !== duration ||
					tween.easeType !== fgui.EaseType.QuadOut ||
					tween.repeat !== 0 ||
					tween.yoyo ||
					tween.path
				)
					return false;
				const { startValue: start, endValue: end } = tween;
				if (type === 4) return start.f1 === 0 && end.f1 === 1;
				return (
					type === 0 &&
					// P2 omits X; the layout example explicitly tweens zero relative X.
					typeof start.b1 === 'boolean' &&
					start.b1 === end.b1 &&
					[start, end].every((v) => v.b2 && !v.b3 && v.f1 === 0) &&
					start.f2 === 24 &&
					end.f2 === 0
				);
			})
		)
			throw new Error('Unsupported reward timeline');
	}
	const baseX = (viewport[0] - panel.width) / 2,
		baseY = (viewport[1] - panel.height) / 2;
	panel.setXY(baseX, baseY);
	for (const { controller, index } of selections) controller.selectedIndex = index;
	for (const item of panel._transitions) item.setAutoPlay(false);
	fgui.GRoot.inst.addChild(panel);
	// Transition.play seeks synchronously at zero delay. Use the actual float32 endpoint, then freeze before paint.
	const start = animation && frame === 12 ? animation.totalDuration : frame / 30;
	animation?.play(undefined, 1, 0, start);
	animation?.setPaused(true);
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	if (animation?._items.some(({ tweener }) => !tweener?._paused || tweener._elapsedTime !== start))
		throw new Error('Uncontrolled timeline');
	for (const { controller, index, value } of selections)
		if (controller.selectedIndex !== index || controller.selectedPage !== value)
			throw new Error('Controller mismatch');
	const children = Array.from({ length: panel.numChildren }, (_, index) => panel.getChildAt(index));
	const corners = (sprite: Sprite, x: number, y: number, width: number, height: number): PreviewQuad => {
		function corner(a: number, b: number): [number, number] {
			const p = sprite.localToGlobal(new Laya.Point(a, b));
			if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error('Invalid geometry');
			return [p.x, p.y];
		}
		return [corner(x, y), corner(x + width, y), corner(x + width, y + height), corner(x, y + height)];
	};
	const visible = (object: RuntimeObject) => object.internalVisible && object.internalVisible2 && object.onStage;
	const geometry = ({ displayObject: sprite, width, height }: RuntimeObject) => {
		const clips: PreviewQuad[] = [];
		let masked = false;
		for (let current: Sprite | undefined = sprite; current; current = current.parent) {
			const rect = current.scrollRect;
			if (rect) clips.push(corners(current, rect.x, rect.y, rect.width, rect.height));
			if (current.mask || current.$owner?.mask) masked = true;
		}
		return { quad: corners(sprite, 0, 0, width, height), clips, masked };
	};
	const nodes: PreviewNode[] = [panel, ...children].map((child, index) => {
		const { alpha, touchable, grayed, title, text, displayObject: sprite } = child;
		const { quad, clips, masked } = geometry(child);
		const xs = quad.map((p) => p[0]),
			ys = quad.map((p) => p[1]);
		const x = Math.min(...xs),
			y = Math.min(...ys);
		const label = child.constructor === fgui.GTextField ? child : child.getTextField?.();
		let measurement: PreviewNode['measurement'];
		if (label && visible(label) && label.alpha > 0) {
			const { textWidth, textHeight, overflow } = label.displayObject;
			if (
				textWidth === undefined ||
				textHeight === undefined ||
				!Number.isFinite(textWidth) ||
				!Number.isFinite(textHeight) ||
				!overflow
			)
				throw new Error('Missing text metrics');
			measurement = { textWidth, textHeight, overflow, width: label.width, height: label.height };
			if (child.constructor === fgui.GButton) measurement.label = geometry(label);
		}
		return {
			name: index ? child.name : component,
			x,
			y,
			width: Math.max(...xs) - x,
			height: Math.max(...ys) - y,
			quad,
			clips,
			masked,
			measurement,
			order: sprite.parent?.getChildIndex(sprite) ?? -1,
			alpha,
			visible: visible(child),
			touchable,
			grayed: grayed ?? false,
			title,
			text,
		};
	});
	if (new Set(nodes.map((node) => node.name)).size !== nodes.length) throw new Error('Ambiguous node');
	const index = children.findIndex((child) => child.name === clickTarget);
	if (index < 0) throw new Error('Missing click target');
	const target = nodes[index + 1];
	const x = target.x + target.width / 2,
		y = target.y + target.height / 2;
	const click: FrameEvidence['click'] = {
		target: clickTarget,
		x,
		y,
		count: 0,
		trusted: false,
		receivers: [],
	};
	runtime.click = click;
	children[index].onClick(panel, () => click.count++);
	Laya.stage.on(Laya.Event.CLICK, panel, (event) => {
		// Resolve bubbling descendants by sprite identity, not an unrelated same-name leaf.
		for (let current: Sprite | undefined = event.target; current; current = current.parent) {
			const receiver = children.find((child) => child.displayObject === current);
			if (receiver) {
				click.receivers.push(receiver.name);
				return;
			}
		}
		click.receivers.push('stage');
	});
	document.addEventListener(
		'click',
		(event) => {
			click.trusted =
				event.isTrusted &&
				event.button === 0 &&
				Math.abs(event.clientX - x) < 1 &&
				Math.abs(event.clientY - y) < 1;
		},
		{ capture: true, once: true },
	);
	return { nodes, x, y, offsetX: panel.x - baseX, offsetY: panel.y - baseY };
}

const origin = 'https://preview.invalid/';
function resources(host: WebPreviewHost, assets: ReturnType<typeof snapshotAssets>['entries']) {
	const files = new Map<string, { body: Buffer; contentType: string }>();
	function pin(file: string, asset: PinnedBytes, contentType: string) {
		const body = Buffer.from(asset.bytes);
		requirePreview(body.length && hash(body) === asset.sha256, 'runtime pin mismatch');
		files.set(origin + file, { body, contentType });
	}
	const scripts = [...host.laya, host.fairyGUI].map((script, index) => {
		pin(`${index}.js`, script, 'application/javascript');
		return `<script src="/${index}.js"></script>`;
	});
	pin('font', host.font, 'application/octet-stream');
	for (const { name, bytes } of assets)
		files.set(origin + name, {
			body: bytes,
			contentType: name.endsWith('.png') ? 'image/png' : 'application/octet-stream',
		});
	files.set(origin, {
		body: Buffer.from(
			`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><body style="margin:0">${scripts.join('')}`,
		),
		contentType: 'text/html',
	});
	return files;
}

async function capturePage(
	context: Context,
	files: ReturnType<typeof resources>,
	assets: string[],
	request: Parameters<typeof showPanel>[0],
) {
	const errors: string[] = [];
	await context.route('**/*', async (route) => {
		const req = route.request();
		const file = files.get(req.url());
		if (
			!file ||
			req.method() !== 'GET' ||
			(req.resourceType() === 'script') !== (file.contentType === 'application/javascript')
		) {
			errors.push('unexpected request');
			return route.abort();
		}
		await route.fulfill({
			...file,
			headers: {
				'X-Content-Type-Options': 'nosniff',
				'Content-Security-Policy':
					"default-src 'none'; script-src 'self'; img-src 'self' data: blob:; style-src 'unsafe-inline'; font-src 'self'; connect-src 'self'",
			},
		});
	});
	const page = await context.newPage();
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push('console error');
	});
	await page.goto(origin);
	const laya = await page.evaluate(initialize, { viewport: request.viewport, files: assets });
	const background = await page.screenshot({ type: 'png' });
	const { nodes, x, y, offsetX, offsetY } = await page.evaluate(showPanel, request);
	const png = await page.screenshot({ type: 'png' });
	await page.mouse.click(x, y);
	const click = await page.evaluate(() => (globalThis as unknown as Runtime).click, undefined);
	requirePreview(!errors.length, errors.join('; '));
	const quad = (points: PreviewQuad) =>
		array(points) && points.length === 4 && points.every((point) => tuple(point, 2));
	requirePreview(
		laya === '3.3.10' &&
			array(nodes) &&
			nodes.length &&
			nodes[0].name === request.component &&
			nodes.every(
				(node) =>
					typeof node.name === 'string' &&
					[node.visible, node.touchable, node.grayed, node.masked].every((v) => typeof v === 'boolean') &&
					[node.x, node.y, node.width, node.height, node.order, node.alpha].every(Number.isFinite) &&
					quad(node.quad) &&
					array(node.clips) &&
					node.clips.every(quad),
			) &&
			[x, y, offsetX, offsetY, click?.x, click?.y].every(Number.isFinite) &&
			typeof click?.trusted === 'boolean' &&
			typeof click.target === 'string' &&
			Number.isSafeInteger(click.count) &&
			click.count >= 0 &&
			array(click.receivers) &&
			click.receivers.every((r) => typeof r === 'string'),
		'incomplete runtime observation',
	);
	return { nodes, click, png, background, laya, offsetX, offsetY };
}

/** Strict standalone smoke. A capture ID never relaxes input or image requirements. */
export async function captureWeb(
	input: PreviewInput,
	spec: PreviewSpec,
	host: WebPreviewHost,
): Promise<FrameEvidence[]> {
	return recordWeb(input, spec, host, host.captureId, (request) => {
		const features = host.features({ ...request.page });
		return async ({ nodes, click, png, background }) => {
			requirePreview(click.trusted, 'no trusted input');
			const alpha = nodes[0].alpha;
			const fading = request.transition && request.frame < 12;
			requirePreview(
				nodes[0].visible &&
					(fading ? (request.frame === 0 ? alpha === 0 : alpha > 0 && alpha < 1) : alpha > 0) &&
					(await visiblePixels(png, background, request.viewport, nodes, features, fading ? alpha : 1)),
				fading && request.frame > 0 ? 'insufficient intermediate pixel evidence' : 'frame pixel mismatch',
			);
		};
	});
}

/** Observations only, including failed samples. The bound Backend must independently reread and verify them. */
export async function collectWebObservations(
	input: PreviewInput,
	spec: PreviewSpec,
	host: WebPreviewHost & { captureId: string },
): Promise<FrameEvidence[]> {
	const { captureId } = host;
	requirePreview(
		typeof captureId === 'string' &&
			/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(captureId),
		'missing or invalid capture ID',
	);
	return recordWeb(input, spec, host, captureId, ({ viewport }) => async ({ png, background }) => {
		const [pixels, blank] = await decodeImages(png, background, viewport);
		requirePreview(pixels && blank, 'incomplete capture images');
	});
}

async function recordWeb(
	input: PreviewInput,
	spec: PreviewSpec,
	host: WebPreviewHost,
	captureId: string | undefined,
	prepare: (
		request: Parameters<typeof showPanel>[0],
	) => (sample: Awaited<ReturnType<typeof capturePage>>) => Promise<void>,
): Promise<FrameEvidence[]> {
	requirePreview(record(input, ['digest', 'manifestDigest', 'assets']), 'invalid input');
	const { digest, manifestDigest } = input;
	const snapshot = snapshotAssets(input.assets);
	requirePreview(
		/^[a-f0-9]{64}$/.test(digest) &&
			digest === host.digest &&
			manifestDigest === host.manifestDigest &&
			snapshot.digest === manifestDigest,
		'candidate or manifest digest mismatch',
	);
	const { component, viewports, pages, frames, transition } = validate(spec, host);
	requirePreview(
		host.browser &&
			host.laya?.length &&
			host.font &&
			host.fairyGUI &&
			host.clickTarget &&
			typeof host.features === 'function' &&
			typeof host.results === 'string' &&
			path.isAbsolute(host.results),
		'unavailable: approved browser, runtime, font and result directory required',
	);
	const files = resources(host, snapshot.entries);
	const assets = snapshot.entries.map((asset) => asset.name);
	const { browser, clickTarget } = host;
	const runtime = {
		scripts: host.laya.map((entry) => entry.sha256),
		fairyGUI: host.fairyGUI.sha256,
		font: host.font.sha256,
		chromium: browser.version(),
		pixelRatio: 1 as const,
	};
	requirePreview(typeof runtime.chromium === 'string' && runtime.chromium.trim(), 'missing browser identity');
	const results = await fs.mkdtemp(path.join(host.results, 'preview-'));
	const evidence: FrameEvidence[] = [];
	for (const viewport of viewports)
		for (const page of pages)
			for (const logicalFrame of frames) {
				const [width, height] = viewport;
				const context = await browser.newContext({
					viewport: { width, height },
					deviceScaleFactor: 1,
					offline: true,
					serviceWorkers: 'block',
				});
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					const request = { component, viewport, page, transition, frame: logicalFrame, clickTarget };
					const check = prepare(request);
					const { nodes, click, png, background, laya, offsetX, offsetY } = await Promise.race([
						capturePage(context, files, assets, request).then(async (sample) => {
							await check(sample);
							return sample;
						}),
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => reject(new Error('Web preview timed out')), 30000);
						}),
					]);
					const prefix = path.join(results, String(evidence.length));
					const frame: FrameEvidence = {
						...(captureId !== undefined && { captureId }),
						mode: 'web-simulation',
						digest,
						manifestDigest,
						runtime: { ...runtime, laya },
						component,
						viewport,
						page,
						transition,
						frame: logicalFrame,
						offsetX,
						offsetY,
						nodes,
						click,
						png: `${prefix}.png`,
						pngDigest: hash(png),
					};
					await fs.writeFile(frame.png, png, { flag: 'wx' });
					await fs.writeFile(`${prefix}.background.png`, background, { flag: 'wx' });
					// Compare the same JSON shape on readback; optional undefined fields are absent on disk.
					const log = JSON.stringify(frame, null, 2);
					await fs.writeFile(`${prefix}.json`, log, { flag: 'wx' });
					evidence.push(JSON.parse(log) as FrameEvidence);
				} finally {
					clearTimeout(timer);
					await context.close();
				}
			}
	return evidence;
}
