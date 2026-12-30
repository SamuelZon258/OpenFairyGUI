import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GTextField, Logger, ProjectType, readProjectAsUam, Verbosity, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamProject } from '@openfairygui/core/uam';
import test from 'ava';
import { publishNode } from '../src/node.js';

const panel = { packageId: 'main0001', componentResourceId: 'panel001' };

function displayList(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === panel.packageId)
		?.resources.find((item) => item.id === panel.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing Main/Panel');
	return resource.component.displayList;
}

test('Unity native publish preserves an empty line and XML characters in edited plain text', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-text-lines-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const pkg = path.join(dir, 'assets/Main');
	const xml = path.join(pkg, 'Panel.xml');
	await fs.mkdir(pkg, { recursive: true });
	await fs.writeFile(project, '<projectDescription id="textLines" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(pkg, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel001" name="Panel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(
		xml,
		`<component size="320,160">
  <displayList>
    <text id="keep" xy="12,8" size="280,24" fontSize="14" text="Keep &amp; check"/>
    <text id="body" xy="12,40" size="280,100" fontSize="22" bold="true" text="Original"/>
  </displayList>
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	const before = structuredClone(source);
	const expected = structuredClone(displayList(source));
	const [keep, body] = expected;
	if (keep?.kind !== 'text' || body?.kind !== 'text') throw new Error('Expected two existing plain text nodes');
	t.deepEqual([keep.id, keep.text, keep.fontSize, keep.bold], ['keep', 'Keep & check', 14, false]);
	t.deepEqual([body.id, body.text, body.fontSize, body.bold], ['body', 'Original', 22, true]);

	const text = `领取 <A> & "B"\n\nIt's ready`;
	body.text = text;
	const edited = applyUamTransaction(source, [
		{ kind: 'setDisplayNodeProps', selector: { ...panel, displayNodeId: 'body' }, props: { text } },
	]);
	t.deepEqual(source, before);
	t.deepEqual(displayList(edited), expected);

	await writeProjectFromUam(new NodeIO(), edited, project);
	const saved = await fs.readFile(xml, 'utf8');
	const tags = saved.match(/<text\b[^>]*>/g) ?? [];
	t.deepEqual(
		tags.map((tag) => [tag.match(/\sid="([^"]*)"/)?.[1], tag.match(/\stext="([^"]*)"/)?.[1]]),
		[
			['keep', 'Keep &amp; check'],
			['body', '领取 &lt;A&gt; &amp; &quot;B&quot;&#xA;&#xA;It&apos;s ready'],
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
			if (!(child instanceof GTextField)) throw new Error('Expected published text');
			return [child.getId(), child.propertyType, child.getText(), child.getFontSize(), child.getBold()];
		}),
		[
			['keep', 'GTextField', 'Keep & check', 14, false],
			['body', 'GTextField', text, 22, true],
		],
	);
});
