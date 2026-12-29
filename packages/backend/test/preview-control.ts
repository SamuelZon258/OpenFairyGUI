// Synthetic predicates and dispatch counters only. This never starts a renderer or produces visual evidence.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { FrameEvidence, PreviewNode, PreviewSpec } from '@openfairygui/functions/node';
import { bindPreview, type PreviewHost, type PreviewRecord } from '../src/node.js';

export const spec: PreviewSpec = { component: 'Bag/Panel', pages: [{}], viewports: [[32, 16]], frames: [0] };
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
export async function previewControl(mode: 'web' | 'unity' = 'web') {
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
