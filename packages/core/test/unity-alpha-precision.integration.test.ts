import test from 'ava';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyUamTransaction, ProjectType, type UamProject } from '../src/index.js';
import { NodeIO } from '../src/node.js';
import { readProjectAsUam, writeProjectFromUam } from '../src/uam/index.js';

function panelState(project: UamProject) {
	const panel = project.packages[0]?.resources.find((resource) => resource.id === 'panel');
	if (panel?.kind !== 'component') throw new Error('Expected Panel');
	const graph = panel.component.displayList.find((node) => node.id === 'keep');
	const label = panel.component.displayList.find((node) => node.id === 'label');
	if (graph?.kind !== 'graph' || label?.kind !== 'text') throw new Error('Expected graph and text siblings');
	return { alpha: graph.alpha, text: label.text };
}

for (const source of ['0.875', '0.00390625', '0.9999999999999999', '0.4', '0', '1', '0.000000125']) {
	test(`Unity graph alpha ${source} survives a sibling text edit and repeated saves`, async (t) => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-alpha-'));
		t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
		const projectPath = path.join(directory, 'Alpha.fairy');
		const packageDir = path.join(directory, 'assets', 'Main');
		const panelPath = path.join(packageDir, 'Panel.xml');
		await fs.mkdir(packageDir, { recursive: true });
		await fs.writeFile(projectPath, '<projectDescription id="alpha" type="Unity" version="3.0"/>');
		await fs.writeFile(
			path.join(packageDir, 'package.xml'),
			`<packageDescription id="main0001"><resources>
				<component id="panel" name="Panel.xml" path="/"/>
			</resources></packageDescription>`,
		);
		await fs.writeFile(
			panelPath,
			`<component size="120,40"><displayList>
				<graph id="keep" name="keep" xy="0,0" size="20,20" type="rect" alpha="${source}"/>
				<text id="label" name="label" xy="20,0" size="100,20" text="before"/>
			</displayList></component>`,
		);

		const io = new NodeIO();
		const project = await readProjectAsUam(io, projectPath);
		const alpha = Number(source);
		t.is(project.projectType, ProjectType.Unity);
		t.deepEqual(panelState(project), { alpha, text: 'before' });
		const edited = applyUamTransaction(project, [
			{
				kind: 'setDisplayNodeProps',
				selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'label' },
				props: { text: 'after' },
			},
		]);
		t.deepEqual(panelState(edited), { alpha, text: 'after' });
		await writeProjectFromUam(io, edited, projectPath);
		const saved = await fs.readFile(panelPath, 'utf8');
		const graph = saved.match(/<graph\b[^>]*\bid="keep"[^>]*>/)?.[0];
		t.truthy(graph);
		const reopened = await readProjectAsUam(new NodeIO(), projectPath);
		t.is(reopened.projectType, ProjectType.Unity);
		t.deepEqual(
			{ ...panelState(reopened), xmlAlpha: graph?.match(/\balpha="([^"]*)"/)?.[1] },
			{ alpha, text: 'after', xmlAlpha: alpha === 1 ? undefined : source },
		);
		await writeProjectFromUam(io, reopened, projectPath);
		t.is(await fs.readFile(panelPath, 'utf8'), saved);
	});
}
