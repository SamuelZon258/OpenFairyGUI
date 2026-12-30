import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GLoader, Logger, ProjectType, readProjectAsUam, Verbosity, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	applyUamTransaction,
	type UamLoaderNode,
	type UamLoaderProperties,
	type UamProject,
	validateUamReferences,
} from '@openfairygui/core/uam';
import test from 'ava';
import sharp from 'sharp';
import { publishNode } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'panel' };
const siblingTag = '<loader id="left" name="badge" xy="6,8" size="24,24" url="ui://main0001keep"/>';
const attachedTag = '<loader id="right" name="prize" xy="52,10" size="32,32" url="ui://main0001old" align="center"/>';

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === selector.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing Main/Panel');
	return resource.component;
}

test('Unity attaches a Loader and rebinds only its source through XML and native atlas sprites', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-loader-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const xml = path.join(assets, 'Panel.xml');
	const manifest = path.join(assets, 'package.xml');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="loaderTest" type="Unity" version="3.0"/>');
	// Only the two Loader URLs should pull these unexported images into the package.
	await fs.writeFile(
		manifest,
		`<packageDescription id="main0001"><resources>
  <component id="panel" name="Panel.xml" path="/" exported="true"/>
  <image id="keep" name="red.png" path="/"/>
  <image id="old" name="green.png" path="/"/>
  <image id="next" name="blue.png" path="/"/>
</resources></packageDescription>`,
	);
	for (const [name, background] of Object.entries({ red: '#ff0000', green: '#00ff00', blue: '#0000ff' })) {
		await sharp({ create: { width: 8, height: 8, channels: 4, background } })
			.png()
			.toFile(path.join(assets, `${name}.png`));
	}
	await fs.writeFile(xml, `<component size="100,50"><displayList>${siblingTag}</displayList></component>`);
	const source = await readProjectAsUam(new NodeIO(), file);
	t.is(source.projectType, ProjectType.Unity);
	t.deepEqual(validateUamReferences(source), []);
	const before = structuredClone(source);
	const original = panel(before);
	t.is(original.displayList.length, 1);
	const sibling = original.displayList[0];
	if (sibling?.kind !== 'loader') throw new Error('Expected the original Loader');
	t.is(sibling.id, 'left');
	t.is(sibling.url, 'ui://main0001keep');
	const properties: UamLoaderProperties = {
		url: 'ui://main0001old',
		fill: 0,
		shrinkOnly: false,
		autoSize: false,
		useResize: false,
		showErrorSign: false,
		align: 1,
		vAlign: 0,
		frame: 0,
		playing: true,
		color: '#FFFFFF',
		fillMethod: 0,
		fillOrigin: 0,
		fillClockwise: true,
		fillAmount: 100,
		clearOnPublish: false,
	};
	const prize: UamLoaderNode = {
		...sibling,
		...properties,
		kind: 'loader',
		id: 'right',
		name: 'prize',
		position: { x: 52, y: 10 },
		size: { width: 32, height: 32 },
	};
	const attached = applyUamTransaction(source, [
		{ kind: 'attachDisplayNode', selector, atIndex: 1, node: structuredClone(prize) },
	]);
	t.deepEqual(source, before);
	const expected = { ...original, displayList: [sibling, prize] };
	t.deepEqual(panel(attached), expected);
	t.deepEqual(validateUamReferences(attached), []);
	await writeProjectFromUam(new NodeIO(), attached, file);
	const createdXml = await fs.readFile(xml, 'utf8');
	t.deepEqual(createdXml.match(/<loader(?:3D)?\b[^>]*>/g), [siblingTag, attachedTag]);
	const packageBytes = await fs.readFile(manifest);
	const saved = await readProjectAsUam(new NodeIO(), file);
	t.deepEqual(panel(saved), expected);
	const snapshot = structuredClone(saved);
	const edited = applyUamTransaction(saved, [
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'right' },
			props: { loaderProperties: { ...properties, url: 'ui://main0001next' } },
		},
	]);
	t.deepEqual(saved, snapshot);
	const rebound = { ...original, displayList: [sibling, { ...prize, url: 'ui://main0001next' }] };
	t.deepEqual(panel(edited), rebound);
	t.deepEqual(validateUamReferences(edited), []);
	await writeProjectFromUam(new NodeIO(), edited, file);
	t.is(await fs.readFile(xml, 'utf8'), createdXml.replace('url="ui://main0001old"', 'url="ui://main0001next"'));
	t.deepEqual(await fs.readFile(manifest), packageBytes);
	const reopened = await readProjectAsUam(new NodeIO(), file);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(panel(reopened), rebound);
	t.deepEqual(validateUamReferences(reopened), []);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(file);
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual((await fs.readdir(output)).sort(), ['Main_atlas0.png', 'Main_fui.bytes']);
	const decoded = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const pkg = decoded.getRoot().getPackageById('main0001')!;
	const component = pkg.getComponent('Panel')!;
	t.is(component.getId(), 'panel');
	t.deepEqual(
		component.listChildren().map((child) => {
			if (!(child instanceof GLoader)) throw new Error(`Expected ordinary Loader: ${child.getId()}`);
			return [
				child.getId(),
				child.getName(),
				child.getUrl(),
				child.getX(),
				child.getY(),
				child.getWidth(),
				child.getHeight(),
				child.getAlign(),
			];
		}),
		[
			['left', 'badge', 'ui://main0001keep', 6, 8, 24, 24, 0],
			['right', 'prize', 'ui://main0001next', 52, 10, 32, 32, 1],
		],
	);
	t.deepEqual(
		pkg
			.listImageResources()
			.map((image) => image.getId())
			.sort(),
		['keep', 'next'],
	);
	t.deepEqual(
		pkg.listAtlases().map((atlas) => atlas.getFile()),
		['atlas0.png'],
	);
	const atlas = pkg.listAtlases()[0]!;
	const sprites = atlas.listSprites();
	t.deepEqual(sprites.map((sprite) => sprite.getItemId()).sort(), ['keep', 'next']);
	for (const [id, rgba] of Object.entries({ keep: [255, 0, 0, 255], next: [0, 0, 255, 255] })) {
		const sprite = sprites.find((item) => item.getItemId() === id)!;
		t.deepEqual([sprite.getRectWidth(), sprite.getRectHeight()], [8, 8]);
		const pixels = await sharp(path.join(output, `Main_${atlas.getFile()}`))
			.extract({ left: sprite.getRectX(), top: sprite.getRectY(), width: 8, height: 8 })
			.ensureAlpha()
			.raw()
			.toBuffer();
		t.deepEqual(pixels, Buffer.alloc(8 * 8 * 4, Buffer.from(rgba)), id);
	}
});
