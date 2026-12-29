import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GraphType, liftDocumentToUamProject, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { captureWeb, previewManifestDigest } from '@openfairygui/functions/node';
import { createRewardLayoutProject, redesignRewardPanel, publishRewardPreview } from '../reward-panel-layout/index.mjs';

const spec = {
	component: 'Main/RewardPanel',
	pages: ['Locked', 'Claimable', 'Claimed'].map((rewardState) => ({ rewardState })),
	viewports: [[520, 420]],
	transition: 'intro',
	frames: [12],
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
export function checkRewardState(frames, input) {
	assert.equal(frames.length, 3);
	const clickCounts = [],
		labels = [],
		markVisible = [];
	for (const [index, frame] of frames.entries()) {
		assert.equal(frame.mode, 'web-simulation');
		assert.equal(frame.digest, input.digest);
		assert.equal(frame.manifestDigest, input.manifestDigest);
		assert.equal(frame.component, spec.component);
		assert.deepEqual(frame.viewport, spec.viewports[0]);
		assert.deepEqual(frame.page, spec.pages[index]);
		assert.equal(frame.transition, spec.transition);
		assert.equal(frame.frame, spec.frames[0]);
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
	assert.deepEqual(clickCounts, [0, 1, 0], 'click counts');
	assert.deepEqual(frames[1].click.receivers, ['claimButton']);
}

export async function runRewardPreview(host) {
	const observations = [];
	for (const covered of [false, true]) {
		const input = await prepareRewardPreview(covered);
		const frames = await captureWeb(input, spec, {
			...host,
			digest: input.digest,
			manifestDigest: input.manifestDigest,
			viewports: spec.viewports,
			clickTarget: 'claimButton',
			features({ rewardState }) {
				const features = [
					{ node: 'rewardIcon', rgb: [255, 0, 0], minimum: 512 },
					{ node: 'claimButton', rgb: [255, 255, 255], minimum: 20 },
				];
				if (rewardState === 'Claimable')
					features.push({ node: 'claimButton', rgb: [20, 125, 100], minimum: 1024 });
				if (rewardState === 'Claimed') features.push({ node: 'claimedMark', rgb: [20, 125, 100], minimum: 10 });
				return features;
			},
		});
		if (covered) {
			assert.deepEqual(frames[1].click.receivers, ['interceptor']);
			assert.equal(frames[1].click.count, 0);
			assert.throws(() => checkRewardState(frames, input), /click counts/);
		} else checkRewardState(frames, input);
		observations.push({ covered, frames });
	}
	return observations;
}
