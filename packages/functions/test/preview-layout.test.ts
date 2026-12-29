import test from 'ava';
import { diagnoseFrames, sampleFrames, type FrameEvidence, type PreviewNode, type PreviewQuad } from '../src/node.js';

test('quad out by frame', (t) => {
	t.deepEqual(sampleFrames(12, 30, [0, 0.2, 0.4]), [0, 6, 12]);
	t.deepEqual(sampleFrames(60, 24, [0, 0.1, 0.125, 2.5]), [0, 2, 3, 60]);
	for (const n of [NaN, Infinity, -1, 1.5]) t.throws(() => sampleFrames(n, 30, [0]));
	for (const n of [NaN, Infinity, -1, 0]) t.throws(() => sampleFrames(12, n, [0]));
	for (const n of [NaN, Infinity, -0.001, 0.401]) t.throws(() => sampleFrames(12, 30, [n]));
});

// Diagnostic inputs only, never visual or event evidence.
const box = (x: number, y: number, w: number, h: number): PreviewQuad => [
	[x, y],
	[x + w, y],
	[x + w, y + h],
	[x, y + h],
];
const node = (name: string, props: Partial<PreviewNode> = {}): PreviewNode => ({
	name,
	x: 10,
	y: 10,
	width: 80,
	height: 30,
	alpha: 1,
	visible: true,
	touchable: false,
	grayed: false,
	quad: box(10, 10, 80, 30),
	clips: [],
	order: 0,
	masked: false,
	...props,
});
const page = { rewardState: 'Claimable' };
const policy = { allowedClips: ['row'], targets: [{ node: 'action', page }] };
function fixture(): FrameEvidence {
	return {
		mode: 'web-simulation',
		digest: '',
		manifestDigest: '',
		runtime: { laya: '', scripts: [], fairyGUI: '', font: '', chromium: '', pixelRatio: 1 },
		component: 'Main/Panel',
		viewport: [520, 420],
		page,
		transition: 'intro',
		frame: 6,
		offsetX: 0,
		offsetY: 6,
		png: '',
		pngDigest: '',
		nodes: [
			node('Main/Panel', { alpha: 0.75 }),
			node('row', { clips: [box(10, 10, 80, 15)] }),
			node('body', { measurement: { width: 80, height: 30, textWidth: 83, textHeight: 22, overflow: 'hidden' } }),
			node('action', { touchable: true, order: 1 }),
			node('shadow', { order: 2 }),
			node('glass', { touchable: true, alpha: 0, order: 3 }),
		],
		click: { target: 'action', x: 50, y: 25, trusted: true, receivers: ['glass'], count: 0 },
	};
}

test('intentional clipping', (t) => {
	const frame = fixture();
	const before = structuredClone(frame);
	const issues = diagnoseFrames([frame], policy);
	t.deepEqual(
		issues.map((x) => x.code),
		['text_truncated', 'hit_blocked'],
	);
	t.deepEqual(
		issues.map((x) => x.node),
		['body', 'action'],
	);
	for (const issue of issues) {
		t.is(issue.severity, 'error');
		t.deepEqual(issue.page, page);
		t.is(issue.frame, 6);
		t.deepEqual(issue.viewport, [520, 420]);
		t.truthy(issue.observed);
		t.truthy(issue.expected);
	}
	t.deepEqual(frame, before);
	t.deepEqual(
		diagnoseFrames([frame], { ...policy, allowedClips: [] }).map((x) => x.code),
		['clipped', 'text_truncated', 'hit_blocked'],
	);
});

test('transformed clip polygons, viewport, local text metrics and unavailable mask geometry', (t) => {
	const frame = fixture();
	const diamond: PreviewQuad = [
		[50, 0],
		[100, 50],
		[50, 100],
		[0, 50],
	];
	frame.nodes = [
		frame.nodes[0],
		node('rotated', {
			quad: diamond,
			clips: [[diamond[3], diamond[2], diamond[1], diamond[0]]],
			measurement: { width: 120, height: 30, textWidth: 110, textHeight: 24, overflow: 'hidden' },
		}),
		node('cut', { quad: box(0, 0, 20, 20), clips: [diamond] }),
		node('edge', { quad: box(490, 395, 40, 30) }),
		node('mask', { masked: true }),
		node('hidden', { visible: false, clips: [diamond] }),
	];
	const issues = diagnoseFrames([frame], { allowedClips: [], targets: [] });
	t.deepEqual(
		issues.map((x) => [x.node, x.code]),
		[
			['cut', 'clipped'],
			['edge', 'clipped'],
			['mask', 'occlusion_unknown'],
		],
	);
	t.is(issues[2].severity, 'warning');
});

