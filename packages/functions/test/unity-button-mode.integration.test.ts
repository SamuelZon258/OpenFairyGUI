import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	ButtonMode,
	GTextField,
	Logger,
	ProjectType,
	readProjectAsUam,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamProject } from '@openfairygui/core/uam';
import test from 'ava';
import { XMLParser } from 'fast-xml-parser';
import { publishNode } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'choice' };

function button(project: UamProject, id: string) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === id);
	if (resource?.kind !== 'component') throw new Error(`Missing Main/${id}`);
	return resource.component;
}

test('Unity changes one existing Button definition from Check to Radio through XML and native publish', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-button-mode-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const pkg = path.join(dir, 'assets/Main');
	const keep = path.join(pkg, 'Keep.xml');
	const choice = path.join(pkg, 'Choice.xml');
	await fs.mkdir(pkg, { recursive: true });
	await fs.writeFile(project, '<projectDescription id="buttonMode" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(pkg, 'package.xml'),
		`<packageDescription id="main0001"><resources>
  <component id="keep" name="Keep.xml" path="/" exported="true"/>
  <component id="choice" name="Choice.xml" path="/" exported="true"/>
</resources></packageDescription>`,
	);
	await fs.writeFile(
		keep,
		`<component size="96,32" extention="Button">
  <displayList><text id="k1" name="title" xy="4,6" size="88,20" text="Keep"/></displayList>
  <Button mode="Check" volume="25" downEffect="scale" downEffectValue="0.875"/>
</component>`,
	);
	await fs.writeFile(
		choice,
		`<component size="120,40" extention="Button">
  <displayList><text id="c1" name="title" xy="8,8" size="104,24" text="Choose"/></displayList>
  <Button mode="Check" volume="50" downEffect="dark" downEffectValue="0.75"/>
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	const original = button(source, 'choice').properties;
	t.like(original, {
		extensionType: 'Button',
		buttonMode: 1,
		soundVolumeScale: 0.5,
		downEffect: 1,
		downEffectValue: 0.75,
	});
	t.like(button(source, 'keep').properties, {
		extensionType: 'Button',
		buttonMode: 1,
		soundVolumeScale: 0.25,
		downEffect: 2,
		downEffectValue: 0.875,
	});
	const before = structuredClone(source);
	const expected = structuredClone(source);
	// The transaction normalizes missing project settings even for a component-only edit.
	expected.settings = { publish: {}, common: {}, adaptation: {} };
	button(expected, 'choice').properties.buttonMode = 2;
	const updated = applyUamTransaction(source, [
		{ kind: 'setComponentProps', selector, props: { properties: { ...original, buttonMode: ButtonMode.Radio } } },
	]);
	t.deepEqual(source, before);
	t.deepEqual(updated, expected);

	await writeProjectFromUam(new NodeIO(), updated, project);
	const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
	const savedChoice = parser.parse(await fs.readFile(choice, 'utf8')).component;
	const savedKeep = parser.parse(await fs.readFile(keep, 'utf8')).component;
	t.is(savedChoice.extention, 'Button');
	t.is(savedKeep.extention, 'Button');
	t.deepEqual(savedChoice.Button, { mode: 'Radio', volume: '50', downEffect: 'dark', downEffectValue: '0.75' });
	t.deepEqual(savedKeep.Button, { mode: 'Check', volume: '25', downEffect: 'scale', downEffectValue: '0.875' });
	const reopened = await readProjectAsUam(new NodeIO(), project);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(button(reopened, 'choice'), button(expected, 'choice'));
	t.deepEqual(button(reopened, 'keep'), button(before, 'keep'));

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(project);
	t.is(document.getRoot().getProjectType(), ProjectType.Unity);
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const main = binary.getRoot().getPackageById(selector.packageId)!;
	t.deepEqual(
		['Choice', 'Keep'].map((name) => {
			const component = main.getComponent(name)!;
			const [title] = component.listChildren();
			if (!(title instanceof GTextField)) throw new Error(`Missing ${name} title`);
			return [
				component.getId(),
				component.getExtensionType(),
				component.getButtonMode(),
				component.getSoundVolumeScale(),
				component.getDownEffect(),
				component.getDownEffectValue(),
				component.getWidth(),
				component.getHeight(),
				title.getId(),
				title.getText(),
			];
		}),
		[
			['choice', 'Button', 2, 0.5, 1, 0.75, 120, 40, 'c1', 'Choose'],
			['keep', 'Button', 1, 0.25, 2, 0.875, 96, 32, 'k1', 'Keep'],
		],
	);
});
