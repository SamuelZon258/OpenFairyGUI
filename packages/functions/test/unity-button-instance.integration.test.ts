import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	GComponent,
	GTextField,
	Logger,
	ProjectType,
	readProjectAsUam,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	applyUamTransaction,
	normalizeUamProject,
	type UamProject,
	validateUamReferences,
} from '@openfairygui/core/uam';
import test from 'ava';
import { publishNode } from '../src/node.js';

function component(project: UamProject, id: string) {
	const resource = project.packages.find((pkg) => pkg.id === 'main0001')?.resources.find((item) => item.id === id);
	if (resource?.kind !== 'component') throw new Error(`Missing Main component ${id}`);
	return resource.component;
}

test('Unity overrides one Button title without changing its sibling or shared definition through native publish', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-button-instance-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const buttonFile = path.join(assets, 'Choice.xml');
	const panelFile = path.join(assets, 'Panel.xml');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="buttonTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		`<packageDescription id="main0001"><resources>
  <component id="choice" name="Choice.xml" path="/"/>
  <component id="panel" name="Panel.xml" path="/" exported="true"/>
</resources></packageDescription>`,
	);
	await fs.writeFile(
		buttonFile,
		`<component size="100,32" extention="Button">
  <controller name="button" pages="0,up,1,down" selected="0"/>
  <displayList><text id="caption" name="title" xy="4,2" size="92,28" text="默认"/></displayList>
  <Button mode="Check"/>
</component>`,
	);
	const instances = `<displayList>
    <component id="left" name="cancel" src="choice" xy="8,12" size="100,32">
      <Button title="取消" selectedTitle="已取消" titleFontSize="16" checked="1"/>
    </component>
    <component id="right" name="confirm" src="choice" xy="120,12" size="100,32">
      <Button title="确定" selectedTitle="已确定" titleFontSize="20"/>
    </component>
  </displayList>`;
	await fs.writeFile(panelFile, `<component size="240,56">${instances}</component>`);

	const source = await readProjectAsUam(new NodeIO(), file);
	t.is(source.projectType, ProjectType.Unity);
	t.deepEqual(validateUamReferences(source), []);
	const definition = component(source, 'choice');
	t.is(definition.properties.extensionType, 'Button');
	t.is(definition.properties.buttonMode, 1);
	t.deepEqual(
		definition.displayList.map((node) => [node.id, node.name, node.kind === 'text' && node.text]),
		[['caption', 'title', '默认']],
	);
	t.deepEqual(
		component(source, 'panel').displayList.map((node) => {
			if (node.kind !== 'component' || node.instanceProperties?.extensionType !== 'Button') {
				throw new Error(`Expected Button instance ${node.id}`);
			}
			const { title, selectedTitle, titleFontSize, checked } = node.instanceProperties;
			return [node.id, node.resource, title, selectedTitle, titleFontSize, checked];
		}),
		[
			['left', { packageId: '', resourceId: 'choice' }, '取消', '已取消', 16, true],
			['right', { packageId: '', resourceId: 'choice' }, '确定', '已确定', 20, false],
		],
	);
	const before = structuredClone(source);
	const expected = structuredClone(source);
	const target = component(expected, 'panel').displayList[1];
	if (target?.kind !== 'component' || target.instanceProperties?.extensionType !== 'Button') {
		throw new Error('Missing right Button');
	}
	// The public operation replaces the whole overlay. Only its ordinary title should differ.
	const edited = applyUamTransaction(source, [
		{
			kind: 'setDisplayNodeProps',
			selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'right' },
			props: { componentInstanceProperties: { ...target.instanceProperties, title: '领取' } },
		},
	]);
	target.instanceProperties.title = '领取';
	t.deepEqual(source, before);
	t.deepEqual(edited, normalizeUamProject(expected));
	t.deepEqual(validateUamReferences(edited), []);

	await writeProjectFromUam(new NodeIO(), edited, file);
	const panelXml = await fs.readFile(panelFile, 'utf8');
	t.is(
		panelXml.match(/<displayList>[\s\S]*<\/displayList>/)?.[0].replace(/>\s+</g, '><'),
		instances.replace('title="确定"', 'title="领取"').replace(/>\s+</g, '><'),
	);
	const buttonXml = await fs.readFile(buttonFile, 'utf8');
	t.true(buttonXml.includes('extention="Button"'));
	t.deepEqual(buttonXml.match(/<Button\b[^>]*>/g), ['<Button mode="Check"/>']);
	t.true(buttonXml.includes('text="默认"'));
	const reopened = await readProjectAsUam(new NodeIO(), file);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(component(reopened, 'panel'), component(expected, 'panel'));
	t.deepEqual(component(reopened, 'choice'), component(before, 'choice'));
	t.deepEqual(validateUamReferences(reopened), []);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(file);
	t.is(document.getRoot().getProjectType(), ProjectType.Unity);
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const pkg = binary.getRoot().getPackageById('main0001')!;
	const panel = pkg.getComponent('Panel')!;
	t.is(panel.getId(), 'panel');
	t.deepEqual(
		panel.listChildren().map((child) => {
			if (!(child instanceof GComponent)) throw new Error(`Expected component ${child.getId()}`);
			return [
				child.getId(),
				child.getName(),
				child.getPackageId(),
				child.getSrc(),
				child.getX(),
				child.getY(),
				child.getInstanceExtType(),
				child.getInstanceTitle(),
				child.getInstanceSelectedTitle(),
				child.getInstanceTitleFontSize(),
				child.getInstanceChecked(),
			];
		}),
		[
			['left', 'cancel', '', 'choice', 8, 12, 'Button', '取消', '已取消', 16, true],
			['right', 'confirm', '', 'choice', 120, 12, 'Button', '领取', '已确定', 20, false],
		],
	);
	const button = pkg.getComponent('Choice')!;
	t.deepEqual([button.getId(), button.getExtensionType(), button.getButtonMode()], ['choice', 'Button', 1]);
	t.deepEqual(
		button.listControllers().map((controller) => controller.getName()),
		['button'],
	);
	t.deepEqual(
		button.listChildren().map((child) => {
			if (!(child instanceof GTextField)) throw new Error('Expected definition title');
			return [child.getId(), child.getName(), child.getText()];
		}),
		[['caption', 'title', '默认']],
	);
});
