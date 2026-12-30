import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	GearType,
	GLoader,
	GTextField,
	Logger,
	ProjectType,
	readProjectAsUam,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamGearBinding, type UamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import sharp from 'sharp';
import { publishNode } from '../src/node.js';

const binding = {
	name: '',
	controllerName: 'phase',
	condition: '',
	positionsInPercent: false,
	tween: false,
	tweenDuration: 0.3,
	tweenDelay: 0,
	easeType: 5,
	customEasePath: '',
};
const pages = [
	['14', 'Lost'],
	['58', 'Idle'],
	['73', 'Won'],
];

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === 'main0001')
		?.resources.find((item) => item.id === 'result01');
	if (resource?.kind !== 'component') throw new Error('Missing result panel');
	return resource.component;
}

async function writeIcons(directory: string) {
	const colors = { base: '#ffffff', old: '#ffff00', won: '#00ff00', lost: '#ff0000', idle: '#0000ff' };
	const images = [];
	for (const [id, background] of Object.entries(colors)) {
		await sharp({ create: { width: 8, height: 8, channels: 4, background } })
			.png()
			.toFile(path.join(directory, `${id}.png`));
		images.push(`<image id="${id}" name="${id}.png" path="/"/>`);
	}
	return images.join('');
}

async function editAndPublish(
	t: ExecutionContext,
	displayNodeId: 'caption' | 'badge',
	type: GearType,
	before: UamGearBinding,
	after: UamGearBinding,
	beforeTag: string,
	afterTag: string,
) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-gear-values-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const xml = path.join(assets, 'Result.xml');
	await fs.mkdir(assets, { recursive: true });
	const images = displayNodeId === 'badge' ? await writeIcons(assets) : '';
	await fs.writeFile(project, '<projectDescription id="gearValues" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		`<packageDescription id="main0001"><resources><component id="result01" name="Result.xml" path="/" exported="true"/>${images}</resources></packageDescription>`,
	);
	// The two overrides run opposite to controller order, leaving the middle page for the default.
	await fs.writeFile(
		xml,
		`<component size="360,240">
  <controller name="visibility" pages="6,Off,9,On" selected="0"/>
  <controller name="phase" pages="14,Lost,58,Idle,73,Won" selected="0"/>
  <displayList>
    <text id="caption" name="title" xy="17,29" size="180,46" scale="1.25,0.75" fontSize="19" text="Result">
      <gearDisplay controller="visibility" pages="9"/>
    </text>
    <loader id="badge" name="icon" xy="232,41" size="32,32"${images ? ' url="ui://main0001base"' : ''}>
      <gearDisplay controller="visibility" pages="6"/>
    </loader>
  </displayList>
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	const expected = structuredClone(panel(source));
	t.deepEqual(
		expected.controllers.map((controller) => controller.name),
		['visibility', 'phase'],
	);
	t.deepEqual(
		expected.controllers[1]!.pages.map((page) => [page.id, page.name]),
		pages,
	);
	const owner = expected.displayList.find((node) => node.id === displayNodeId)!;
	t.deepEqual(
		owner.gears.map((gear) => gear.kind),
		['display'],
	);
	const selector = {
		packageId: 'main0001',
		componentResourceId: 'result01',
		displayNodeId,
		controllerName: 'phase',
		kind: before.kind,
	};
	owner.gears.push(structuredClone(before));
	const added = applyUamTransaction(source, [{ kind: 'addGear', selector, gear: before }]);
	t.deepEqual(panel(added), expected);
	await writeProjectFromUam(new NodeIO(), added, project);
	const original = await fs.readFile(xml, 'utf8');
	t.true(original.includes(beforeTag), original);
	const saved = await readProjectAsUam(new NodeIO(), project);
	t.deepEqual(panel(saved), expected);
	const expectedUpdate = structuredClone(after);
	const updated = applyUamTransaction(saved, [{ kind: 'updateGear', selector, gear: after }]);
	t.deepEqual(panel(saved), expected);
	owner.gears[1] = expectedUpdate;
	t.deepEqual(panel(updated), expected);
	await writeProjectFromUam(new NodeIO(), updated, project);
	t.is(await fs.readFile(xml, 'utf8'), original.replace(beforeTag, afterTag));
	const reopened = await readProjectAsUam(new NodeIO(), project);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(panel(reopened), expected);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(project);
	const sourcePanel = document.getRoot().getPackageById('main0001')!.getComponent('Result')!;
	const sourceOwner = sourcePanel.listChildren().find((child) => child.getId() === displayNodeId)!;
	const sourceGear = sourceOwner.listGears()[1]!;
	t.is(sourceGear.getGearType(), type);
	t.is(sourceGear.getController(), sourcePanel.getController('phase'));
	t.is(sourceGear.getPages(), '73,14');
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	const file = path.join(output, 'Main_fui.bytes');
	const decoded = await new NodeIO().readBinary(file, { strictReferences: true });
	const pkg = decoded.getRoot().getPackageById('main0001')!;
	const component = pkg.getComponent('Result')!;
	t.is(component.getId(), 'result01');
	const controllers = component.listControllers();
	t.deepEqual(
		controllers.map((controller) => controller.getName()),
		['visibility', 'phase'],
	);
	t.deepEqual(
		controllers[1]!.listPages().map((page) => [page.getId(), page.getName()]),
		pages,
	);
	const title = component.getChild('title');
	const icon = component.getChild('icon');
	if (!(title instanceof GTextField) || !(icon instanceof GLoader)) throw new Error('Missing text or icon slot');
	t.deepEqual(
		component.listChildren().map((child) => child.getId()),
		['caption', 'badge'],
	);
	t.is(title.getId(), 'caption');
	t.is(title.getText(), 'Result');
	t.is(title.getFontSize(), 19);
	t.deepEqual([title.getX(), title.getY(), title.getWidth(), title.getHeight()], [17, 29, 180, 46]);
	t.deepEqual([title.getScaleX(), title.getScaleY()], [1.25, 0.75]);
	t.is(icon.getId(), 'badge');
	t.is(icon.getUrl(), images ? 'ui://main0001base' : '');
	for (const [node, page] of [
		[title, '9'],
		[icon, '6'],
	] as const) {
		t.is(node.listGears().length, node.getId() === displayNodeId ? 2 : 1);
		const display = node.listGears()[0]!;
		t.is(display.getGearType(), GearType.Display);
		t.is(display.getController(), controllers[0]);
		t.is(display.getPages(), page);
	}
	const gear = (displayNodeId === 'caption' ? title : icon).listGears()[1]!;
	t.is(gear.getGearType(), type);
	t.is(gear.getController(), controllers[1]);
	t.is(gear.getPages(), '73,14');
	return { gear, file, pkg, output };
}

test('XY gear binds absolute and percentage positions to the same ordered pages', async (t) => {
	const absolute = {
		...binding,
		kind: 'xy' as const,
		defaultValue: { x: 39, y: -8 },
		states: [
			{ pageId: '73', value: { x: 27, y: 51 } },
			{ pageId: '14', value: { x: 119, y: 42 } },
		],
	};
	const moved = structuredClone(absolute);
	moved.states[0]!.value = { x: -16, y: 84 };
	const { gear: pixels } = await editAndPublish(
		t,
		'caption',
		GearType.XY,
		absolute,
		moved,
		'<gearXY controller="phase" pages="73,14" values="27,51|119,42" default="39,-8"/>',
		'<gearXY controller="phase" pages="73,14" values="-16,84|119,42" default="39,-8"/>',
	);
	t.false(pixels.getPositionsInPercent());
	t.is(pixels.getValues(), '-16,84|119,42');
	t.is(pixels.getDefaultValue(), '39,-8');

	const relative = {
		...binding,
		kind: 'xy' as const,
		positionsInPercent: true,
		defaultValue: { x: 11, y: 43, px: 0.5, py: 0.125 },
		states: [
			{ pageId: '73', value: { x: 83, y: 21, px: 0.25, py: 0.75 } },
			{ pageId: '14', value: { x: 41, y: 97, px: 0.375, py: 0.5 } },
		],
	};
	const shifted = structuredClone(relative);
	shifted.states[0]!.value = { x: -37, y: 65, px: 0.875, py: 0.625 };
	const { gear, file } = await editAndPublish(
		t,
		'caption',
		GearType.XY,
		relative,
		shifted,
		'<gearXY controller="phase" pages="73,14" values="83,21,0.25,0.75|41,97,0.375,0.5" default="11,43,0.5,0.125" positionsInPercent="true"/>',
		'<gearXY controller="phase" pages="73,14" values="-37,65,0.875,0.625|41,97,0.375,0.5" default="11,43,0.5,0.125" positionsInPercent="true"/>',
	);
	t.true(gear.getPositionsInPercent());
	t.is(gear.getValues(), '-37,65,0.875,0.625|41,97,0.375,0.5');
	t.is(gear.getDefaultValue(), '11,43,0.5,0.125');
	// The decoder joins percent records by position, so also check their actual page references on disk.
	const bytes = await fs.readFile(file);
	function pageRef(x: number, y: number, percent: boolean) {
		const pair = Buffer.alloc(8);
		const write = percent ? 'writeFloatBE' : 'writeInt32BE';
		pair[write](x, 0);
		pair[write](y, 4);
		const offset = bytes.indexOf(pair);
		t.true(offset >= 2);
		t.is(bytes.lastIndexOf(pair), offset);
		return bytes.readUInt16BE(offset - 2);
	}
	t.is(pageRef(0.875, 0.625, true), pageRef(-37, 65, false));
	t.is(pageRef(0.375, 0.5, true), pageRef(41, 97, false));
});

test('Size gear keeps distinct dimensions and nonuniform scales on both pages and the default', async (t) => {
	const before = {
		...binding,
		kind: 'size' as const,
		defaultValue: { width: 111, height: 37, scaleX: 1.5, scaleY: 0.5 },
		states: [
			{ pageId: '73', value: { width: 152, height: 61, scaleX: 0.75, scaleY: 1.5 } },
			{ pageId: '14', value: { width: 133, height: 49, scaleX: 0.5, scaleY: 1.25 } },
		],
	};
	const after = structuredClone(before);
	after.states[0]!.value = { width: 207, height: 83, scaleX: 1.75, scaleY: 0.25 };
	const { gear } = await editAndPublish(
		t,
		'caption',
		GearType.Size,
		before,
		after,
		'<gearSize controller="phase" pages="73,14" values="152,61,0.75,1.50|133,49,0.50,1.25" default="111,37,1.50,0.50"/>',
		'<gearSize controller="phase" pages="73,14" values="207,83,1.75,0.25|133,49,0.50,1.25" default="111,37,1.50,0.50"/>',
	);
	t.is(gear.getValues(), '207,83,1.75,0.25|133,49,0.5,1.25');
	t.is(gear.getDefaultValue(), '111,37,1.5,0.5');
});

test('FontSize gear changes the page font size without replacing the text scale', async (t) => {
	const before = {
		...binding,
		kind: 'fontSize' as const,
		defaultValue: { fontSize: 17 },
		states: [
			{ pageId: '73', value: { fontSize: 24 } },
			{ pageId: '14', value: { fontSize: 15 } },
		],
	};
	const after = structuredClone(before);
	after.states[0]!.value.fontSize = 31;
	const { gear } = await editAndPublish(
		t,
		'caption',
		GearType.FontSize,
		before,
		after,
		'<gearFontSize controller="phase" pages="73,14" values="24|15" default="17"/>',
		'<gearFontSize controller="phase" pages="73,14" values="31|15" default="17"/>',
	);
	t.is(gear.getValues(), '31|15');
	t.is(gear.getDefaultValue(), '17');
});

test('Icon gear keeps distinct loader page URLs and their published image pixels', async (t) => {
	const before = {
		...binding,
		kind: 'icon' as const,
		defaultValue: { icon: 'ui://main0001idle' },
		states: [
			{ pageId: '73', value: { icon: 'ui://main0001old' } },
			{ pageId: '14', value: { icon: 'ui://main0001lost' } },
		],
	};
	const after = structuredClone(before);
	after.states[0]!.value.icon = 'ui://main0001won';
	const { gear, pkg, output } = await editAndPublish(
		t,
		'badge',
		GearType.Icon,
		before,
		after,
		'<gearIcon controller="phase" pages="73,14" values="ui://main0001old|ui://main0001lost" default="ui://main0001idle"/>',
		'<gearIcon controller="phase" pages="73,14" values="ui://main0001won|ui://main0001lost" default="ui://main0001idle"/>',
	);
	t.deepEqual(gear.getPageValues(), { '73': 'ui://main0001won', '14': 'ui://main0001lost' });
	t.is(gear.getDefaultValue(), 'ui://main0001idle');
	t.deepEqual(
		pages.map(([id]) => gear.getPageValue(id)),
		['ui://main0001lost', 'ui://main0001idle', 'ui://main0001won'],
	);
	const sprites = pkg.listAtlases().flatMap((atlas) => atlas.listSprites());
	for (const [id, rgb] of Object.entries({ won: [0, 255, 0], lost: [255, 0, 0], idle: [0, 0, 255] })) {
		t.true(pkg.listImageResources().some((image) => image.getId() === id));
		const sprite = sprites.find((item) => item.getItemId() === id)!;
		const pixel = await sharp(path.join(output, `Main_${sprite.getAtlas()!.getFile()}`))
			.extract({ left: sprite.getRectX(), top: sprite.getRectY(), width: 1, height: 1 })
			.ensureAlpha()
			.raw()
			.toBuffer();
		t.deepEqual([...pixel], [...rgb, 255]);
	}
});
