import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import test from 'ava';
import { restoreNode } from '../src/node.js';

// Float32 spacing throughout [0.5, 1) is 2^-24.
const below = Math.fround(0.8) - 2 ** -24;
const above = Math.fround(0.8) + 2 ** -24;

for (const [effect, value, expected] of [
	['scale', 0.8, '0.80'],
	['dark', 0.65, '0.65'],
	['scale', 0.875, '0.875'],
	['scale', below, String(below)],
	['scale', above, String(above)],
	['none', 0.8, undefined],
] as const) {
	test(`Unity restore preserves Button ${effect} downEffectValue ${value} from binary`, async (t) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-restore-button-'));
		t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
		const inputDir = path.join(dir, 'release');
		const output = path.join(dir, 'Restored');
		const binary = path.join(inputDir, 'Main_fui.bytes');
		await fs.mkdir(inputDir);
		const doc = new Document();
		doc.getRoot().setProjectType(ProjectType.Unity);
		const pkg = doc.createPackage('Main').setId('main0001');
		const effectId = { none: 0, dark: 1, scale: 2 }[effect];
		pkg.addResource(
			doc
				.createComponent('Press')
				.setId('press')
				.setExported(true)
				.setSize(120, 40)
				.setExtensionType('Button')
				.setDownEffect(effectId)
				.setDownEffectValue(value),
		);
		const io = new NodeIO();
		await io.writeBinary(doc, binary);
		const raw = (await io.readBinary(binary)).getRoot().getPackage('Main')!.getComponent('Press')!;
		t.is(raw.getDownEffectValue(), Math.fround(value));

		const restored = await restoreNode({ inputDir, output });
		const button = restored.document.getRoot().getPackage('Main')!.getComponent('Press')!;
		const xml = await fs.readFile(path.join(output, 'assets/Main/Press.xml'), 'utf8');
		const reopened = (await io.readProject(restored.projectPath))
			.getRoot()
			.getPackage('Main')!
			.getComponent('Press')!;
		t.is(reopened.getDownEffect(), effectId);
		if (expected === undefined) {
			t.notRegex(xml, /downEffect/);
			t.is(button.getDownEffectValue(), raw.getDownEffectValue());
			return;
		}
		t.is(xml.match(/<Button\b[^>]*\bdownEffectValue="([^"]*)"/)?.[1], expected);
		t.is(button.getDownEffectValue(), Number(expected));
		t.is(reopened.getDownEffectValue(), Number(expected));
		t.is(Math.fround(reopened.getDownEffectValue()), raw.getDownEffectValue());
	});
}
