import assert from 'node:assert/strict';
import path from 'node:path';
import { EaseType, liftDocumentToUamProject, readProjectAsUam, TransitionActionType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { stageAuthoring } from '@openfairygui/backend/node';
import { compileIntent } from '@openfairygui/functions';
import { publishNode } from '@openfairygui/functions/node';
import { snapshot } from './helpers.mjs';

function popup(project) {
	const main = project.packages.find((p) => p.id === 'main0001');
	const panels = main.resources.filter((r) => r.name === 'RewardPopup');
	assert.equal(panels.length, 1);
	assert.equal(panels[0].exported, true);
	const frame = main.resources.find((r) => r.id === 'frame');
	assert.equal(frame.image.scaleOption, 1);
	assert.deepEqual(frame.image.scale9Grid, [8, 6, 60, 50]);
	assert.equal(frame.image.tileGridIndice, 16);
	return panels[0].component;
}
function check(project, moved = false, edited = false) {
	const panel = popup(project);
	assert.deepEqual(panel.size, { width: 300, height: 200 });
	assert.deepEqual(
		panel.displayList.map((n) => n.name),
		['background', 'slot1', 'slot2', 'slot3', 'claimButton', 'claimedMark'],
	);
	const [background, a, b, c, button, mark] = panel.displayList;
	assert.equal(background.resource.resourceId, 'frame');
	assert.deepEqual(background.size, panel.size);
	assert.deepEqual(
		[a, b, c].map((s) => [s.resource.resourceId, s.position.x, s.position.y, s.size.width]),
		[
			['cell', 38, 22, 64],
			['cell', 118, 22, 64],
			['cell', 198, 22, 64],
		],
	);
	assert.equal(button.position.x, moved ? 97 : 80);
	assert.deepEqual(button.resource, { packageId: 'other001', resourceId: 'button' });
	const [controller] = panel.controllers;
	assert.equal(controller.name, 'rewardState');
	assert.equal(controller.selectedIndex, 0);
	const gear = (kind) => button.gears.find((g) => g.kind === kind && g.controllerName === controller.name);
	const display = mark.gears.find((g) => g.kind === 'display' && g.controllerName === controller.name);
	// Native Gear state only. This is not engine hit testing, playback, or pixel evidence.
	assert.deepEqual(
		controller.pages.map(({ name, id }) => {
			const value = (kind) => gear(kind).states.find((s) => s.pageId === id).value;
			assert.equal(value('color').outlineColor, '#225577');
			return [
				name,
				value('text').text,
				value('look').touchable,
				value('look').grayed,
				display.visibleOnPageIds.includes(id),
				value('color').color.toLowerCase(),
			];
		}),
		[
			['Locked', '未达成', false, true, false, '#eeeeee'],
			['Claimable', '领取奖励', true, false, false, '#eeeeee'],
			['Claimed', '已领取', false, true, true, edited ? '#888888' : '#eeeeee'],
		],
	);
	assert.deepEqual(
		panel.transitions.map((tr) => tr.name),
		['intro', 'outro'],
	);
	for (const [i, tr] of panel.transitions.entries()) {
		assert.equal(tr.items.length, 2);
		for (const item of tr.items) {
			assert.equal(item.time, 0);
			assert.equal(item.targetNodeId, '');
			assert.equal(item.tween, true);
			assert.equal(item.easeType, EaseType.QuadOut);
			assert(Math.abs(item.duration / tr.fps - 0.4) < 1e-6);
		}
		const ends = (type) => {
			const track = tr.items.find((it) => it.actionType === type);
			return [track.startValue, track.endValue];
		};
		assert.deepEqual(ends(TransitionActionType.Alpha), i ? [['1'], ['0']] : [['0'], ['1']]);
		assert.deepEqual(
			ends(TransitionActionType.XY),
			i
				? [
						['-', '0'],
						['-', '24'],
					]
				: [
						['-', '24'],
						['-', '0'],
					],
		);
	}
}
export async function rewardPopupSmoke({ createRewardPopup }, parent) {
	const { workspace, sourcePath, projectPath, request } = await createRewardPopup(parent);
	const io = new NodeIO();
	const stage = (file, intent) =>
		stageAuthoring(
			file,
			{ ...intent, mode: 'draft' },
			{
				allowedProjectRoots: [path.dirname(file)],
				privateRoot: path.join(workspace, 'next-' + path.basename(path.dirname(path.dirname(file)))),
				permissionId: 'popup-only',
			},
		);
	const replay = async (file, intent) => {
		const before = snapshot(path.dirname(file));
		const plan = compileIntent(await readProjectAsUam(io, file), intent);
		assert.deepEqual(plan.blockers, []);
		assert.deepEqual(plan.operations, []);
		const result = await stage(file, intent);
		assert.equal(result.status, 'unchanged', JSON.stringify(result.blockers));
		assert.deepEqual(snapshot(path.dirname(file)), before);
	};
	const original = snapshot(path.dirname(sourcePath));
	const created = snapshot(path.dirname(projectPath));
	assert.deepEqual(
		[...new Set([...Object.keys(created), ...Object.keys(original)])]
			.filter((k) => created[k] !== original[k])
			.sort(),
		['assets/Main/RewardPopup.xml', 'assets/Main/package.xml'],
	);
	check(await readProjectAsUam(io, projectPath));
	await replay(projectPath, request);
	const move = await stage(projectPath, {
		component: 'Main/RewardPopup',
		patch: [{ kind: 'set', target: 'claimButton', props: { position: { x: 97, y: 115 } } }],
	});
	assert.ok(move.projectPath, JSON.stringify(move.blockers));
	await replay(move.projectPath, request);
	const before = await readProjectAsUam(io, move.projectPath);
	check(before, true);
	const patch = {
		component: 'Main/RewardPopup',
		states: { rewardState: { Claimed: { 'claimButton.titleColor': '#888888' } } },
	};
	const update = await stage(move.projectPath, patch);
	assert.ok(update.projectPath, JSON.stringify(update.blockers));
	assert.deepEqual(
		update.plan.operations.map((op) => op.kind),
		['updateGear'],
	);
	const edited = await readProjectAsUam(io, update.projectPath);
	check(edited, true, true);
	const expected = popup(before);
	const id = expected.controllers[0].pages.find((p) => p.name === 'Claimed').id;
	expected.displayList
		.find((n) => n.name === 'claimButton')
		.gears.find((g) => g.kind === 'color')
		.states.find((s) => s.pageId === id).value.color = '#888888';
	assert.deepEqual(edited, before);
	const movedFiles = snapshot(path.dirname(move.projectPath)),
		editedFiles = snapshot(path.dirname(update.projectPath));
	assert.deepEqual(
		{ ...editedFiles, 'assets/Main/RewardPopup.xml': movedFiles['assets/Main/RewardPopup.xml'] },
		movedFiles,
	);
	await replay(update.projectPath, patch);
	const document = await io.readProject(update.projectPath);
	document.setLogger({ debug() {}, info() {}, warn: console.error, error: console.error });
	const output = path.join(workspace, 'native');
	await publishNode({ document, output, plugins: [], codeGeneration: false });
	const read = async (name) => liftDocumentToUamProject(await io.readBinary(path.join(output, `${name}_fui.bytes`)));
	check(await read('Main'), true, true);
	const shared = (await read('Common')).packages.find((p) => p.id === 'other001');
	assert.deepEqual(
		shared.resources.map((r) => [r.id, r.component.properties.extensionType]),
		[['button', 'Button']],
	);
	const title = shared.resources[0].component.displayList.find((node) => node.name === 'title');
	assert.equal(title.strokeColor, '#225577');
	assert.deepEqual(snapshot(path.dirname(projectPath)), created);
	assert.deepEqual(snapshot(path.dirname(sourcePath)), original);
	console.log(
		'[consumer] Reward popup: staged source/replay + native binary semantics; physical input and visual checks NOT RUN',
	);
}
