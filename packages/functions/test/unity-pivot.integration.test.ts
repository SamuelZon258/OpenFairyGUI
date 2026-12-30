import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GTextField, Logger, ProjectType, readProjectAsUam, Verbosity, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamProject } from '@openfairygui/core/uam';
import test from 'ava';
import { XMLParser } from 'fast-xml-parser';
import { publishNode } from '../src/node.js';

const panel = { packageId: 'main0001', componentResourceId: 'panel001' };

function displayList(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === panel.packageId)
		?.resources.find((item) => item.id === panel.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing panel');
	return resource.component.displayList;
}

test('Unity native publish keeps pivot coordinates independent of anchor-only edits on existing text nodes', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-pivot-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const pkg = path.join(dir, 'assets/Main');
	const xml = path.join(pkg, 'Panel.xml');
	await fs.mkdir(pkg, { recursive: true });
	await fs.writeFile(project, '<projectDescription id="pivotTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(pkg, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel001" name="Panel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(
		xml,
		`<component size="320,240">
  <displayList>
    <text id="disable" xy="20,30" size="100,24" pivot="0.25,0.75" anchor="true" text="First"/>
    <text id="enable" xy="25,70" size="100,24" pivot="0.25,0.75" text="Second"/>
    <text id="adjust" xy="30,110" size="100,24" pivot="0.125,0.625" anchor="true" text="Third"/>
    <text id="keep" xy="35,150" size="100,24" pivot="0.375,0.875" text="Fourth"/>
  </displayList>
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	t.deepEqual(
		displayList(source).map((node) => [node.id, node.kind, node.pivot, node.pivotAsAnchor]),
		[
			['disable', 'text', { x: 0.25, y: 0.75 }, true],
			['enable', 'text', { x: 0.25, y: 0.75 }, false],
			['adjust', 'text', { x: 0.125, y: 0.625 }, true],
			['keep', 'text', { x: 0.375, y: 0.875 }, false],
		],
	);
	const before = structuredClone(source);
	const expected = structuredClone(displayList(source));
	expected[0]!.pivotAsAnchor = false;
	expected[1]!.pivotAsAnchor = true;
	expected[2]!.pivot = { x: 0.5, y: 0.25 };
	const updated = applyUamTransaction(source, [
		{
			kind: 'setDisplayNodeProps',
			selector: { ...panel, displayNodeId: 'disable' },
			props: { pivotAsAnchor: false },
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...panel, displayNodeId: 'enable' },
			props: { pivotAsAnchor: true },
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...panel, displayNodeId: 'adjust' },
			props: { pivot: { x: 0.5, y: 0.25 } },
		},
	]);
	t.deepEqual(source, before);
	t.deepEqual(displayList(updated), expected);

	await writeProjectFromUam(new NodeIO(), updated, project);
	const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
	const tags: Record<string, string>[] = parser.parse(await fs.readFile(xml, 'utf8')).component.displayList.text;
	t.deepEqual(
		tags.map((tag) => [tag.id, tag.xy, tag.pivot, tag.anchor]),
		[
			['disable', '20,30', '0.25,0.75', undefined],
			['enable', '25,70', '0.25,0.75', 'true'],
			['adjust', '30,110', '0.5,0.25', 'true'],
			['keep', '35,150', '0.375,0.875', undefined],
		],
	);
	const reopened = await readProjectAsUam(new NodeIO(), project);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(displayList(reopened), expected);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(project);
	t.is(document.getRoot().getProjectType(), ProjectType.Unity);
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const component = binary.getRoot().getPackageById(panel.packageId)!.getComponent('Panel')!;
	t.is(component.getId(), panel.componentResourceId);
	t.deepEqual(
		component.listChildren().map((child) => {
			if (!(child instanceof GTextField)) throw new Error('Expected text node');
			return [
				child.getId(),
				child.getText(),
				child.getX(),
				child.getY(),
				child.getPivotX(),
				child.getPivotY(),
				child.getPivotAsAnchor(),
			];
		}),
		[
			['disable', 'First', 20, 30, 0.25, 0.75, false],
			['enable', 'Second', 25, 70, 0.25, 0.75, true],
			['adjust', 'Third', 30, 110, 0.5, 0.25, true],
			['keep', 'Fourth', 35, 150, 0.375, 0.875, false],
		],
	);
});
