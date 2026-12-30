import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	Logger,
	ProjectType,
	readProjectAsUam,
	RelationType,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	applyUamTransaction,
	type UamProject,
	type UamTransactionOperation,
	validateTransactionSupport,
	validateUamReferences,
} from '@openfairygui/core/uam';
import test from 'ava';
import { publishNode } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'panel' };

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === selector.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing Main/Panel');
	return resource.component;
}

test('Unity removes one relation target by replacing the owner snapshot and keeps other percent flags through native publish', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-relation-remove-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const xml = path.join(assets, 'Panel.xml');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="relations" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel" name="Panel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	const displayList = `<displayList>
    <text id="frame" name="frame" xy="8,8" size="180,32" fontSize="14" autoSize="none" text="Frame"/>
    <text id="label" name="label" xy="20,48" size="100,24" fontSize="14" autoSize="none" text="Label">
      <relation target="frame" sidePair="width-width,height-height%"/>
      <relation target="anchor" sidePair="left-left%,top-top"/>
    </text>
    <text id="anchor" name="anchor" xy="12,90" size="80,24" fontSize="14" autoSize="none" text="Anchor"/>
    <text id="peer" name="peer" xy="126,48" size="70,24" fontSize="14" autoSize="none" text="Peer">
      <relation target="frame" sidePair="width-width,height-height%"/>
      <relation target="label" sidePair="left-right"/>
    </text>
  </displayList>`;
	await fs.writeFile(xml, `<component size="320,240">${displayList}</component>`);
	const source = await readProjectAsUam(new NodeIO(), file);
	t.is(source.projectType, ProjectType.Unity);
	t.deepEqual(validateUamReferences(source), []);
	const nodes = panel(source).displayList;
	const label = nodes[1];
	if (label?.kind !== 'text' || label.id !== 'label') throw new Error('Expected label at index 1');
	const frameRelations = [
		{ targetNodeId: 'frame', type: RelationType.Width, usePercent: false },
		{ targetNodeId: 'frame', type: RelationType.Height, usePercent: true },
	];
	const anchorRelations = [
		{ targetNodeId: 'anchor', type: RelationType.Left_Left, usePercent: true },
		{ targetNodeId: 'anchor', type: RelationType.Top_Top, usePercent: false },
	];
	t.deepEqual(
		nodes.map((node) => [node.id, node.relations]),
		[
			['frame', []],
			['label', [...frameRelations, ...anchorRelations]],
			['anchor', []],
			['peer', [...frameRelations, { targetNodeId: 'label', type: RelationType.Left_Right, usePercent: false }]],
		],
	);

	const before = structuredClone(source);
	const expected = structuredClone(panel(source));
	expected.displayList[1]!.relations = anchorRelations;
	// Relations belong to the node snapshot, not setDisplayNodeProps. Keep the same ID and index in one batch.
	const operations: UamTransactionOperation[] = [
		{ kind: 'detachDisplayNode', selector: { ...selector, displayNodeId: label.id } },
		{
			kind: 'attachDisplayNode',
			selector,
			atIndex: 1,
			node: { ...label, relations: label.relations.filter((relation) => relation.targetNodeId !== 'frame') },
		},
	];
	t.deepEqual(validateTransactionSupport(source, operations), []);
	const updated = applyUamTransaction(source, operations);
	t.deepEqual(source, before);
	t.deepEqual(panel(updated), expected);
	t.deepEqual(validateUamReferences(updated), []);

	await writeProjectFromUam(new NodeIO(), updated, file);
	const saved = await fs.readFile(xml, 'utf8');
	// Only the first occurrence belongs to label. Peer must retain the identical frame relation.
	const expectedXml = displayList.replace('<relation target="frame" sidePair="width-width,height-height%"/>', '');
	t.is(
		saved.match(/<displayList>[\s\S]*?<\/displayList>/)?.[0].replace(/>\s+</g, '><'),
		expectedXml.replace(/>\s+</g, '><'),
	);
	const reopened = await readProjectAsUam(new NodeIO(), file);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(panel(reopened), expected);
	t.deepEqual(validateUamReferences(reopened), []);

	const document = await new NodeIO().readProject(file);
	t.is(document.getRoot().getProjectType(), ProjectType.Unity);
	document.setLogger(new Logger(Verbosity.WARN));
	const output = path.join(dir, 'out');
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const component = binary.getRoot().getPackageById(selector.packageId)!.getComponent('Panel')!;
	t.is(component.getId(), selector.componentResourceId);
	t.deepEqual(component.getRelations(), []);
	t.deepEqual(
		component.listChildren().map((child) => [child.getId(), child.getRelations()]),
		[
			['frame', []],
			[
				'label',
				[
					{ target: 'anchor', type: RelationType.Left_Left, usePercent: true },
					{ target: 'anchor', type: RelationType.Top_Top, usePercent: false },
				],
			],
			['anchor', []],
			[
				'peer',
				[
					{ target: 'frame', type: RelationType.Width, usePercent: false },
					{ target: 'frame', type: RelationType.Height, usePercent: true },
					{ target: 'label', type: RelationType.Left_Right, usePercent: false },
				],
			],
		],
	);
});