test('routing, not alpha, names or overlapping bounds, determines a blocked click', (t) => {
	const frame = fixture();
	frame.nodes[2].visible = false;
	frame.click.count = 1;
	t.is(diagnoseFrames([frame], { ...policy, allowedClips: ['row', 'action'] })[0].code, 'hit_blocked');
	frame.click.receivers = ['action'];
	t.deepEqual(diagnoseFrames([frame], policy), []);
	frame.nodes[5].alpha = 1;
	t.deepEqual(
		diagnoseFrames([frame], policy).map((x) => [x.code, x.severity]),
		[['occlusion_unknown', 'warning']],
	);
	frame.nodes[5].touchable = false;
	frame.click.trusted = false;
	t.is(diagnoseFrames([frame], policy)[0].code, 'hit_unverified');
	frame.page = { rewardState: 'Locked' };
	t.deepEqual(diagnoseFrames([frame], policy), []);
});

test('reward timeline predicate requires one bound ordered sequence and host-relative values', async (t) => {
	const { checkRewardTimeline } = await import(
		new URL('../../../examples/reward-preview/index.mjs', import.meta.url).href
	);
	const frames = [0, 6, 12].map((frame, i) => {
		const evidence = fixture();
		evidence.component = evidence.nodes[0].name = 'Main/RewardPanel';
		evidence.frame = frame;
		evidence.nodes[0].alpha = [0, 0.75001, 1][i];
		evidence.offsetY = [24, 5.99999, 0][i];
		return evidence;
	});
	const check = () => checkRewardTimeline(frames, { digest: '', manifestDigest: '' }, page, [520, 420]);
	t.notThrows(check);
	for (const bad of [
		{ offsetY: 56 },
		{ offsetY: 6.0011 },
		{ frame: 5 },
		{ digest: 'different' },
		{ manifestDigest: 'other' },
		{ runtime: { ...frames[0].runtime, font: 'different' } },
		{ viewport: [1040, 840] },
		{ page: { rewardState: 'Locked' } },
		{ click: { ...frames[0].click, trusted: false } },
	]) {
		const middle = frames[1];
		frames[1] = { ...middle, ...bad } as FrameEvidence;
		t.throws(check);
		frames[1] = middle;
	}
	frames[1].nodes[0].alpha = 0.7;
	t.throws(check);
	frames[1].nodes[0].alpha = 0.75;
	frames.pop();
	t.throws(check);
});

test('locally fitting button label has its own visible region and clipping exemption', (t) => {
	const frame = fixture();
	const button = box(10, 10, 100, 40);
	const label = { quad: box(15, 60, 75, 22), clips: [button], masked: false };
	frame.nodes = [
		frame.nodes[0],
		node('action', {
			quad: button,
			clips: [button],
			measurement: { width: 75, height: 22, textWidth: 68, textHeight: 21, overflow: 'visible', label },
		}),
	];
	const issues = () => diagnoseFrames([frame], { allowedClips: [], targets: [] });
	t.deepEqual(
		issues().map(({ code, node, observed }) => [code, node, observed]),
		[['clipped', 'action', { part: 'label', area: 0 }]],
	);
	t.deepEqual(diagnoseFrames([frame], { allowedClips: ['action'], targets: [] }), []);
	t.deepEqual(
		diagnoseFrames([frame], { ...policy, allowedClips: ['action'] }).map((i) => i.code),
		['hit_blocked'],
	);
	label.quad = box(15, 15, 75, 22);
	t.deepEqual(issues(), []);
	label.clips.push(box(15, 15, 50, 22));
	t.deepEqual(
		issues().map((i) => i.observed),
		[{ part: 'label', area: 1100 }],
	);
});
