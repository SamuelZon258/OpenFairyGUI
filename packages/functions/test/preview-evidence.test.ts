import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'ava';
import sharp from 'sharp';
import { GGraph, readProjectAsUam, writeProjectFromUam, type Transition } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction } from '@openfairygui/core/uam';
import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import { compileIntent } from '../src/index.js';
import {
	captureWeb,
	convertWebPreview,
	previewManifestDigest,
	type WebPreviewHost,
	type PreviewQuad,
} from '../src/node.js';
import { showPanel, visiblePixels } from '../src/adapters/node/web-preview.js';

const example = () => import(new URL('../../../examples/reward-preview/index.mjs', import.meta.url).href);
const viewport: [number, number] = [520, 420];
const pages = ['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState }));
const spec = { component: 'Main/RewardPanel', pages, viewports: [viewport], frames: [12], transition: 'intro' };
const digest = 'a'.repeat(64);
const manifestDigest = 'b'.repeat(64);

function box(name: string, x: number, y: number, width: number, height: number) {
	const quad: PreviewQuad = [
		[x, y],
		[x + width, y],
		[x + width, y + height],
		[x, y + height],
	];
	return { name, x, y, width, height, quad, clips: [] as PreviewQuad[], masked: false };
}

// Generated pixels and event records below exercise rejection logic only, never visual evidence.
test('visible pages require pixels in the component and known feature region', async (t) => {
	const raster = (background: string) => sharp({ create: { width: 520, height: 420, channels: 4, background } });
	const background = await raster('#202020').png().toBuffer();
	const icon = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#ff0000' } })
		.png()
		.toBuffer();
	const withIcon = (left: number) =>
		raster('#f3f6f4')
			.composite([{ input: icon, left, top: 160 }])
			.png()
			.toBuffer();
	const accepted = (png: Buffer, blank = background, alpha?: number) =>
		visiblePixels(
			png,
			blank,
			viewport,
			[box(spec.component, 50, 50, 420, 320), box('rewardIcon', 228, 154, 64, 64)],
			[
				{
					node: 'rewardIcon',
					rgb: [255, 0, 0],
					minimum: 512,
					stageAnchor: { x: 0, y: 0, width: 64, height: 64 },
				},
			],
			alpha,
		);
	t.false(await accepted(await raster('transparent').png().toBuffer()));
	t.false(await accepted(background));
	t.false(await accepted(await raster('#f3f6f4').png().toBuffer()));
	t.false(await accepted(await raster('#ff0000').png().toBuffer()));
	t.false(await accepted(icon));
	t.false(await accepted(await withIcon(0)));
	const pixels = await withIcon(240);
	t.false(await accepted(pixels, pixels));
	t.true(await accepted(pixels));
	t.false(await accepted(pixels, background, 0.75));
	t.true(await accepted(background, background, 0));
	t.false(await accepted(pixels, background, 0));
	t.false(await accepted(icon, icon, 0));
	t.false(await accepted(background, background, 0.75));
	const blended = await sharp(pixels).linear([0.75, 0.75, 0.75, 1], [8, 8, 8, 0]).png().toBuffer();
	t.true(await accepted(blended, background, 0.75));
	t.false(await accepted(await sharp(blended).negate({ alpha: false }).png().toBuffer(), background, 0.75));
	t.false(await accepted(blended));
});

for (const region of ['node', 'panel', 'clip'])
	test(`visible pixels exclude unrelated bounding-box corners of a rotated ${region}`, async (t) => {
		const panel = box('panel', 0, 0, 40, 40),
			feature = box('feature', 0, 0, 40, 40);
		const blank = await sharp({ create: { width: 40, height: 40, channels: 4, background: '#202020' } })
			.png()
			.toBuffer();
		const patch = (offset: number) =>
			sharp(blank)
				.composite([
					{
						input: { create: { width: 8, height: 8, channels: 4, background: '#ff0000' } },
						left: offset,
						top: offset,
					},
				])
				.png()
				.toBuffer();
		const diamond: PreviewQuad = [
			[20, 0],
			[0, 20],
			[20, 40],
			[40, 20],
		];
		if (region === 'clip') feature.clips.push(diamond);
		else (region === 'panel' ? panel : feature).quad = diamond;
		const check = async (offset: number) =>
			visiblePixels(
				await patch(offset),
				blank,
				[40, 40],
				[panel, feature],
				[{ node: 'feature', rgb: [255, 0, 0], minimum: 64 }],
			);
		t.true(await check(16));
		t.false(await check(0));
	});

test('only claimable takes a real click: predicate rejects interception and stale evidence', async (t) => {
	const { checkRewardState } = await example();
	const frames = pages.map((page, index) => ({
		mode: 'web-simulation',
		digest,
		manifestDigest,
		component: spec.component,
		viewport,
		page,
		transition: 'intro',
		frame: 12,
		nodes: [
			{
				name: 'claimButton',
				title: ['未达成', '领取奖励', '已领取'][index],
				visible: true,
				touchable: index === 1,
				grayed: index !== 1,
			},
			{ name: 'claimedMark', visible: index === 2 },
		],
		click: {
			target: 'claimButton',
			trusted: true,
			receivers: [index === 1 ? 'claimButton' : 'stage'],
			count: index === 1 ? 1 : 0,
		},
	}));
	const check = () => checkRewardState(frames, { digest, manifestDigest });
	t.notThrows(check);
	frames[1].digest = manifestDigest;
	t.throws(check);
	frames[1].digest = digest;
	frames[1].manifestDigest = digest;
	t.throws(check);
	frames[1].manifestDigest = manifestDigest;
	frames[1].click.trusted = false;
	t.throws(check);
	frames[1].click.trusted = true;
	frames[1].click.receivers = ['interceptor'];
	t.throws(check);
	frames[1].click.count = 0;
	t.throws(check, { message: /click counts/ });
});

test.serial('temporary reward candidates bind B and interceptor sources and package bytes', async (t) => {
	const { prepareRewardPreview } = await example();
	const plain = await prepareRewardPreview(false);
	const covered = await prepareRewardPreview(true);
	t.not(plain.digest, covered.digest);
	t.not(plain.manifestDigest, covered.manifestDigest);
	for (const input of [plain, covered]) {
		t.regex(input.digest, /^[a-f0-9]{64}$/);
		t.not(input.digest, input.manifestDigest);
		t.is(previewManifestDigest(input.assets), input.manifestDigest);
		t.deepEqual(
			input.assets.map(({ name }: { name: string }) => name),
			['Shared.fui', 'Main.fui', 'Shared_atlas0.png'],
		);
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-check-preview-'));
		t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
		const file = path.join(dir, 'Main.fui');
		await fs.writeFile(file, input.assets[1].bytes);
		const panel = (await new NodeIO().readBinary(file)).getRoot().getPackage('Main')!.getComponent('RewardPanel')!;
		t.deepEqual(
			panel
				.listControllers()[0]
				.listPages()
				.map((p) => p.getName()),
			['Locked', 'Claimable', 'Claimed'],
		);
		const intro = panel.listTransitions()[0];
		t.is(intro.getName(), 'intro');
		t.deepEqual([intro.getAutoPlay(), intro.getAutoPlayTimes(), intro.getAutoPlayDelay()], [true, 1, 0]);
		t.deepEqual(
			intro
				.listItems()
				.map((item) => [
					item.getActionType(),
					item.getDuration() / intro.getFps(),
					item.getStartValue(),
					item.getEndValue(),
					item.getRepeat(),
					item.getEaseType(),
					item.getTargetId(),
				]),
			[
				[4, Math.fround(0.4), ['0'], ['1'], 0, 5, ''],
				[0, Math.fround(0.4), ['0', '24'], ['0', '0'], 0, 5, ''],
			],
		);
		t.false(
			panel
				.getChild('claimButton')!
				.listGears()
				.some((gear) => gear.getTween()),
		);
		const calls: string[] = [];
		await inspectPanel(calls, { frame: 6, intro });
		t.deepEqual(calls, ['create', 'select:1', 'attach', 'play:1:0:0.2', 'pause:true']);
		const overlay = panel.getChild('interceptor');
		t.is(Boolean(overlay), input === covered);
		if (overlay) {
			if (!(overlay instanceof GGraph)) throw new Error('graph expected');
			t.true(overlay.getTouchable());
			t.is(overlay.getAlpha(), 0);
		}
	}
});

test('candidate/manifest mismatch, project scripts, page URLs and alias paths fail before browser use', async (t) => {
	const bytes = Buffer.from('FGUI');
	const assets = [{ name: 'Main.fui', bytes }];
	const input = { digest, assets, manifestDigest: previewManifestDigest(assets) };
	const host = { digest, manifestDigest: input.manifestDigest, viewports: [viewport] } as WebPreviewHost;
	for (const name of ['Main.fui', 'main.fui', '../Shared.fui', 'Main.js', 'https://other/Main.fui', 'Main.fui?x'])
		t.throws(() => previewManifestDigest([...assets, { name, bytes }]), { message: /asset/ });
	await t.throwsAsync(captureWeb({ ...input, digest: manifestDigest }, spec, host), { message: /digest/ });
	await t.throwsAsync(captureWeb(input, { ...spec, url: 'https://other' } as typeof spec, host), { message: /spec/ });
	await t.throwsAsync(captureWeb(input, { ...spec, viewports: [[10, 10]] }, host), { message: /viewport/ });
	for (const frames of [[-1], [0], [0, 6], [6, 6], [13], [12, 6], [0.5]])
		await t.throwsAsync(captureWeb(input, { ...spec, frames }, host), { message: /frame/ });
	for (const frames of [[6], [0, 6, 12]])
		await t.throwsAsync(captureWeb(input, { ...spec, frames }, host), { message: /unavailable/ });
	await t.throwsAsync(captureWeb(input, spec, host), { message: /unavailable/ });
	bytes[0]++;
	await t.throwsAsync(captureWeb(input, spec, host), { message: /digest/ });
	let observed = false;
	const untrusted = {
		...input,
		get assets() {
			observed = true;
			return assets;
		},
	};
	await t.throwsAsync(captureWeb(untrusted, spec, host), { message: /invalid input/ });
	t.false(observed);
});

test('host pins and offline request boundary: copied bytes only, no script from assets, cleanup on failure', async (t) => {
	const results = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-preview-route-'));
	t.teardown(() => fs.rm(results, { recursive: true, force: true }));
	const bytes = Buffer.from('FGUI');
	const assets = [{ name: 'Main.fui', bytes }];
	const input = { digest, assets, manifestDigest: previewManifestDigest(assets) };
	const pin = { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
	let closed = false,
		opened = false;
	const host: WebPreviewHost = {
		digest,
		manifestDigest: input.manifestDigest,
		viewports: [viewport],
		results,
		clickTarget: 'claimButton',
		features: () => [],
		laya: [pin],
		fairyGUI: pin,
		font: pin,
		browser: {
			version: () => 'not a browser',
			async newContext(options) {
				opened = true;
				t.deepEqual(options, {
					viewport: { width: 520, height: 420 },
					deviceScaleFactor: 1,
					offline: true,
					serviceWorkers: 'block',
				});
				return {
					async route(_, handler) {
						for (const [url, type, allowed] of [
							['https://preview.invalid/Main.fui', 'fetch', true],
							['https://preview.invalid/Main.fui', 'script', false],
							['https://other/', 'fetch', false],
						] as const) {
							let served = false;
							await handler({
								request: () => ({ method: () => 'GET', url: () => url, resourceType: () => type }),
								async abort() {
									t.false(allowed);
								},
								async fulfill({ body }) {
									served = true;
									t.is(body.toString(), 'FGUI');
								},
							});
							t.is(served, allowed);
						}
					},
					async newPage() {
						throw new Error('stop before page');
					},
					async close() {
						closed = true;
					},
				};
			},
		},
	};
	await t.throwsAsync(captureWeb(input, spec, { ...host, font: { ...pin, sha256: digest } }), {
		message: /pin mismatch/,
	});
	t.false(opened);
	const pending = captureWeb(input, spec, host);
	bytes.fill(0);
	await t.throwsAsync(pending, { message: /stop before page/ });
	t.true(closed);
});

// Exercise the actual page.evaluate callback only. No renderer, mouse or FrameEvidence is produced.
const selectors = ['package item', 'controller', 'page', 'transition'] as const;
async function inspectPanel(
	calls: string[],
	{
		fault,
		matches = 1,
		frame = 12,
		conflict,
		intro,
		staticPanel = false,
	}: {
		fault?: (typeof selectors)[number];
		matches?: number;
		frame?: number;
		conflict?: 'track' | 'autoplay' | 'gear' | 'drift' | 'panel scroll' | 'nested scroll' | 'action';
		intro?: Transition;
		staticPanel?: boolean;
	} = {},
) {
	const named = (kind: typeof fault, name: string) =>
		Array.from({ length: kind === fault ? matches : 1 }, (_, i) => ({ name, id: `${kind}-${i}` }));
	const items = named('package item', 'RewardPanel');
	const states = [{ name: 'Locked', id: 'locked' }, ...named('page', 'Claimable')];
	const controllers = named('controller', 'rewardState').map((identity) => ({
		...identity,
		pageCount: states.length,
		_actions: conflict === 'action' ? [{}] : [],
		getPageName: (index: number) => states[index].name,
		index: 0,
		get selectedIndex() {
			return this.index;
		},
		set selectedIndex(value: number) {
			calls.push(`select:${value}`);
			this.index = value;
		},
		get selectedPage() {
			return states[this.selectedIndex].name;
		},
		set selectedPage(name: string) {
			this.selectedIndex = Math.max(
				0,
				states.findIndex((state) => state.name === name),
			);
		},
	}));
	const duration = Math.fround(0.4);
	const value = ([x, y, percent]: unknown[]) => ({
		f1: x === '-' ? 0 : Number(x),
		f2: Number(y),
		b1: x !== '-',
		b2: y !== '-',
		b3: percent !== undefined,
	});
	const tracks = intro
		? intro.listItems().map((item) => ({
				type: item.getActionType(),
				targetId: item.getTargetId(),
				time: item.getTime() / intro.getFps(),
				tweenConfig: item.getTween() && {
					duration: item.getDuration() / intro.getFps(),
					easeType: item.getEaseType(),
					repeat: item.getRepeat(),
					yoyo: item.getYoyo(),
					path: item.getPath(),
					startValue: value(item.getStartValue()),
					endValue: value(item.getEndValue()),
				},
			}))
		: [0, conflict === 'track' ? 11 : 4].map((type) => ({
				type,
				targetId: '',
				time: 0,
				tweenConfig: {
					duration,
					easeType: 5,
					repeat: 0,
					yoyo: false,
					startValue: value(['0', '24']),
					endValue: value([type === 4 ? '1' : '0', '0']),
				},
			}));
	const transitions = named('transition', intro?.getName() ?? 'intro').map((identity) => ({
		...identity,
		totalDuration: duration,
		_autoPlay: intro?.getAutoPlay() ?? true,
		_autoPlayTimes: intro?.getAutoPlayTimes() ?? 1,
		_autoPlayDelay: intro?.getAutoPlayDelay() ?? 0,
		_items: tracks.map((track) => ({ ...track, tweener: { _elapsedTime: 0, _paused: false } })),
		setAutoPlay(value: boolean) {
			this._autoPlay = value;
		},
		play(done: (() => void) | undefined, times: number, delay: number, start: number) {
			calls.push(`play:${times}:${delay}:${start}`);
			for (const item of this._items) item.tweener._elapsedTime = start;
			done?.();
		},
		setPaused(value: boolean) {
			calls.push(`pause:${value}`);
			for (const item of this._items) item.tweener._paused = conflict === 'drift' ? false : value;
		},
	}));
	const sprite = {
		localToGlobal: ({ x, y }: { x: number; y: number }) => ({ x: 100 - y, y: 10 + x }),
		parent: {
			// Reverse masks are retained on GComponent even when Laya Sprite.mask is null.
			$owner: { mask: {} },
			getChildIndex: () => 1,
			scrollRect: { x: 0, y: 0, width: 80, height: 30 },
			localToGlobal: ({ x, y }: { x: number; y: number }) => ({ x, y }),
		},
	};
	const child = {
		name: 'claimButton',
		visible: true,
		onStage: true,
		internalVisible: true,
		internalVisible2: true,
		width: 100,
		height: 40,
		alpha: 1,
		touchable: true,
		displayObject: sprite,
		_gears: conflict === 'gear' ? [{ _tweenConfig: { tween: true } }] : [],
		scrollPane: conflict === 'nested scroll' ? {} : null,
		_transitions: conflict === 'autoplay' ? transitions : [],
		getTextField: () => ({
			width: 75,
			height: 22,
			internalVisible: true,
			internalVisible2: true,
			onStage: true,
			alpha: 1,
			displayObject: {
				textWidth: 68,
				textHeight: 21,
				overflow: 'visible',
				parent: {
					parent: sprite,
					localToGlobal: sprite.localToGlobal,
					scrollRect: { x: 0, y: 0, width: 100, height: 40 },
				},
				localToGlobal: ({ x, y }: { x: number; y: number }) => sprite.localToGlobal({ x: x + 10, y: y + 48 }),
			},
		}),
		onClick() {},
	};
	// GObject.internalVisible2 includes group visibility. A hidden group does not clear the member's local flag.
	const group = { internalVisible2: false };
	const children = [
		child,
		{
			...child,
			name: 'grouped',
			get internalVisible2(): boolean {
				return this.visible && group.internalVisible2;
			},
		},
		{ ...child, name: 'displayGearOff', internalVisible: false },
		{ ...child, name: 'detached', onStage: false },
	];
	const panel = {
		...child,
		controllers,
		_gears: [],
		scrollPane: conflict === 'panel scroll' ? {} : null,
		_transitions: staticPanel ? [] : transitions,
		x: 0,
		y: 0,
		setXY(x: number, y: number) {
			this.x = x;
			this.y = y;
		},
		numChildren: children.length,
		getChildAt: (i: number) => children[i],
		getController: () => controllers[0],
		getTransition: () => transitions[0],
	};
	const globals = {
		fgui: {
			GComponent: Object,
			GButton: Object,
			GTextField: class {},
			EaseType: { QuadOut: 5 },
			UIPackage: {
				getByName: () => ({ getItems: () => items }),
				createObject: () => {
					calls.push('create');
					return panel;
				},
			},
			GRoot: {
				inst: {
					addChild() {
						calls.push('attach');
					},
				},
			},
		},
		Laya: {
			Point: class {
				constructor(
					public x: number,
					public y: number,
				) {}
			},
			stage: {
				on(_event: string, _owner: unknown, handler: (event: { target: object }) => void) {
					handler({ target: { $owner: { name: 'leaf' }, parent: sprite } });
					handler({ target: { $owner: { name: child.name } } });
				},
			},
			Event: { CLICK: 'click' },
		},
		document: new EventTarget(),
		requestAnimationFrame: (cb: () => void) => cb(),
		click: undefined,
	};
	for (const key of Object.keys(globals))
		if (Object.hasOwn(globalThis, key)) throw new Error(`Unexpected global ${key}`);
	Object.assign(globalThis, globals);
	try {
		const sample = await showPanel({
			component: spec.component,
			viewport,
			page: pages[1],
			frame,
			transition: staticPanel ? undefined : 'intro',
			clickTarget: 'claimButton',
		});
		return { ...sample, receivers: (globalThis as unknown as { click: { receivers: string[] } }).click.receivers };
	} finally {
		for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
	}
}

test.serial('showPanel seeks the actual P2 converted intro without autoplay or an X channel', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-p2-preview-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = await createRewardPanelProject(dir),
		root = path.dirname(file);
	const io = new NodeIO();
	const project = await readProjectAsUam(io, file);
	const plan = compileIntent(project, rewardPanelRequest);
	t.deepEqual(plan.blockers, []);
	await writeProjectFromUam(io, applyUamTransaction(project, plan.operations), file);
	const files = new Map<string, string>();
	for (const relative of await fs.readdir(root, { recursive: true })) {
		const entry = path.join(root, relative);
		files.set(
			relative.split(path.sep).join('/'),
			(await fs.stat(entry)).isDirectory()
				? 'directory'
				: createHash('sha256')
						.update(await fs.readFile(entry))
						.digest('hex'),
		);
	}
	const { assets } = await convertWebPreview(file, files, ['Shared', 'Main'], '');
	const binary = path.join(dir, 'Main.fui');
	await fs.writeFile(binary, assets.find((asset) => asset.name === 'Main.fui')!.bytes);
	const panel = (await io.readBinary(binary)).getRoot().getPackage('Main')!.getComponent('RewardPanel')!;
	const [intro] = panel.listTransitions();
	const xy = intro.listItems().find((item) => item.getActionType() === 0)!;
	t.deepEqual([intro.getAutoPlay(), xy.getStartValue(), xy.getEndValue()], [false, ['-', '24'], ['-', '0']]);
	const calls: string[] = [];
	await inspectPanel(calls, { frame: 6, intro });
	t.deepEqual(calls, ['create', 'select:1', 'attach', 'play:1:0:0.2', 'pause:true']);
	for (const [start, end] of [
		['-', '0'],
		['0', '-'],
		['0', '1'],
		['1', '0'],
	]) {
		xy.setStartValue([start, '24']).setEndValue([end, '0']);
		await t.throwsAsync(inspectPanel([], { frame: 6, intro }), { message: /timeline/ });
	}
});

for (const kind of selectors)
	for (const matches of [0, 2])
		test.serial(`showPanel rejects ${matches ? 'duplicate' : 'missing'} ${kind} names before use`, async (t) => {
			const calls: string[] = [];
			await t.throwsAsync(inspectPanel(calls, { fault: kind, matches }), {
				message: new RegExp(`Ambiguous or missing ${kind}`),
			});
			t.deepEqual(calls, kind === 'package item' ? [] : ['create']);
		});

test.serial('showPanel uses group visibility, display membership and stage attachment', async (t) => {
	const calls: string[] = [];
	const { nodes } = await inspectPanel(calls);
	t.deepEqual(calls, ['create', 'select:1', 'attach', `play:1:0:${Math.fround(0.4)}`, 'pause:true']);
	t.deepEqual(
		nodes.map(({ name, visible }) => [name, visible]),
		[
			[spec.component, true],
			['claimButton', true],
			['grouped', false],
			['displayGearOff', false],
			['detached', false],
		],
	);
});

test.serial('showPanel serializes unset grayed as false', async (t) => {
	const { nodes } = await inspectPanel([]);
	t.is(JSON.parse(JSON.stringify(nodes))[1].grayed, false);
});

test.serial('showPanel seeks before paint, measures rotated corners, clips and the actual label', async (t) => {
	for (const frame of [0, 6, 12]) {
		const calls: string[] = [];
		const sample = await inspectPanel(calls, { frame });
		t.deepEqual(calls, [
			'create',
			'select:1',
			'attach',
			`play:1:0:${frame === 12 ? Math.fround(0.4) : frame / 30}`,
			'pause:true',
		]);
		t.deepEqual([sample.offsetX, sample.offsetY], [0, 0]);
		t.deepEqual(sample.nodes[1].quad, [
			[100, 10],
			[100, 110],
			[60, 110],
			[60, 10],
		]);
		t.deepEqual(sample.nodes[1].clips, [
			[
				[0, 0],
				[80, 0],
				[80, 30],
				[0, 30],
			],
		]);
		t.deepEqual([sample.x, sample.y], [80, 60]);
		t.deepEqual(sample.nodes[1].measurement, {
			width: 75,
			height: 22,
			textWidth: 68,
			textHeight: 21,
			overflow: 'visible',
			label: {
				quad: [
					[52, 20],
					[52, 95],
					[30, 95],
					[30, 20],
				],
				clips: [
					[
						[100, 10],
						[100, 110],
						[60, 110],
						[60, 10],
					],
					[
						[0, 0],
						[80, 0],
						[80, 30],
						[0, 30],
					],
				],
				masked: true,
			},
		});
	}
});

for (const conflict of ['track', 'drift'] as const)
	test.serial(`showPanel rejects uncontrolled ${conflict}`, async (t) => {
		await t.throwsAsync(inspectPanel([], { frame: 6, conflict }), { message: /timeline/i });
	});

test.serial('showPanel attaches a static subtree without playing a transition', async (t) => {
	const calls: string[] = [];
	await inspectPanel(calls, { frame: 0, staticPanel: true });
	t.deepEqual(calls, ['create', 'select:1', 'attach']);
});

for (const staticPanel of [true, false])
	for (const conflict of ['autoplay', 'gear', 'action', 'panel scroll', 'nested scroll'] as const)
		test.serial(
			`showPanel rejects ${staticPanel ? 'static' : 'intro'} ${conflict} before attachment`,
			async (t) => {
				const calls: string[] = [];
				await t.throwsAsync(inspectPanel(calls, { staticPanel, frame: 0, conflict }), { message: /timeline/i });
				t.deepEqual(calls, ['create']);
			},
		);

test('reward title pixels reject the opposite grayed state for each page', async (t) => {
	const { rewardFeatures } = await example();
	const raster = (background: string) => sharp({ create: { width: 40, height: 40, channels: 4, background } });
	const blank = await raster('#202020').png().toBuffer();
	const label = async (background: string) =>
		raster('#234567')
			.composite([
				{
					input: await sharp({ create: { width: 8, height: 8, channels: 4, background } })
						.png()
						.toBuffer(),
					left: 12,
					top: 12,
				},
			])
			.png()
			.toBuffer();
	const white = await label('#ffffff'),
		gray = await label('#aaaaaa');
	for (const [i, page] of pages.entries()) {
		const title = rewardFeatures(page).find(
			(item: { node: string; minimum: number }) => item.node === 'claimButton' && item.minimum === 20,
		);
		const button = box('claimButton', 0, 0, 40, 40);
		const accepted = (png: Buffer, label = box('title', 12, 12, 8, 8)) =>
			visiblePixels(
				png,
				blank,
				[40, 40],
				[
					{
						...button,
						measurement: { width: 8, height: 8, textWidth: 8, textHeight: 8, overflow: 'hidden', label },
					},
				],
				[title],
			);
		t.true(await accepted(i === 1 ? white : gray));
		t.false(await accepted(i === 1 ? gray : white));
		const matching = i === 1 ? white : gray;
		t.false(await accepted(matching, box('elsewhere', 24, 24, 8, 8)));
		t.false(await accepted(matching, { ...button, clips: [box('clip', 24, 24, 8, 8).quad] }));
		t.false(await visiblePixels(matching, blank, [40, 40], [button], [title]));
		t.false(await visiblePixels(blank, blank, [40, 40], [button], [title], 0));
	}
});

test.serial('showPanel flags reverse masks and routes nested sprite identity, not a same-name leaf', async (t) => {
	const { nodes, receivers } = await inspectPanel([]);
	t.deepEqual(receivers, ['claimButton', 'stage']);
	t.true(nodes[1].masked);
});

test('middle reward pixels need distinguishable measured-stage blending at the exposed anchor', async (t) => {
	const { rewardFeatures } = await example();
	const anchor = {
		node: 'background',
		rgb: [243, 246, 244] as [number, number, number],
		minimum: 512,
		stageAnchor: { x: 64, y: 76, width: 64, height: 16 },
	};
	const panel = box(spec.component, 50, 56, 420, 320);
	const nodes = [panel, box('background', 50, 56, 420, 320)];
	const raster = (background: string) => sharp({ create: { width: 520, height: 420, channels: 4, background } });
	const patch = async (background: string, top = 132, width = 64) =>
		raster('#202020')
			.composite([
				{
					input: await sharp({ create: { width, height: 16, channels: 4, background } })
						.png()
						.toBuffer(),
					left: 114,
					top,
				},
			])
			.png()
			.toBuffer();
	const blank = await raster('#202020').png().toBuffer();
	const accepted = (png: Buffer, alpha = 0.75, stage = blank) =>
		visiblePixels(png, stage, viewport, nodes, [anchor], alpha);
	// 75% of (243,246,244) over (32,32,32), rounded independently of the predicate.
	const middle = await patch('#bec1bf');
	t.true(await accepted(middle));
	// Exactly 32 columns have centers inside the first clip; moving it 0.2px excludes one more.
	for (const node of nodes) {
		node.clips = [box('clip', 146.4, 0, 320, 420).quad];
		t.true(await accepted(middle));
		node.clips = [box('clip', 146.6, 0, 320, 420).quad];
		t.false(await accepted(middle));
		node.clips = [];
	}
	t.false(await accepted(await patch('#f3f6f4', 126))); // terminal, 640 pixels still overlap the requested region
	t.false(await accepted(blank));
	t.false(await accepted(middle, 0.75, await raster('#808080').png().toBuffer()));
	t.false(await accepted(middle, 0.75, await raster('transparent').png().toBuffer()));
	t.false(await accepted(await patch('#bec1bf', 132, 31)));
	t.false(await accepted(await patch('#bec1bf', 164)));
	t.false(await accepted(await patch('#eff2f0'), 0.98));
	t.false(
		await visiblePixels(
			middle,
			blank,
			viewport,
			nodes,
			[{ node: 'background', rgb: anchor.rgb, minimum: 512 }],
			0.75,
		),
	);
	for (const page of pages)
		t.deepEqual(
			rewardFeatures(page).filter((item: { stageAnchor?: unknown }) => item.stageAnchor),
			[anchor],
		);
});
