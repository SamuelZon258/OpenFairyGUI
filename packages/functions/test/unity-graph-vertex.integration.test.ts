import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	GGraph,
	GraphType,
	Logger,
	ProjectType,
	readProjectAsUam,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamProject } from '@openfairygui/core/uam';
import test from 'ava';
import { publishNode } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'panel001' };

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === selector.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing Main/Panel');
	return resource.component;
}

test('Unity moves one existing polygon vertex without translating either graph in XML or native output', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-vertex-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const xml = path.join(assets, 'Panel.xml');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="vertexTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel001" name="Panel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	const sibling =
		'<graph id="keep" name="hill" xy="11,16" size="36,28" type="polygon" lineSize="3" lineColor="#124578" fillColor="#897654" points="0,28,17,0,36,28"/>';
	await fs.writeFile(
		xml,
		`<component size="240,160"><displayList>
  ${sibling}
  <graph id="edit" name="flag" xy="63,47" size="80,56" type="polygon" lineSize="2" lineColor="#112233" fillColor="#445566" points="0,0,80,0,51,24,80,56,0,56"/>
</displayList></component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), file);
	t.is(source.projectType, ProjectType.Unity);
	const before = structuredClone(source);
	const expected = structuredClone(panel(source));
	t.deepEqual(
		expected.displayList.map((node) => {
			if (node.kind !== 'graph') throw new Error(`Expected graph ${node.id}`);
			return [node.id, node.graphType, node.position, node.size, node.points];
		}),
		[
			['keep', GraphType.Polygon, { x: 11, y: 16 }, { width: 36, height: 28 }, [0, 28, 17, 0, 36, 28]],
			[
				'edit',
				GraphType.Polygon,
				{ x: 63, y: 47 },
				{ width: 80, height: 56 },
				[0, 0, 80, 0, 51, 24, 80, 56, 0, 56],
			],
		],
	);
	const flag = expected.displayList[1];
	if (flag?.kind !== 'graph' || !flag.points) throw new Error('Missing flag vertices');
	flag.points[4] = 38;
	flag.points[5] = 33;
	const updated = applyUamTransaction(source, [
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'edit' },
			props: {
				graphProperties: {
					graphType: GraphType.Polygon,
					lineSize: 2,
					lineColor: '#112233',
					fillColor: '#445566',
					cornerRadius: null,
					points: [0, 0, 80, 0, 38, 33, 80, 56, 0, 56],
					sides: 0,
					startAngle: 0,
					distances: null,
				},
			},
		},
	]);
	t.deepEqual(source, before);
	t.deepEqual(panel(updated), expected);

	await writeProjectFromUam(new NodeIO(), updated, file);
	const saved = await fs.readFile(xml, 'utf8');
	t.deepEqual(saved.match(/<displayList>([\s\S]*?)<\/displayList>/)?.[1]?.match(/<[^>]+>/g), [
		sibling,
		'<graph id="edit" name="flag" xy="63,47" size="80,56" type="polygon" lineSize="2" lineColor="#112233" fillColor="#445566" points="0,0,80,0,38,33,80,56,0,56"/>',
	]);
	const reopened = await readProjectAsUam(new NodeIO(), file);
	t.is(reopened.projectType, ProjectType.Unity);
	t.deepEqual(panel(reopened), expected);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(file);
	t.is(document.getRoot().getProjectType(), ProjectType.Unity);
	document.setLogger(new Logger(Verbosity.WARN));
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const component = binary.getRoot().getPackageById(selector.packageId)!.getComponent('Panel')!;
	t.is(component.getId(), selector.componentResourceId);
	t.deepEqual(
		component.listChildren().map((child) => {
			if (!(child instanceof GGraph)) throw new Error(`Expected native graph ${child.getId()}`);
			return [
				child.getId(),
				child.getName(),
				child.getGraphType(),
				[child.getX(), child.getY(), child.getWidth(), child.getHeight()],
				child.getPoints(),
				child.getLineSize(),
				child.getLineColor(),
				child.getFillColor(),
			];
		}),
		[
			['keep', 'hill', GraphType.Polygon, [11, 16, 36, 28], [0, 28, 17, 0, 36, 28], 3, '#FF124578', '#FF897654'],
			[
				'edit',
				'flag',
				GraphType.Polygon,
				[63, 47, 80, 56],
				[0, 0, 80, 0, 38, 33, 80, 56, 0, 56],
				2,
				'#FF112233',
				'#FF445566',
			],
		],
	);
});
