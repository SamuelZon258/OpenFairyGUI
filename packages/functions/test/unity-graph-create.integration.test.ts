import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	GGraph,
	GraphType,
	GTextField,
	Logger,
	ProjectType,
	readProjectAsUam,
	Verbosity,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { applyUamTransaction, type UamGraphNode, type UamProject } from '@openfairygui/core/uam';
import test from 'ava';
import { publishNode } from '../src/node.js';

const selector = { packageId: 'main0001', componentResourceId: 'panel' };
const title = '<text id="top" name="title" xy="7,9" size="120,24" fontSize="18" text="Route"/>';
const caption = '<text id="bottom" name="caption" xy="12,101" size="96,20" fontSize="14" text="East"/>';

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === selector.packageId)
		?.resources.find((item) => item.id === selector.componentResourceId);
	if (resource?.kind !== 'component') throw new Error('Missing Main/Panel');
	return resource.component;
}

test('Unity inserts a polygon between existing text siblings and publishes a native graph, not a bitmap', async (t) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-graph-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'Game.fairy');
	const assets = path.join(dir, 'assets/Main');
	const xml = path.join(assets, 'Panel.xml');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(file, '<projectDescription id="graphTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="panel" name="Panel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(xml, `<component size="160,140"><displayList>${title}${caption}</displayList></component>`);
	const source = await readProjectAsUam(new NodeIO(), file);
	t.is(source.projectType, ProjectType.Unity);
	const before = structuredClone(source);
	const expected = structuredClone(panel(source));
	t.deepEqual(
		expected.displayList.map((node) => [node.id, node.kind]),
		[
			['top', 'text'],
			['bottom', 'text'],
		],
	);
	const polygon: UamGraphNode = {
		kind: 'graph',
		id: 'marker',
		name: 'arrow',
		position: { x: 31, y: 43 },
		size: { width: 72, height: 48 },
		graphType: GraphType.Polygon,
		points: [0, 0, 72, 19, 0, 48, 14, 22],
		lineSize: 3,
		lineColor: '#123456',
		fillColor: '#589214',
		cornerRadius: null,
		sides: 0,
		startAngle: 0,
		distances: null,
		locked: false,
		aspect: false,
		minSize: { width: 0, height: 0 },
		maxSize: { width: 0, height: 0 },
		pivot: { x: 0, y: 0 },
		pivotAsAnchor: false,
		scale: { x: 1, y: 1 },
		skew: { x: 0, y: 0 },
		visible: true,
		touchable: true,
		grayed: false,
		alpha: 1,
		rotation: 0,
		tooltips: '',
		blendMode: 'normal',
		filter: '',
		filterData: '',
		customData: '',
		group: '',
		relations: [],
		gears: [],
	};
	expected.displayList.splice(1, 0, structuredClone(polygon));
	const attached = applyUamTransaction(source, [{ kind: 'attachDisplayNode', selector, atIndex: 1, node: polygon }]);
	t.deepEqual(source, before);
	t.deepEqual(panel(attached), expected);

	await writeProjectFromUam(new NodeIO(), attached, file);
	const saved = await fs.readFile(xml, 'utf8');
	t.deepEqual(saved.match(/<displayList>([\s\S]*?)<\/displayList>/)?.[1]?.match(/<[^>]+>/g), [
		title,
		'<graph id="marker" name="arrow" xy="31,43" size="72,48" type="polygon" lineSize="3" lineColor="#123456" fillColor="#589214" points="0,0,72,19,0,48,14,22"/>',
		caption,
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
	const decoded = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const pkg = decoded.getRoot().getPackageById(selector.packageId)!;
	t.is(pkg.listImageResources().length, 0);
	t.is(pkg.listAtlases().length, 0);
	const component = pkg.getComponent('Panel')!;
	t.is(component.getId(), selector.componentResourceId);
	const children = component.listChildren();
	t.deepEqual(
		children.map((child) => {
			if (!(child instanceof GTextField || child instanceof GGraph))
				throw new Error(`Unexpected ${child.getId()}`);
			return [
				child.getId(),
				child.getName(),
				child.getX(),
				child.getY(),
				child.getWidth(),
				child.getHeight(),
				child instanceof GTextField ? child.getText() : child.getGraphType(),
			];
		}),
		[
			['top', 'title', 7, 9, 120, 24, 'Route'],
			['marker', 'arrow', 31, 43, 72, 48, GraphType.Polygon],
			['bottom', 'caption', 12, 101, 96, 20, 'East'],
		],
	);
	const graph = children[1];
	if (!(graph instanceof GGraph)) throw new Error('Expected a native graph at index 1');
	t.deepEqual(graph.getPoints(), [0, 0, 72, 19, 0, 48, 14, 22]);
	t.is(graph.getLineSize(), 3);
	t.is(graph.getLineColor(), '#FF123456');
	t.is(graph.getFillColor(), '#FF589214');
});
