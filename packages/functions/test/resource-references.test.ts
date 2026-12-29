import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'ava';
import sharp from 'sharp';
import { Document } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	applyUamTransaction,
	liftDocumentToUamProject,
	materializeUamProject,
	writeProjectFromUam,
	type UamProject,
	type UamTransactionOperation,
} from '@openfairygui/core/uam';
import { createMinimalUamProject, createUamDisplayNodeBase } from '@openfairygui/test-utils';
import { planResourceMove } from '../src/index.js';
import { resolveImagePath } from '../src/publish/package-context.js';
import { collectPackageResourceReferences } from '../src/publish/resource-references.js';

test('resource reference scanner separates local resources from external packages', (t) => {
	const doc = new Document();
	const pkg = doc.createPackage('Main');
	pkg.setId('main0001');

	const component = doc.createComponent('Entry');
	component.setId('entry001');

	const label = doc.createGTextField('label');
	label
		.setId('label001')
		.setFont('ui://main0001font0001')
		.setText('[img]ui://shared01/image001[/img] ui://main0001/textIcon');
	component.addChild(label);

	const loader = doc.createGLoader('loader');
	loader.setId('loader01').setUrl('ui://main0001/loaderImage');
	component.addChild(loader);

	const shared = doc.createGComponent('shared');
	shared
		.setId('shared01')
		.setSrc('panel001')
		.setPackageId('shared01')
		.setPropertyOverrides([{ target: 'icon', propertyId: 1, value: 'ui://main0001/overrideIcon' }]);
	component.addChild(shared);

	const list = doc.createGList('choices');
	list.setId('list0001').setListItems([
		{
			title: null,
			selectedTitle: null,
			icon: null,
			selectedIcon: 'ui://main0001/listSelected',
			url: null,
			name: null,
			level: 0,
			isFolder: null,
			propertyOverrides: [{ target: 'icon', propertyId: 1, value: 'ui://main0001/listOverride' }],
		},
	]);
	component.addChild(list);

	const clearedText = doc.createGTextField('cleared-text');
	clearedText.setText('ui://main0001/clearedText').setAutoClearText(true);
	component.addChild(clearedText);
	const clearedLoader = doc.createGLoader('cleared-loader');
	clearedLoader.setUrl('ui://main0001/clearedLoader').setClearOnPublish(true);
	component.addChild(clearedLoader);
	const clearedList = doc.createGList('cleared-list');
	clearedList.setAutoClearItems(true).setListItems([
		{
			title: null,
			selectedTitle: null,
			icon: 'ui://main0001/clearedList',
			selectedIcon: null,
			url: null,
			name: null,
			level: 0,
			isFolder: null,
		},
	]);
	component.addChild(clearedList);

	pkg.addResource(component);

	const references = collectPackageResourceReferences(pkg);
	t.deepEqual([...references.localResourceIds].sort(), [
		'font0001',
		'listOverride',
		'listSelected',
		'loaderImage',
		'overrideIcon',
		'textIcon',
	]);
	t.deepEqual([...references.packageIds], ['shared01']);
});

const source = { packageId: 'pkg001', resourceId: 'img001' };
const destination = { packageId: 'pkg002', path: '/moved/' };
const request = { source, destination, external: 'clear' as const };
const move = { kind: 'relocateResource' as const, selector: source, destination };

function moveProject(): UamProject {
	const project = createMinimalUamProject('move');
	const pkg = project.packages[0]!;
	const image = pkg.resources[0]!;
	assert(image.kind === 'image');
	image.sourceBytes = new Uint8Array(
		Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVR4nGP4z8DwHx9mGBkKAMLXf4EvceABAAAAAElFTkSuQmCC',
			'base64',
		),
	);
	project.packages.push({ ...pkg, id: destination.packageId, name: 'Shared', resources: [], folders: [] });
	return project;
}

