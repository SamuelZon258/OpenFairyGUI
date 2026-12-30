import test from 'ava';
import { XMLParser } from 'fast-xml-parser';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	ButtonMode,
	ProjectType,
	applyUamTransaction,
	readProjectAsUam,
	writeProjectFromUam,
	type UamProject,
} from '../src/index.js';
import { NodeIO } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'choice' };

function button(project: UamProject, id: string) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === id);
	if (resource?.kind !== 'component') throw new Error(`Missing Main/${id}`);
	return resource.component;
}

for (const [volume, scale] of [
	['87.5', 0.875],
	['29', 0.29],
	['57', 0.57],
	['29.3', 0.293],
	['29.000000000000004', 0.29000000000000004],
	['0.07', 0.0007000000000000001],
	['0.0000125', 1.25e-7],
	['0', 0],
	['100', 1],
	[undefined, 1],
] as const) {
	test(`Unity preserves root Button volume ${volume ?? 'omitted'} across a sibling edit`, async (t) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-volume-'));
		t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
		const project = path.join(dir, 'Game.fairy');
		const pkg = path.join(dir, 'assets/Main');
		const keep = path.join(pkg, 'Keep.xml');
		const choice = path.join(pkg, 'Choice.xml');
		await fs.mkdir(pkg, { recursive: true });
		await fs.writeFile(project, '<projectDescription id="volume" type="Unity" version="3.0"/>');
		await fs.writeFile(
			path.join(pkg, 'package.xml'),
			`<packageDescription id="main0001"><resources>
  <component id="keep" name="Keep.xml" path="/"/>
  <component id="choice" name="Choice.xml" path="/"/>
</resources></packageDescription>`,
		);
		const attr = volume === undefined ? '' : ` volume="${volume}"`;
		await fs.writeFile(keep, `<component extention="Button"><Button mode="Check"${attr}/></component>`);
		await fs.writeFile(choice, '<component extention="Button"><Button mode="Check" volume="50"/></component>');

		const source = await readProjectAsUam(new NodeIO(), project);
		t.is(source.projectType, ProjectType.Unity);
		const kept = structuredClone(button(source, 'keep'));
		t.like(kept.properties, { extensionType: 'Button', soundVolumeScale: scale });
		const original = button(source, 'choice').properties;
		t.like(original, { buttonMode: ButtonMode.Check, soundVolumeScale: 0.5 });
		const updated = applyUamTransaction(source, [
			{
				kind: 'setComponentProps',
				selector,
				props: { properties: { ...original, buttonMode: ButtonMode.Radio } },
			},
		]);
		t.deepEqual(button(updated, 'keep'), kept);
		t.is(button(updated, 'choice').properties.buttonMode, ButtonMode.Radio);

		await writeProjectFromUam(new NodeIO(), updated, project);
		const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
		const saved = await fs.readFile(keep, 'utf8');
		const savedChoice = await fs.readFile(choice, 'utf8');
		t.deepEqual(parser.parse(savedChoice).component.Button, { mode: 'Radio', volume: '50' });
		const reopened = await readProjectAsUam(new NodeIO(), project);
		t.is(reopened.projectType, ProjectType.Unity);
		t.deepEqual(
			{ xml: parser.parse(saved).component.Button, scale: button(reopened, 'keep').properties.soundVolumeScale },
			{ xml: scale === 1 ? { mode: 'Check' } : { mode: 'Check', volume }, scale },
		);
		t.deepEqual(button(reopened, 'keep'), kept);
		t.deepEqual(button(reopened, 'choice'), button(updated, 'choice'));
		await writeProjectFromUam(new NodeIO(), reopened, project);
		t.is(await fs.readFile(keep, 'utf8'), saved);
		t.is(await fs.readFile(choice, 'utf8'), savedChoice);
	});
}
