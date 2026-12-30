import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, GGraph, GImage, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import test from 'ava';
import { restoreNode } from '../src/node.js';

// Float32 spacing throughout [0.5, 1) is 2^-24.
const below = Math.fround(0.62) - 2 ** -24;
const above = Math.fround(0.62) + 2 ** -24;

function alpha(doc: Document): number {
	const child = doc.getRoot().getPackage('Main')!.getComponent('Panel')!.getChildById('n8');
	if (!(child instanceof GImage || child instanceof GGraph)) throw new Error('Missing Panel display node n8');
	return child.getAlpha();
}

for (const [tag, value, expected] of [
	['image', 0.62, '0.62'],
	['graph', 0.65, '0.65'],
	['image', 0.875, '0.875'],
	['image', below, String(below)],
	['image', above, String(above)],
	['image', 2 ** -24, '0.00000005960464477539063'],
	['image', undefined, undefined],
] as const) {
	test(`Unity restore preserves ${tag} alpha ${value ?? 'default'} from binary`, async (t) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-restore-alpha-'));
		t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
		const inputDir = path.join(dir, 'release');
		const output = path.join(dir, 'Restored');
		const binary = path.join(inputDir, 'Main_fui.bytes');
		await fs.mkdir(inputDir);
		const doc = new Document();
		doc.getRoot().setProjectType(ProjectType.Unity);
		const pkg = doc.createPackage('Main').setId('main0001');
		const panel = doc.createComponent('Panel').setId('panel').setExported(true).setSize(120, 40);
		const child = tag === 'image' ? doc.createGImage('icon') : doc.createGGraph('background');
		if (value !== undefined) child.setAlpha(value);
		panel.addChild(child.setId('n8').setSize(40, 40));
		pkg.addResource(panel);

		const io = new NodeIO();
		await io.writeBinary(doc, binary);
		const raw = alpha(await io.readBinary(binary));
		t.is(raw, Math.fround(value ?? 1));

		const restored = await restoreNode({ inputDir, output });
		const xml = await fs.readFile(path.join(output, 'assets/Main/Panel.xml'), 'utf8');
		const node = xml.match(/<(image|graph)\b[^>]*>/);
		t.is(node?.[1], tag);
		t.is(node?.[0].match(/\balpha="([^"]*)"/)?.[1], expected);
		t.is(alpha(restored.document), Number(expected ?? 1));
		const reopened = alpha(await io.readProject(restored.projectPath));
		t.is(reopened, Number(expected ?? 1));
		t.is(Math.fround(reopened), raw);
	});
}
