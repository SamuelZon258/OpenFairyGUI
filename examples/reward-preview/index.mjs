import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GraphType, liftDocumentToUamProject, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { captureWeb, diagnoseFrames, previewManifestDigest, sampleFrames } from '@openfairygui/functions/node';
import { createRewardLayoutProject, redesignRewardPanel, publishRewardPreview } from '../reward-panel-layout/index.mjs';

const spec = {
	component: 'Main/RewardPanel',
	pages: ['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState })),
	viewports: [
		[520, 420],
		[1040, 840],
	],
	transition: 'intro',
	frames: sampleFrames(12, 30, [0, 0.2, 0.4]),
};

// The source identity includes every file in this freshly generated, private example, not its Web binaries.
async function sourceDigest(directory) {
	const files = [];
	for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		assert(entry.isFile());
		const file = path.join(entry.parentPath, entry.name);
		files.push([
			path.relative(directory, file).split(path.sep).join('/'),
			createHash('sha256')
				.update(await readFile(file))
				.digest('hex'),
		]);
	}
	files.sort(([a], [b]) => (a < b ? -1 : 1));
	return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

async function addInterceptor(projectPath) {
	const io = new NodeIO();
	const document = await io.readProject(projectPath);
	const panel = document.getRoot().getPackage('Main').getComponent('RewardPanel');
	panel.addChild(
		document
			.createGGraph('interceptor')
			.setId('block')
			.setGraphType(GraphType.Rect)
			.setSize(200, 48)
			.setXY(110, 204)
			.setLineSize(0)
			.setAlpha(0)
			.setTouchable(true),
	);
	const project = liftDocumentToUamProject(document);
	for (const item of project.packages.find((pkg) => pkg.name === 'Shared').resources) {
		if (item.kind === 'image')
			item.sourceBytes = await readFile(path.join(path.dirname(projectPath), 'assets', 'Shared', item.fileName));
	}
	await writeProjectFromUam(io, project, projectPath);
}

export async function prepareRewardPreview(covered = false) {
	const work = await mkdtemp(path.join(tmpdir(), 'ofgui-preview-'));
	try {
		const project = await createRewardLayoutProject(work);
		await redesignRewardPanel(project);
		if (covered) await addInterceptor(project);
		const digest = await sourceDigest(path.dirname(project));
		const output = path.join(work, 'web');
		const { files } = await publishRewardPreview(project, output);
		assert.equal(await sourceDigest(path.dirname(project)), digest);
		const order = ['Shared.fui', 'Main.fui', 'Shared_atlas0.png'];
		assert.deepEqual(files.map((file) => path.relative(output, file.path)).sort(), [...order].sort());
		const assets = await Promise.all(
			order.map(async (name) => ({ name, bytes: await readFile(path.join(output, name)) })),
		);
		return { digest, manifestDigest: previewManifestDigest(assets), assets };
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}

// State and event assertions only. captureWeb independently decodes and checks the PNG before returning a frame.
export function checkRewardState(frames, input, viewport = spec.viewports[0], logicalFrame = 12) {
	assert.equal(frames.length, 3);
	const clickCounts = [],
		labels = [],
		markVisible = [];
	for (const [index, frame] of frames.entries()) {
		assert.equal(frame.mode, 'web-simulation');
		assert.equal(frame.digest, input.digest);
		assert.equal(frame.manifestDigest, input.manifestDigest);
		assert.equal(frame.component, spec.component);
		assert.deepEqual(frame.viewport, viewport);
		assert.deepEqual(frame.page, spec.pages[index]);
		assert.equal(frame.transition, spec.transition);
		assert.equal(frame.frame, logicalFrame);
		const button = frame.nodes.find((node) => node.name === 'claimButton');
		assert.equal(button.visible, true);
		assert.equal(button.touchable, index === 1);
		assert.equal(button.grayed, index !== 1);
		assert.equal(frame.click.target, button.name);
		assert.equal(frame.click.trusted, true);
		clickCounts.push(frame.click.count);
		labels.push(button.title);
		markVisible.push(frame.nodes.find((node) => node.name === 'claimedMark').visible);
	}
	assert.deepEqual(labels, ['未达成', '领取奖励', '已领取']);
	assert.deepEqual(markVisible, [false, false, true]);
	if (logicalFrame === 12) {
		assert.deepEqual(clickCounts, [0, 1, 0], 'click counts');
		assert.deepEqual(frames[1].click.receivers, ['claimButton']);
	}
}

// Capture stores unrounded values. Normalize only after checking each against the runtime tolerance.
export function checkRewardTimeline(frames, input, page, viewport) {
	assert.deepEqual(
		frames.map((item) => item.frame),
		[0, 6, 12],
	);
	const alpha = [],
		offsetY = [];
	function near(value, expected) {
		assert(
			Number.isFinite(value) && Math.abs(value - expected) <= 0.001,
			`Expected ${expected} ± 0.001, got ${value}`,
		);
		return Math.round(value * 100) / 100 || 0;
	}
	for (const [index, item] of frames.entries()) {
		assert.equal(item.mode, 'web-simulation');
		assert.equal(item.digest, input.digest);
		assert.equal(item.manifestDigest, input.manifestDigest);
		assert.deepEqual(item.runtime, frames[0].runtime);
		assert.equal(item.component, spec.component);
		assert.equal(item.transition, spec.transition);
		assert.deepEqual(item.viewport, viewport);
		assert.deepEqual(item.page, page);
		assert.equal(item.click.trusted, true);
		assert.equal(item.nodes[0].name, item.component);
		assert.equal(item.nodes[0].visible, true);
		near(item.offsetX, 0);
		alpha.push(near(item.nodes[0].alpha, [0, 0.75, 1][index]));
		offsetY.push(near(item.offsetY, [24, 6, 0][index]));
	}
	assert.deepEqual(alpha, [0, 0.75, 1]);
	assert.deepEqual(offsetY, [24, 6, 0]);
}

function checkCapture(frames, input, covered) {
	let index = 0;
	for (const viewport of spec.viewports) {
		const sequences = spec.pages.map((page) => {
			const sequence = frames.slice(index, index + spec.frames.length);
			index += spec.frames.length;
			checkRewardTimeline(sequence, input, page, viewport);
			return sequence;
		});
		for (const [i, frame] of spec.frames.entries()) {
			const states = sequences.map((sequence) => sequence[i]);
			if (covered && frame === 12) {
				assert.deepEqual(states[1].click.receivers, ['interceptor']);
				assert.equal(states[1].click.count, 0);
				assert.throws(() => checkRewardState(states, input, viewport, frame), /click counts/);
			} else checkRewardState(states, input, viewport, frame);
		}
	}
	assert.equal(frames.length, index);
	const issues = diagnoseFrames(frames, {
		allowedClips: [],
		targets: [{ node: 'claimButton', page: { rewardState: 'Claimable' }, frame: 12 }],
	});
	assert.deepEqual(
		issues.filter((issue) => issue.severity === 'error').map((issue) => issue.code),
		covered ? ['hit_blocked', 'hit_blocked'] : [],
	);
	return issues;
}

export function rewardFeatures({ rewardState }) {
	const features = [
		// The first solid graph is exposed between the title (ends at y=64) and icon (starts at y=104).
		{
			node: 'background',
			rgb: [243, 246, 244],
			minimum: 512,
			stageAnchor: { x: 64, y: 76, width: 64, height: 16 },
		},
		{ node: 'rewardIcon', rgb: [255, 0, 0], minimum: 512 },
		// This fixture has no disabled controller: Layabox GTextField applies #AAAAAA when grayed.
		{
			node: 'claimButton',
			part: 'label',
			rgb: rewardState === 'Claimable' ? [255, 255, 255] : [170, 170, 170],
			minimum: 20,
		},
	];
	if (rewardState === 'Claimable') features.push({ node: 'claimButton', rgb: [20, 125, 100], minimum: 1024 });
	if (rewardState === 'Claimed') features.push({ node: 'claimedMark', rgb: [20, 125, 100], minimum: 10 });
	return features;
}

export async function runRewardPreview(host) {
	const observations = [];
	for (const covered of [false, true]) {
		const input = await prepareRewardPreview(covered);
		const captureHost = {
			...host,
			digest: input.digest,
			manifestDigest: input.manifestDigest,
			viewports: spec.viewports,
			clickTarget: 'claimButton',
			features: rewardFeatures,
		};
		for (let run = 1; run <= 2; run++) {
			const frames = await captureWeb(input, spec, captureHost);
			const issues = checkCapture(frames, input, covered);
			observations.push({ covered, run, frames, issues });
		}
	}
	return observations;
}
