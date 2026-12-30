import test, { type ExecutionContext } from 'ava';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ButtonMode, Document, GearType } from '../src/index.js';
import { NodeIO } from '../src/node.js';
import * as projectIO from '../src/project-io.js';

async function createProject(t: ExecutionContext) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-component-xml-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const doc = new Document();
	const pkg = doc.createPackage('Controls').setId('controls');
	const component = doc.createComponent('Action').setId('action').setSize(120, 40);
	pkg.addResource(component);
	return { doc, component, directory, projectPath: path.join(directory, 'Demo.fairy') };
}

test('serializeComponentXml matches full project bytes for escaped text, graph and Button extension', async (t) => {
	const { doc, component, directory, projectPath } = await createProject(t);
	component.setExtensionType('Button').setButtonMode(ButtonMode.Radio);
	component.addChild(doc.createGGraph('background').setId('n0').setSize(120, 40));
	component.addChild(doc.createGTextField('title').setId('n1').setFontSize(16).setText('保存 <A & "B">\n\t'));

	await new NodeIO().writeProject(doc, projectPath);
	const bytes = await fs.readFile(path.join(directory, 'assets', 'Controls', 'Action.xml'));
	t.is(
		bytes.toString('utf8'),
		`<?xml version="1.0" encoding="utf-8"?>
<component size="120,40" extention="Button">
  <displayList>
    <graph id="n0" name="background" xy="0,0" size="120,40"/>
    <text id="n1" name="title" xy="0,0" fontSize="16" text="保存 &lt;A &amp; &quot;B&quot;&gt;&#xA;&#x9;"/>
  </displayList>
  <Button mode="Radio"/>
</component>
`,
	);
	t.deepEqual(Buffer.from(projectIO.serializeComponentXml(component), 'utf8'), bytes);
});

test('serializeComponentXml rejects duplicate gears like the full project writer', async (t) => {
	const { doc, component, projectPath } = await createProject(t);
	const title = doc.createGTextField('title').setId('n1');
	title.addGear(doc.createGear().setGearType(GearType.Text));
	title.addGear(doc.createGear().setGearType(GearType.Text));
	component.addChild(title);
	const expected = { instanceOf: projectIO.ProjectIOError, message: /duplicate gearText/ };
	await t.throwsAsync(new NodeIO().writeProject(doc, projectPath), expected);
	t.throws(() => projectIO.serializeComponentXml(component), expected);
});

test('serializeComponentXml rejects lossy label input even without an instance extension', async (t) => {
	const { doc, component, projectPath } = await createProject(t);
	const child = doc.createGComponent('input').setId('n1');
	child.setInstanceLabelInputSettings({
		promptText: '',
		restrict: null,
		maxLength: 5,
		keyboardType: 0,
		password: false,
	});
	component.addChild(child);
	const expected = { instanceOf: projectIO.ProjectIOError, message: /Label input settings cannot be represented/ };
	await t.throwsAsync(new NodeIO().writeProject(doc, projectPath), expected);
	t.throws(() => projectIO.serializeComponentXml(component), expected);
});
