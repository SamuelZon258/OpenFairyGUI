import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GearType, GTextField, ProjectType, readProjectAsUam, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamGearBinding, type UamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import { publishNode } from '../src/node.js';

const binding = { name: '', controllerName: 'rewardState' };
const valueBinding = {
	...binding,
	condition: '',
	positionsInPercent: false,
	tween: false,
	tweenDuration: 0.3,
	tweenDelay: 0,
	easeType: 5,
	customEasePath: '',
};
const pages: [string, string][] = [
	['41', 'Locked'],
	['8', 'Claimable'],
	['23', 'Claimed'],
];

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === 'main0001')
		?.resources.find((item) => item.id === 'reward01');
	if (resource?.kind !== 'component') throw new Error('Missing reward panel');
	return resource.component;
}

async function editAndPublishGear(
	t: ExecutionContext,
	displayNodeId: string,
	before: UamGearBinding,
	after: UamGearBinding,
	beforeTag: string,
	afterTag: string,
) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-gears-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const pkg = path.join(dir, 'assets/Main');
	const xml = path.join(pkg, 'RewardPanel.xml');
	await fs.mkdir(pkg, { recursive: true });
	await fs.writeFile(project, '<projectDescription id="gearTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(pkg, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="reward01" name="RewardPanel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	// The target is controller 1, not the encoder's index-zero fallback. Page IDs are not indexes.
	await fs.writeFile(
		xml,
		`<component size="360,240">
  <controller name="other" pages="1,Off,2,On" selected="0"/>
  <controller name="rewardState" pages="41,Locked,8,Claimable,23,Claimed" selected="0"/>
  <displayList>
    <text id="caption" name="title" xy="18,21" size="200,32" text="Base" strokeColor="#333333" strokeSize="2"/>
    <graph id="button" name="claimButton" xy="33,124" size="180,44" type="rect"/>
    <text id="mark" name="claimedMark" xy="240,124" size="80,44" text="Claimed"/>
    <text id="keep" name="note" xy="20,80" size="100,30" text="Unchanged"><gearDisplay controller="other" pages="2"/></text>
  </displayList>
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	const initial = panel(source);
	t.deepEqual(
		initial.controllers.map((c) => c.name),
		['other', 'rewardState'],
	);
	t.deepEqual(
		initial.controllers[1]!.pages.map((p) => [p.id, p.name]),
		pages,
	);
	t.is(initial.controllers[1]!.selectedIndex, 0);
	t.is(initial.controllers[1]!.homePageType, 'default');
	const selector = {
		packageId: 'main0001',
		componentResourceId: 'reward01',
		displayNodeId,
		kind: before.kind,
		controllerName: 'rewardState',
	};
	const expected = structuredClone(initial);
	const owner = expected.displayList.find((node) => node.id === displayNodeId)!;
	t.deepEqual(owner.gears, []);
	owner.gears = [structuredClone(before)];
	const added = applyUamTransaction(source, [{ kind: 'addGear', selector, gear: before }]);
	t.deepEqual(panel(added), expected);
	await writeProjectFromUam(new NodeIO(), added, project);
	const original = await fs.readFile(xml, 'utf8');
	const projectBytes = await fs.readFile(project);
	const packageBytes = await fs.readFile(path.join(pkg, 'package.xml'));
	t.true(original.includes(beforeTag), original);
	const saved = await readProjectAsUam(new NodeIO(), project);
	t.deepEqual(panel(saved), expected);
	const previous = structuredClone(saved);
	owner.gears = [structuredClone(after)];
	const updated = applyUamTransaction(saved, [{ kind: 'updateGear', selector, gear: after }]);
	t.deepEqual(saved, previous);
	t.deepEqual(panel(updated), expected);
	await writeProjectFromUam(new NodeIO(), updated, project);
	t.is(await fs.readFile(xml, 'utf8'), original.replace(beforeTag, afterTag));
	t.deepEqual(await fs.readFile(project), projectBytes);
	t.deepEqual(await fs.readFile(path.join(pkg, 'package.xml')), packageBytes);
	t.deepEqual(panel(await readProjectAsUam(new NodeIO(), project)), expected);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(project);
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const file = path.join(output, 'Main_fui.bytes');
	const decoded = await new NodeIO().readBinary(file, { strictReferences: true });
	const component = decoded.getRoot().getPackageById('main0001')!.getComponent('RewardPanel')!;
	t.is(component.getId(), 'reward01');
	t.deepEqual(
		component.listControllers().map((c) => c.getName()),
		['other', 'rewardState'],
	);
	const state = component.listControllers()[1]!;
	t.deepEqual(
		state.listPages().map((p) => [p.getId(), p.getName()]),
		pages,
	);
	t.is(state.getSelectedIndex(), 0);
	t.is(state.getHomePageType(), 'default');
	t.deepEqual(
		component.listChildren().map((child) => [child.getId(), child.listGears().length]),
		[
			['caption', Number(displayNodeId === 'caption')],
			['button', Number(displayNodeId === 'button')],
			['mark', Number(displayNodeId === 'mark')],
			['keep', 1],
		],
	);
	const title = component.getChild('title');
	if (!(title instanceof GTextField)) throw new Error('Missing title');
	t.is(title.getText(), 'Base');
	t.is(title.getStrokeColor(), '#333333');
	t.is(title.getStrokeSize(), 2);
	const note = component.getChild('note');
	if (!(note instanceof GTextField)) throw new Error('Missing sibling text');
	t.is(note.getText(), 'Unchanged');
	const other = note.listGears()[0]!;
	t.is(other.getController(), component.listControllers()[0]);
	t.is(other.getGearType(), GearType.Display);
	t.is(other.getPages(), '2');
	const gear = component
		.listChildren()
		.find((child) => child.getId() === displayNodeId)!
		.listGears()[0]!;
	t.is(gear.getController(), state);
	t.false(gear.getTween());
	return { gear, file };
}

test('Text gear distinguishes an empty page title from the default', async (t) => {
	const before = {
		...valueBinding,
		kind: 'text' as const,
		defaultValue: { text: '未达成' },
		states: [
			{ pageId: '8', value: { text: '领取奖励' } },
			{ pageId: '23', value: { text: '已领取' } },
		],
	};
	const after = structuredClone(before);
	after.states[0]!.value.text = '';
	const { gear, file } = await editAndPublishGear(
		t,
		'caption',
		before,
		after,
		'<gearText controller="rewardState" pages="8,23" values="领取奖励|已领取" default="未达成"/>',
		'<gearText controller="rewardState" pages="8,23" values="|已领取" default="未达成"/>',
	);
	t.is(gear.getGearType(), GearType.Text);
	t.is(gear.getPages(), '8,23');
	t.deepEqual(gear.getPageValues(), { '8': '', '23': '已领取' });
	t.is(gear.getDefaultValue(), '未达成');
	t.deepEqual(
		pages.map(([id]) => gear.getPageValue(id)),
		['未达成', '', '已领取'],
	);
	// The decoder normalizes a null status string to ''. Check the first status on disk too.
	const bytes = await fs.readFile(file);
	t.is(bytes[8], 0); // uncompressed package
	function block(table: number, index: number) {
		const width = bytes[table + 1] === 1 ? 2 : 4;
		return table + bytes.readUIntBE(table + 2 + index * width, width);
	}
	const name = 9 + 2 + bytes.readUInt16BE(9); // skip package ID
	const items = block(name + 2 + bytes.readUInt16BE(name) + 20, 1);
	t.is(bytes.readUInt16BE(items), 1);
	const item = items + 2 + 4; // count, item length
	t.is(bytes[item], 3); // Component
	const component = item + 1 + 8 + 1 + 8 + 1 + 4; // type, four refs, exported, size, extension, length
	const children = block(component, 2);
	t.is(bytes.readUInt16BE(children), 4);
	const gears = block(children + 2 + 2, 2); // first child (caption) after count and length
	t.is(bytes.readUInt16BE(gears), 1);
	const text = gears + 2 + 2;
	t.is(bytes[text], 6);
	t.is(bytes.readUInt16BE(text + 1), 1); // rewardState
	t.is(bytes.readUInt16BE(text + 3), 2); // two overrides
	t.is(bytes.readUInt16BE(text + 7), 65533); // after first page ID: empty, not null (65534)
});

test('Display gear restricts the mark to the Claimed page', async (t) => {
	const display = { ...binding, kind: 'display' as const };
	const { gear } = await editAndPublishGear(
		t,
		'mark',
		{ ...display, visibleOnPageIds: ['8', '23'] },
		{ ...display, visibleOnPageIds: ['23'] },
		'<gearDisplay controller="rewardState" pages="8,23"/>',
		'<gearDisplay controller="rewardState" pages="23"/>',
	);
	t.is(gear.getGearType(), GearType.Display);
	t.is(gear.getPages(), '23');
	t.is(gear.getDefaultValue(), null);
});

test('Look gear preserves alpha, rotation and touchability when grayed', async (t) => {
	const before = {
		...valueBinding,
		kind: 'look' as const,
		defaultValue: { alpha: 0.75, rotation: 7, grayed: false, touchable: false },
		states: [
			{ pageId: '41', value: { alpha: 0.5, rotation: -15, grayed: true, touchable: false } },
			{ pageId: '8', value: { alpha: 1, rotation: 0, grayed: false, touchable: true } },
			{ pageId: '23', value: { alpha: 0.25, rotation: 30, grayed: false, touchable: true } },
		],
	};
	const after = structuredClone(before);
	after.states[2]!.value.grayed = true;
	const { gear } = await editAndPublishGear(
		t,
		'button',
		before,
		after,
		'<gearLook controller="rewardState" pages="41,8,23" values="0.5,-15,1,0|1,0,0|0.25,30,0" default="0.75,7,0,0"/>',
		'<gearLook controller="rewardState" pages="41,8,23" values="0.5,-15,1,0|1,0,0|0.25,30,1" default="0.75,7,0,0"/>',
	);
	t.is(gear.getGearType(), GearType.Look);
	t.is(gear.getPages(), '41,8,23');
	t.is(gear.getValues(), '0.5,-15,true,false|1,0,false,true|0.25,30,true,true');
	t.is(gear.getDefaultValue(), '0.75,7,false,false');
});

test('Color gear changes one fill without losing its outline', async (t) => {
	const before = {
		...valueBinding,
		kind: 'color' as const,
		defaultValue: { color: '#ffffff', outlineColor: '#123abc' },
		states: [
			{ pageId: '41', value: { color: '#aa3344', outlineColor: '#778899' } },
			{ pageId: '8', value: { color: '#45abcd', outlineColor: '#654321' } },
			{ pageId: '23', value: { color: '#bbccdd', outlineColor: '#ffee44' } },
		],
	};
	const after = structuredClone(before);
	after.states[2]!.value.color = '#888888';
	const { gear } = await editAndPublishGear(
		t,
		'caption',
		before,
		after,
		'<gearColor controller="rewardState" pages="41,8,23" values="#aa3344,#778899|#45abcd,#654321|#bbccdd,#ffee44" default="#ffffff,#123abc"/>',
		'<gearColor controller="rewardState" pages="41,8,23" values="#aa3344,#778899|#45abcd,#654321|#888888,#ffee44" default="#ffffff,#123abc"/>',
	);
	t.is(gear.getGearType(), GearType.Color);
	t.is(gear.getPages(), '41,8,23');
	t.is(gear.getValues(), '#AA3344,#778899|#45ABCD,#654321|#888888,#FFEE44');
	t.is(gear.getDefaultValue(), '#FFFFFF,#123ABC');
});
