// Synthetic predicates and dispatch counters only. This never starts a renderer or produces visual evidence.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { FrameEvidence, PreviewNode, PreviewSpec } from '@openfairygui/functions/node';
import { bindPreview, type PreviewHost, type PreviewRecord } from '../src/node.js';

export const spec: PreviewSpec = { component: 'Bag/Panel', pages: [{}], viewports: [[32, 16]], frames: [0] };
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
export async function previewControl(mode: 'web' | 'unity' = 'web', blocked = false) {
	const blank = await sharp({ create: { width: 32, height: 16, channels: 4, background: '#202020' } })
		.png()
		.toBuffer();
	const png = await sharp(blank)
		.composite([
			{ input: { create: { width: 8, height: 8, channels: 4, background: '#ff0000' } }, left: 4, top: 4 },
		])
		.png()
		.toBuffer();
	const records: PreviewRecord[] = [];
	const captures: Parameters<PreviewHost['capture']>[0][] = [];
	const node: PreviewNode = {
		name: spec.component,
		x: 0,
		y: 0,
		width: 32,
		height: 16,
		order: 0,
		visible: true,
		grayed: false,
		touchable: true,
		alpha: 1,
		quad: [
			[0, 0],
			[32, 0],
			[32, 16],
			[0, 16],
		],
		masked: false,
		clips: [],
	};
	const ready = { runtime: true, fonts: true, glyphs: true, materials: true };
	const shared = { fairyGUI: 'b'.repeat(64), font: 'c'.repeat(64), pixelRatio: 1 as const };
	const runtime =
		mode === 'unity'
			? { ...shared, unity: 'fixture', probe: 'a'.repeat(64) }
			: { ...shared, laya: '3.3.10', chromium: 'fixture', scripts: ['a'.repeat(64)] };
	const host: PreviewHost = {
		mode,
		runtime,
		branch: '',
		packages: ['Bag'],
		authorized: () => true,
		async check() {
			return ready;
		},
		expect: () => ({
			features: [{ node: 'title', rgb: [255, 0, 0], minimum: 32 }],
			nodes: [{ name: 'title', text: 'Reward', visible: true }],
			click: { target: 'title', count: 1 },
		}),
		async capture(input) {
			captures.push(input);
			const frame: FrameEvidence = {
				captureId: input.captureId,
				mode: mode === 'unity' ? 'unity-target' : 'web-simulation',
				digest: input.digest,
				manifestDigest: input.manifestDigest,
				runtime,
				component: spec.component,
				viewport: [32, 16],
				page: {},
				frame: 0,
				offsetX: 0,
				offsetY: 0,
				nodes: [
					node,
					{
						...node,
						name: 'title',
						text: 'Reward',
						measurement: { textWidth: 30, textHeight: 12, width: 32, height: 16, overflow: 'hidden' },
					},
				],
				png: 'private/frame.png',
				pngDigest: hash(png),
				click: { target: 'title', trusted: true, count: 1, receivers: ['title'], x: 16, y: 8 },
			};
			if (blocked) {
				frame.click.count = 0;
				frame.click.receivers = ['overlay', 'private/receiver'];
			}
			records.push({
				captureId: input.captureId,
				frame: structuredClone(frame),
				png,
				background: blank,
				glyphs: true,
				materials: true,
			});
			return [structuredClone(frame)];
		},
		async read(id) {
			return records.find((r) => r.captureId === id)!;
		},
	};
	return { host, ready, records, captures, bind: () => bindPreview(spec, host) };
}

/** Synthetic predicates only, paired with actual temporary Main and Shared publication bytes. */
export async function rewardControl(mode: 'unity' | 'web' = 'unity') {
	const control = await previewControl(mode);
	const { host, records, captures } = control;
	const request: PreviewSpec = {
		component: 'Main/RewardPanel',
		pages: ['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState })),
		transition: 'intro',
		frames: [0, 6, 12],
		viewports: [[32, 20]],
	};
	host.packages = ['Shared', 'Main'];
	host.expect = ({ rewardState }) => ({
		features: [
			{ node: 'claimButton', rgb: [255, 0, 0], minimum: 512, stageAnchor: { x: 0, y: 0, width: 32, height: 16 } },
		],
		nodes: [{ name: 'claimButton', visible: true }],
		click: { target: 'claimButton', count: rewardState === 'Claimable' ? 1 : 0 },
	});
	const image = async (background: string) =>
		sharp({ create: { width: 32, height: 20, channels: 4, background: '#000000' } })
			.composite([{ input: { create: { width: 32, height: 16, channels: 4, background } }, left: 0, top: 0 }])
			.png()
			.toBuffer();
	const images = await Promise.all(['#000000', '#bf0000', '#ff0000'].map(image));
	const node: PreviewNode = {
		name: 'claimButton',
		x: 0,
		y: 0,
		width: 32,
		height: 20,
		visible: true,
		grayed: false,
		touchable: true,
		alpha: 1,
		order: 0,
		quad: [
			[0, 0],
			[32, 0],
			[32, 20],
			[0, 20],
		],
		masked: false,
		clips: [],
	};
	host.capture = async (input) => {
		captures.push(input);
		const frames: FrameEvidence[] = [];
		for (const [p, page] of request.pages.entries())
			for (const [i, frame] of request.frames.entries()) {
				const png = images[i];
				const item: FrameEvidence = {
					captureId: input.captureId,
					mode: mode === 'unity' ? 'unity-target' : 'web-simulation',
					digest: input.digest,
					manifestDigest: input.manifestDigest,
					runtime: host.runtime,
					component: request.component,
					viewport: request.viewports[0],
					page,
					frame,
					transition: 'intro',
					offsetX: 0,
					offsetY: [24, 6, 0][i],
					nodes: [
						{ ...node, name: request.component, alpha: [0, 0.75, 1][i] },
						{
							...node,
							title: ['未达成', '领取奖励', '已领取'][p],
							touchable: p === 1,
							grayed: p !== 1,
							measurement: {
								width: 32,
								height: 20,
								textWidth: 25,
								textHeight: 14,
								overflow: 'hidden',
								label: { quad: node.quad, clips: [], masked: false },
							},
						},
						{ ...node, name: 'claimedMark', visible: p === 2, touchable: false },
					],
					png: 'private/test',
					pngDigest: hash(png),
					click: {
						target: 'claimButton',
						trusted: true,
						x: 16,
						y: 10,
						count: Number(p === 1),
						receivers: [p === 1 ? 'claimButton' : 'stage'],
					},
				};
				frames.push(item);
				records.push({
					captureId: input.captureId,
					frame: structuredClone(item),
					png,
					background: images[0],
					glyphs: true,
					materials: true,
				});
			}
		return frames;
	};
	host.read = async (id, i) => records.filter((record) => record.captureId === id)[i];
	return { ...control, request, bind: () => bindPreview(request, host) };
}