test('move preserves identity or blocks', (t) => {
	const project = moveProject();
	const before = structuredClone(project);
	const plan = planResourceMove(project, request);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(plan.operations, [move]);
	t.true(plan.references.some((entry) => entry.includes('pkg001/img001') && entry.includes('pkg002/img001')));
	const moved = applyUamTransaction(project, plan.operations);
	t.like(moved.packages[1]!.resources[0], { id: source.resourceId, path: destination.path, exported: true });
	t.deepEqual(project, before);
	project.packages[1]!.resources.push(structuredClone(project.packages[0]!.resources[0]!));
	const conflict = planResourceMove(project, request);
	t.deepEqual(conflict.operations, []);
	t.true(conflict.blockers.length > 0);
});

test('same-package directory plans reuse moveResource and require external clearance', (t) => {
	const project = moveProject();
	const local = { ...request, destination: { ...destination, packageId: source.packageId } };
	t.deepEqual(planResourceMove(project, local).operations, [
		{ kind: 'moveResource', selector: source, toPath: destination.path },
	]);
	for (const external of ['unknown', 'referenced'] as const) {
		const unknown = planResourceMove(project, { ...local, external });
		t.true(unknown.blockers.length > 0);
		t.deepEqual(unknown.operations, []);
	}
});

test('relocation projects the whole directory atomically and preserves local id collisions', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const image = pkg.resources[0]!;
	const host = pkg.resources[1]!;
	assert(image.kind === 'image' && host.kind === 'component');
	pkg.resources.push({ ...image, id: 'second', name: 'second', fileName: 'second.png' });
	const other = structuredClone(pkg);
	other.id = 'local';
	other.name = 'Local';
	project.packages.push(other);
	const second = { ...move, selector: { ...source, resourceId: 'second' } };
	const before = structuredClone(project);
	const result = applyUamTransaction(project, [move, second]);
	t.deepEqual(
		result.packages[1]!.resources.map((r) => r.id),
		['img001', 'second'],
	);
	t.deepEqual(result.packages[2]!.resources, applyUamTransaction(project, []).packages[2]!.resources);
	t.throws(() => applyUamTransaction(project, [move, move]));
	t.throws(() => applyUamTransaction(project, [{ ...move, external: 'clear' } as UamTransactionOperation]));
	t.deepEqual(project, before);
});

test('component relocation updates direct and list-style URL consumers, blocks circular package dependencies', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const host = pkg.resources[1]!;
	assert(host.kind === 'component');
	const panel = structuredClone(host);
	panel.id = 'panel';
	panel.name = 'Panel';
	panel.component.displayList = [];
	pkg.resources.push(panel);
	host.component.displayList.push({
		...createUamDisplayNodeBase('n2', 'panel'),
		kind: 'component',
		group: '',
		resource: { resourceId: 'panel' },
		fileName: 'Panel.xml',
	});
	host.component.properties.dropdown = 'ui://Main/Panel';
	const componentMove = { ...move, selector: { ...source, resourceId: 'panel' } };
	const moved = applyUamTransaction(project, [componentMove]);
	const owner = moved.packages[0]!.resources[1]!;
	assert(owner.kind === 'component');
	t.like(owner.component.displayList[2], {
		resource: { packageId: 'pkg002', resourceId: 'panel' },
		fileName: 'moved/Panel.xml',
	});
	t.is(owner.component.properties.dropdown, 'ui://Shared/Panel');
	panel.component.displayList.push(structuredClone(host.component.displayList[0]!));
	t.throws(() => applyUamTransaction(project, [componentMove]));
});

