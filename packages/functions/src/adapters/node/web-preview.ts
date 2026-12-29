import fs from 'node:fs/promises';
import path from 'node:path';
import { array, name, record, tuple } from '../../authoring/types.js';
import type { FrameEvidence, PreviewInput, PreviewNode, PreviewSpec } from '../../preview/contracts.js';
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
	rgb: [number, number, number];
	minimum: number;
}

/** Trusted capabilities only. The host owns engine approval, conversion and the isolated result root. */
export interface WebPreviewHost {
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
	requirePreview(tuple(spec.frames, 1) && spec.frames[0] === (spec.transition ? 12 : 0), 'unsupported frame');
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

export async function visiblePixels(
	png: Buffer,
	background: Buffer,
	[width, height]: [number, number],
	nodes: Pick<PreviewNode, 'name' | 'x' | 'y' | 'width' | 'height'>[],
	features: PixelFeature[],
) {
	const { default: sharp } = await import('sharp');
	const decode = async (bytes: Buffer) => {
		const image = sharp(bytes, { failOn: 'warning' });
		const meta = await image.metadata();
		if (meta.format !== 'png' || meta.width !== width || meta.height !== height) return;
		return image.toColourspace('srgb').ensureAlpha().raw().toBuffer();
	};
	const [pixels, blank] = await Promise.all([decode(png), decode(background)]);
	if (!pixels || !blank || !features.length || !nodes.length) return false;
	const panel = nodes[0];
	const left = Math.max(0, Math.ceil(panel.x)),
		top = Math.max(0, Math.ceil(panel.y));
	const right = Math.min(width, panel.x + panel.width),
		bottom = Math.min(height, panel.y + panel.height);
	// A flat fill in the expected feature colour is still just a background.
	const first = (top * width + left) * 4;
	let varied = false;
	for (let y = top; y < bottom && !varied; y++)
		for (let x = left; x < right; x++) {
			const i = (y * width + x) * 4;
			if (
				pixels[i + 3] === 255 &&
				(Math.abs(pixels[i] - pixels[first]) > 16 ||
					Math.abs(pixels[i + 1] - pixels[first + 1]) > 16 ||
					Math.abs(pixels[i + 2] - pixels[first + 2]) > 16)
			) {
				varied = true;
				break;
			}
		}
	if (!varied) return false;
	return features.every(({ node, rgb, minimum }) => {
		const box = nodes.find((item) => item.name === node);
		if (!box || !Number.isSafeInteger(minimum) || minimum < 1 || !tuple(rgb, 3)) return false;
		let count = 0;
		for (let y = Math.max(top, Math.ceil(box.y)); y < Math.min(bottom, box.y + box.height); y++)
			for (let x = Math.max(left, Math.ceil(box.x)); x < Math.min(right, box.x + box.width); x++) {
				const i = (y * width + x) * 4;
				if (
					pixels[i + 3] === 255 &&
					rgb.every((color, j) => Math.abs(color - pixels[i + j]) <= 8) &&
					rgb.some((_, j) => Math.abs(pixels[i + j] - blank[i + j]) > 16)
				)
					count++;
			}
		return count >= minimum;
	});
}

// Only these APIs cross the Playwright serialization boundary. The page has no Node bridge.
interface RuntimeObject {
	name: string;
	onStage: boolean;
	internalVisible: boolean;
	internalVisible2: boolean;
	touchable: boolean;
	grayed: boolean;
	alpha: number;
	width: number;
	height: number;
	title?: string;
	text?: string;
	localToGlobalRect(
		x: number,
		y: number,
		w: number,
		h: number,
	): { x: number; y: number; width: number; height: number };
	onClick(owner: unknown, handler: () => void): void;
}
interface Runtime {
	Laya: {
		LayaEnv: { version: string };
		init(width: number, height: number): Promise<void>;
		Loader: { IMAGE: string };
		loader: { load(url: string, type: string): Promise<unknown> };
		Event: { CLICK: string };
		stage: {
			bgColor: string;
			addChild(child: unknown): void;
			on(type: string, owner: unknown, listener: (event: { target: { $owner?: RuntimeObject } }) => void): void;
		};
	};
	fgui: {
		UIConfig: { defaultFont: string };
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
				setXY(x: number, y: number): void;
				numChildren: number;
				getChildAt(index: number): RuntimeObject;
				controllers: {
					name: string;
					pageCount: number;
					getPageName(index: number): string;
					selectedIndex: number;
					selectedPage: string;
				}[];
				_transitions: {
					name: string;
					totalDuration: number;
					setAutoPlay(value: boolean): void;
					play(done: () => void, times: number): void;
				}[];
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
	clickTarget,
}: Pick<FrameEvidence, 'component' | 'viewport' | 'page' | 'transition'> & { clickTarget: string }) {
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
	panel.setXY((viewport[0] - panel.width) / 2, (viewport[1] - panel.height) / 2);
	for (const { controller, index } of selections) controller.selectedIndex = index;
	// Do not let attaching to the stage start a second, uncontrolled transition.
	for (const item of panel._transitions) item.setAutoPlay(false);
	fgui.GRoot.inst.addChild(panel);
	if (transition) {
		const animation = animations[0];
		if (!Number.isFinite(animation.totalDuration) || Math.abs(animation.totalDuration - 12 / 30) > 0.00001)
			throw new Error('Expected a 12-frame transition at 30 fps');
		await new Promise<void>((resolve) => animation.play(resolve, 1));
	}
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	for (const { controller, index, value } of selections)
		if (controller.selectedIndex !== index || controller.selectedPage !== value)
			throw new Error('Controller mismatch');
	const children = Array.from({ length: panel.numChildren }, (_, index) => panel.getChildAt(index));
	const nodes: PreviewNode[] = [panel, ...children].map((child, index) => {
		const { alpha, touchable, grayed, title, text } = child;
		const { x, y, width, height } = child.localToGlobalRect(0, 0, child.width, child.height);
		return {
			name: index ? child.name : component,
			x,
			y,
			width,
			height,
			alpha,
			// Layabox separates display-gear membership from local/group visibility.
			visible: child.internalVisible && child.internalVisible2 && child.onStage,
			touchable,
			grayed,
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
	Laya.stage.on(Laya.Event.CLICK, panel, (event) => click.receivers.push(event.target.$owner?.name || 'stage'));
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
	return { nodes, x, y };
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
	features: PixelFeature[],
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
	const { nodes, x, y } = await page.evaluate(showPanel, request);
	const png = await page.screenshot({ type: 'png' });
	await page.mouse.click(x, y);
	const click = await page.evaluate(() => (globalThis as unknown as Runtime).click, undefined);
	requirePreview(!errors.length, errors.join('; '));
	requirePreview(click.trusted, 'no trusted input');
	requirePreview(
		nodes[0].visible &&
			nodes[0].alpha > 0 &&
			(await visiblePixels(png, background, request.viewport, nodes, features)),
		'missing visible pixels',
	);
	return { nodes, click, png, background, laya };
}

/** Captures Web simulation evidence, not proof of target runtime fidelity or permission to commit. */
export async function captureWeb(
	input: PreviewInput,
	spec: PreviewSpec,
	host: WebPreviewHost,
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
	const results = await fs.mkdtemp(path.join(host.results, 'preview-'));
	const evidence: FrameEvidence[] = [];
	for (const viewport of viewports)
		for (const page of pages) {
			const [width, height] = viewport;
			const context = await browser.newContext({
				viewport: { width, height },
				deviceScaleFactor: 1,
				offline: true,
				serviceWorkers: 'block',
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const request = { component, viewport, page, transition, clickTarget };
				const { nodes, click, png, background, laya } = await Promise.race([
					capturePage(context, files, assets, request, host.features({ ...page })),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error('Web preview timed out')), 30000);
					}),
				]);
				const prefix = path.join(results, String(evidence.length));
				const frame: FrameEvidence = {
					mode: 'web-simulation',
					digest,
					manifestDigest,
					runtime: { ...runtime, laya },
					component,
					viewport,
					page,
					transition,
					frame: frames[0],
					nodes,
					click,
					png: `${prefix}.png`,
					pngDigest: hash(png),
				};
				await fs.writeFile(frame.png, png, { flag: 'wx' });
				await fs.writeFile(`${prefix}.background.png`, background, { flag: 'wx' });
				await fs.writeFile(`${prefix}.json`, JSON.stringify(frame, null, 2), { flag: 'wx' });
				evidence.push(frame);
			} finally {
				clearTimeout(timer);
				await context.close();
			}
		}
	return evidence;
}
