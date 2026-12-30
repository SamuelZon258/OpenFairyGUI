import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Logger, ProjectType, Verbosity } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { liftDocumentToUamProject, validateUamReferences } from '@openfairygui/core/uam';
import test from 'ava';
import sharp from 'sharp';
import { applyUamTransactionApp } from '../src/index.js';

test('Unity Loader source edit rejects an absent package without changing the input', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-missing-loader-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="loaderTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel" name="Panel.xml" path="/" exported="true"/><image id="red" name="red.png" path="/"/></resources></packageDescription>',
	);
	await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff0000' } })
		.png()
		.toFile(path.join(assets, 'red.png'));
	await fs.writeFile(
		path.join(assets, 'Panel.xml'),
		'<component size="100,50"><displayList><loader id="icon" name="icon" xy="6,8" size="24,24" url="ui://main0001red"/></displayList></component>',
	);
	const document = await new NodeIO().readProject(file);
	document.setLogger(new Logger(Verbosity.WARN));
	const project = liftDocumentToUamProject(document);
	t.is(project.projectType, ProjectType.Unity);
	t.deepEqual(
		project.packages.map((pkg) => pkg.id),
		['main0001'],
	);
	t.deepEqual(validateUamReferences(project), []);
	const before = structuredClone(project);
	const result = applyUamTransactionApp({
		project,
		operations: [
			{
				kind: 'setDisplayNodeProps',
				selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'icon' },
				props: {
					loaderProperties: {
						url: 'ui://gone0001red',
						fill: 0,
						shrinkOnly: false,
						autoSize: false,
						useResize: false,
						showErrorSign: false,
						align: 0,
						vAlign: 0,
						frame: 0,
						playing: true,
						color: '#FFFFFF',
						fillMethod: 0,
						fillOrigin: 0,
						fillClockwise: true,
						fillAmount: 100,
						clearOnPublish: false,
					},
				},
			},
		],
	});
	t.deepEqual(project, before);
	if (result.ok) return t.fail(`Accepted absent package: ${JSON.stringify(validateUamReferences(result.project))}`);
	t.true(
		result.error.diagnostics.some((d) => d.code === 'invalid_resource_reference' && d.path?.endsWith('.icon.url')),
	);
});