test('unprovable relocation is refused without modifying the source', (t) => {
	for (const setup of ['opaque', 'bytes', 'branch', 'private', 'collision', 'ambiguous', 'path', 'loss'] as const) {
		const project = moveProject();
		const pkg = project.packages[0]!;
		const image = pkg.resources[0]!;
		const host = pkg.resources[1]!;
		assert(image.kind === 'image' && host.kind === 'component');
		let operation = move;
		switch (setup) {
			case 'opaque':
				host.component.customData = 'ui://pkg001img001';
				break;
			case 'bytes':
				image.sourceBytes = null;
				break;
			case 'private':
				image.exported = false;
				break;
			case 'branch':
				image.branchItemIds = ['variant'];
				break;
			case 'collision':
				project.packages[1]!.resources.push({ ...image, id: 'other', path: '/moved' });
				break;
			case 'ambiguous':
				pkg.resources.push({ ...image, id: 'other', path: '/other/' });
				host.component.properties.designImage = 'ui://Main/background';
				break;
			case 'path':
				operation = { ...move, destination: { ...destination, path: '/../escape' } };
				break;
			case 'loss':
				Object.assign(project, {
					unsupportedResourceAttributes: [{ packageId: 'pkg001', resourceId: 'img001', path: 'unsupported' }],
				});
				break;
		}
		const before = structuredClone(project);
		t.throws(() => applyUamTransaction(project, [operation]), undefined, setup);
		t.deepEqual(project, before);
	}
});

test('mixed Document moves and inverse preserve the original image identity and matching hints', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const image = pkg.resources[0]!;
	const host = pkg.resources[1]!;
	assert(image.kind === 'image' && host.kind === 'component');
	const node = host.component.displayList[0]!;
	assert(node.kind === 'image');
	node.fileName = 'images/background.png';
	pkg.resources.push({ ...image, id: 'second', name: 'second', fileName: 'second.png' });
	const local = { kind: 'moveResource' as const, selector: { ...source, resourceId: 'second' }, toPath: '/other/' };
	const moved = applyUamTransaction(project, [move, local]);
	const result = moved.packages[0]!.resources.find((r) => r.id === host.id)!;
	assert(result.kind === 'component');
	t.like(result.component.displayList[0], {
		resource: { packageId: 'pkg002', resourceId: image.id },
		fileName: 'moved/background.png',
	});
	const restored = applyUamTransaction(moved, [
		{
			...move,
			selector: { packageId: 'pkg002', resourceId: image.id },
			destination: { packageId: pkg.id, path: image.path },
		},
		{ ...local, toPath: image.path },
	]);
	const reloaded = restored.packages[0]!.resources.find((r) => r.id === host.id)!;
	assert(reloaded.kind === 'component');
	t.like(reloaded.component.displayList[0], {
		resource: { packageId: undefined, resourceId: image.id },
		fileName: 'images/background.png',
	});
	t.like(
		restored.packages[0]!.resources.find((r) => r.id === image.id),
		{ path: image.path, sourceBytes: image.sourceBytes },
	);
	t.throws(() =>
		applyUamTransaction(project, [
			move,
			{
				kind: 'moveComponent',
				selector: { packageId: pkg.id, componentResourceId: 'second' },
				toPackageId: 'pkg002',
				toIndex: 0,
			},
		]),
	);
});

test('component plans reuse an independent moveComponent and refresh same-package instance hints', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const host = pkg.resources[1]!;
	assert(host.kind === 'component');
	const panel = structuredClone(host);
	panel.component.displayList = panel.component.displayList.slice(1);
	panel.id = 'panel';
	panel.name = 'Panel';
	pkg.resources.push(panel);
	const selector = { packageId: pkg.id, resourceId: panel.id };
	const plan = planResourceMove(project, {
		...request,
		source: selector,
		destination: { ...destination, path: panel.path },
	});
	t.is(plan.operations[0]?.kind, 'moveComponent');
	host.component.displayList.push({
		...createUamDisplayNodeBase('card', 'card'),
		kind: 'component',
		group: '',
		resource: { resourceId: 'panel' },
		fileName: 'Panel.xml',
	});
	const local = planResourceMove(project, {
		...request,
		source: selector,
		destination: { ...destination, packageId: pkg.id },
	});
	t.is(local.operations[0]?.kind, 'moveResource');
	const moved = applyUamTransaction(project, local.operations);
	const owner = moved.packages[0]!.resources.find((r) => r.id === host.id)!;
	assert(owner.kind === 'component');
	t.like(owner.component.displayList[2], { fileName: 'moved/Panel.xml' });
});

