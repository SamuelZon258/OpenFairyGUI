import test from 'ava';
import { XMLParser } from 'fast-xml-parser';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	Document,
	ProjectIOError,
	ProjectType,
	applyUamTransaction,
	readProjectAsUam,
	writeProjectFromUam,
	type UamProject,
} from '../src/index.js';
import { writeComponentInstanceXmlNode } from '../src/io/display-object-xml-instance-writer.js';
import { NodeIO } from '../src/node.js';

function panelState(project: UamProject) {
	const panel = project.packages[0]?.resources.find((resource) => resource.id === 'panel');
	if (panel?.kind !== 'component') throw new Error('Expected Panel');
	const instance = panel.component.displayList.find((node) => node.id === 'keep');
	const label = panel.component.displayList.find((node) => node.id === 'label');
	if (instance?.kind !== 'component' || label?.kind !== 'text') throw new Error('Expected component and text');
	return { instance: instance.instanceProperties, text: label.text };
}

for (const [volume, scale] of [
	['87.5', 0.875],
	['99.9', 0.9990000000000001],
	['29.000000000000004', 0.29000000000000004],
	['0.07', 0.0007000000000000001],
	['29', 0.29],
	['0', 0],
	['100', 1],
	[undefined, 1],
] as const) {
	test(`Unity preserves Button instance volume ${volume ?? 'omitted'} across a sibling text edit`, async (t) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-instance-volume-'));
		t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
		const project = path.join(dir, 'Game.fairy');
		const pkg = path.join(dir, 'assets/Main');
		const panel = path.join(pkg, 'Panel.xml');
		const choice = path.join(pkg, 'Choice.xml');
		await fs.mkdir(pkg, { recursive: true });
		await fs.writeFile(project, '<projectDescription id="volume" type="Unity" version="3.0"/>');
		await fs.writeFile(
			path.join(pkg, 'package.xml'),
			`<packageDescription id="main0001"><resources>
  <component id="panel" name="Panel.xml" path="/"/>
  <component id="choice" name="Choice.xml" path="/"/>
</resources></packageDescription>`,
		);
		await fs.writeFile(choice, '<component extention="Button"><Button mode="Check" volume="50"/></component>');
		const attr = volume === undefined ? '' : ` volume="${volume}"`;
		await fs.writeFile(
			panel,
			`<component size="120,40"><displayList>
  <component id="keep" name="keep" src="choice" xy="0,0"><Button title="Keep"${attr}/></component>
  <text id="label" name="label" xy="20,0" size="100,20" text="before"/>
</displayList></component>`,
		);

		const source = await readProjectAsUam(new NodeIO(), project);
		t.is(source.projectType, ProjectType.Unity);
		const { instance, text } = structuredClone(panelState(source));
		t.is(text, 'before');
		t.like(instance, { extensionType: 'Button', title: 'Keep', soundVolumeScale: scale });
		const edited = applyUamTransaction(source, [
			{
				kind: 'setDisplayNodeProps',
				selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'label' },
				props: { text: 'after' },
			},
		]);
		t.deepEqual(panelState(edited), { instance, text: 'after' });
		await writeProjectFromUam(new NodeIO(), edited, project);
		const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
		const saved = await fs.readFile(panel, 'utf8');
		const savedChoice = await fs.readFile(choice, 'utf8');
		t.deepEqual(parser.parse(savedChoice).component.Button, { mode: 'Check', volume: '50' });
		const reopened = await readProjectAsUam(new NodeIO(), project);
		t.is(reopened.projectType, ProjectType.Unity);
		t.deepEqual(
			{ xml: parser.parse(saved).component.displayList.component.Button, ...panelState(reopened) },
			{ xml: scale === 1 ? { title: 'Keep' } : { title: 'Keep', volume }, instance, text: 'after' },
		);
		await writeProjectFromUam(new NodeIO(), reopened, project);
		t.is(await fs.readFile(panel, 'utf8'), saved);
		t.is(await fs.readFile(choice, 'utf8'), savedChoice);
	});
}

test('Button instance volume still rejects non-finite and rounded Int32 overflow percentages', (t) => {
	const button = new Document().createGComponent('button').setInstanceExtType('Button');
	const write = (scale: number) => writeComponentInstanceXmlNode({}, button.setInstanceSoundVolumeScale(scale));
	for (const scale of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
		t.throws(() => write(scale), {
			instanceOf: ProjectIOError,
			message: 'component instance volume must be finite.',
		});
	}
	for (const percent of [2_147_483_647.75, -2_147_483_648.75]) {
		t.throws(() => write(percent / 100), {
			instanceOf: ProjectIOError,
			message: 'component instance volume must fit a signed 32-bit integer.',
		});
	}
	for (const percent of [2_147_483_647.25, -2_147_483_648.25]) {
		t.notThrows(() => write(percent / 100));
	}
});

test('Label, ComboBox and ProgressBar instance volumes still round to whole percentages', (t) => {
	const instance = new Document().createGComponent('other').setInstanceSoundVolumeScale(0.875);
	for (const name of ['Label', 'ComboBox', 'ProgressBar']) {
		t.like(writeComponentInstanceXmlNode({}, instance.setInstanceExtType(name)), {
			name,
			value: { '@_volume': '88' },
		});
	}
});