test('moving a component cannot bind implicit children to an equal destination id', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const image = pkg.resources[0]!;
	const host = pkg.resources[1]!;
	assert(image.kind === 'image' && host.kind === 'component');
	project.packages[1]!.resources.push({ ...image, name: 'unrelated', fileName: 'unrelated.png', exported: false });
	const selector = { packageId: pkg.id, resourceId: host.id };
	const plan = planResourceMove(project, { ...request, source: selector });
	t.deepEqual(plan.blockers, []);
	const result = applyUamTransaction(project, plan.operations);
	const moved = result.packages[1]!.resources.find((r) => r.id === host.id);
	assert(moved?.kind === 'component');
	t.like(moved.component.displayList[0], { resource: source });
	t.true(plan.references.some((line) => line.includes('displayList.n0')));
	image.exported = false;
	t.deepEqual(planResourceMove(project, { ...request, source: selector }).operations, []);
});

for (const kind of ['list', 'tree'] as const) {
	test(`bare ${kind} src cannot lose its local target or rebind to a namesake`, (t) => {
		const project = moveProject();
		const pkg = project.packages[0]!;
		const host = pkg.resources[1]!;
		assert(host.kind === 'component');
		const panel = structuredClone(host);
		panel.id = 'panel';
		panel.name = 'Panel';
		panel.component.displayList = [];
		pkg.resources.push(panel);
		const doc = materializeUamProject(project);
		const owner = doc.getRoot().getPackage(pkg.name)!.getComponent(host.name)!;
		const list = kind === 'list' ? doc.createGList(kind) : doc.createGTree(kind);
		list.setId('choices').setSrc('panel');
		owner.addChild(list);
		const baseline = liftDocumentToUamProject(doc);
		const destinationPkg = baseline.packages[1]!;
		const panelMove = { ...move, selector: { ...source, resourceId: panel.id } };
		const hostMove = { ...move, selector: { ...source, resourceId: host.id } };
		t.notThrows(() => applyUamTransaction(baseline, [panelMove, hostMove]));
		t.throws(() => applyUamTransaction(baseline, [panelMove]), { message: /bare .*src/i });
		destinationPkg.resources.push(structuredClone(panel));
		t.throws(() => applyUamTransaction(baseline, [hostMove]), { message: /bare .*src/i });
		t.deepEqual(planResourceMove(baseline, { ...request, source: hostMove.selector }).operations, []);
	});
}

test('bitmap glyphs keep their package-local images; ignored or ambiguous rows are not clearance', (t) => {
	const project = moveProject();
	const pkg = project.packages[0]!;
	const image = pkg.resources[0]!;
	assert(image.kind === 'image');
	pkg.resources.push({ ...image, id: 'fou917', name: 'h0', fileName: 'h0.png' });
	const font = {
		kind: 'font' as const,
		id: 'fou916',
		name: 'number3',
		fileName: 'number3.fnt',
		path: '/',
		exported: true,
		favorite: false,
		branch: '',
		branchItemIds: [],
		sourceBytes: new Uint8Array(),
	};
	pkg.resources.push(font);
	const setRows = (rows: string) => {
		font.sourceBytes = new TextEncoder().encode(`info creator=UIBuilder\r\ncommon lineHeight=0\r\n${rows}\r\n`);
	};
	setRows('char id=48 img=fou917 xoffset=0 yoffset=0 xadvance=33');
	t.deepEqual(planResourceMove(project, request).operations, [move]);
	const glyphMove = { ...move, selector: { ...source, resourceId: 'fou917' } };
	t.throws(() => applyUamTransaction(project, [glyphMove]), { message: /glyph/i });
	t.deepEqual(planResourceMove(project, { ...request, source: glyphMove.selector }).operations, []);
	for (const row of [
		'char id=0 img=img001',
		'char id=not-a-number img=img001',
		'char id=49 img=img001 img=fou917',
		'char id=49 img=img001=bad',
		'char id=49 img=',
		'char id=49 img="img001"',
		'char id=49 img =img001',
		'invalid img=img001',
	]) {
		setRows('char id=48 img=fou917\n' + row);
		t.throws(() => applyUamTransaction(project, [move]), { message: /glyph|bitmap/i }, row);
	}
	for (const row of [
		'char id=48 IMG=123',
		'chars count=2\nchar id=48 img=fou917',
		'char id=49 x=5 img=123 IMG=123',
	]) {
		font.sourceBytes = new TextEncoder().encode(`info face=Demo size=16\ncommon lineHeight=18\n${row}`);
		t.throws(() => applyUamTransaction(project, [move]), { message: /glyph|bitmap/i }, row);
	}
	font.sourceBytes = new Uint8Array();
	t.deepEqual(planResourceMove(project, request).operations, []);
});

test('resource moves reject serialized image name and implicit branch identity conflicts', (t) => {
	for (const mode of ['url', 'branch', 'alias'] as const) {
		const project = moveProject();
		const pkg = project.packages[0]!;
		const image = pkg.resources[0]!;
		const host = pkg.resources[1]!;
		assert(image.kind === 'image' && host.kind === 'component');
		if (mode === 'branch') {
			project.branches = ['night'];
			pkg.branchNames = ['night'];
			pkg.resources.push({ ...image, id: 'other', branch: 'night', name: 'Alias' });
		} else {
			host.component.properties.designImage = `ui://${pkg.name}/${image.name}`;
			if (mode === 'alias') image.fileName = 'different.png';
			else project.packages[1]!.resources.push({ ...image, id: 'other', name: 'Alias', path: '/existing/' });
		}
		t.throws(() => applyUamTransaction(project, [move]), undefined, mode);
		t.deepEqual(planResourceMove(project, request).operations, [], mode);
	}
});

for (const folder of ['/moved', '/moved/', '/']) {
	test(`relocation keeps ${folder} and native resolveImagePath reads the reopened pixels`, async (t) => {
		const project = moveProject();
		const moved = applyUamTransaction(project, [{ ...move, destination: { ...destination, path: folder } }]);
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-native-move-'));
		t.teardown(() => fs.rm(root, { recursive: true, force: true }));
		const fairyPath = path.join(root, 'Move.fairy');
		const io = new NodeIO();
		await writeProjectFromUam(io, moved, fairyPath);
		const doc = await io.readProject(fairyPath, { hydrateResourceBytes: true });
		const target = doc.getRoot().getPackage('Shared')!;
		const image = target.listImageResources()[0]!;
		t.is(image.getPath(), folder);
		const resolved = resolveImagePath(image, target, path.join(root, 'assets'));
		t.is(path.normalize(resolved), path.join(root, 'assets/Shared', folder, 'background.png'));
		t.deepEqual(
			new Uint8Array(await fs.readFile(resolved)),
			moved.packages[1]!.resources.find((r) => r.kind === 'image')!.sourceBytes,
		);
		t.deepEqual([...(await sharp(resolved).ensureAlpha().raw().toBuffer()).subarray(0, 4)], [255, 0, 0, 255]);
	});
}

test('name URL scanner resolves local IDs and rejects ambiguous package or resource names', (t) => {
	const doc = new Document();
	const pkg = doc.createPackage('Main').setId('main0001');
	const host = doc.createComponent('Host').setId('host');
	const loader = doc.createGLoader('image').setId('n0').setUrl('ui://Main/icon');
	host.addChild(loader);
	pkg.addResource(host);
	pkg.addResource(doc.createImageResource('icon').setId('item'));
	t.deepEqual([...collectPackageResourceReferences(pkg).localResourceIds], ['item']);
	pkg.addResource(doc.createImageResource('second').setId('icon'));
	t.throws(() => collectPackageResourceReferences(pkg, doc), { message: /Ambiguous resource URL/ });
	loader.setUrl('ui://Shared/name');
	doc.createPackage('Shared').setId('shared01');
	doc.createPackage('Other').setId('Shared');
	t.throws(() => collectPackageResourceReferences(pkg, doc), { message: /Ambiguous resource URL/ });
});
