import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'ava';
import { NodeIO } from '@openfairygui/core/node';
import { readProjectAsUam, validateUamProject } from '@openfairygui/core/uam';
import { createNodeBackendFileSystem } from '../src/node.js';
import { createBackendRuntime } from './helpers.js';

test('editing and reopening source XML preserves gear timing and component controller overrides', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-xml-fidelity-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const fairyPath = path.join(directory, 'Project.fairy');
	const assets = path.join(directory, 'assets', 'Main');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(fairyPath, '<projectDescription id="timing" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="pkg001"><resources><component id="host" name="Host.xml" path="/" exported="true"/><component id="page" name="Page.xml" path="/"/></resources></packageDescription>',
	);
	await fs.writeFile(
		path.join(assets, 'Page.xml'),
		'<component size="100,100"><controller name="style" pages="0,Idle,1,Active" exported="true"/></component>',
	);
	// Source XML is independent of our writer, including saved timing while tweening is disabled.
	await fs.writeFile(
		path.join(assets, 'Host.xml'),
		`<component size="100,100">
		<controller name="state" pages="0,Idle,1,Active"/>
		<displayList>
			<text id="title" name="title" xy="0,0" size="80,30" text="Title">
				<gearLook controller="state" pages="0,1" values="1,0,0,1|0.5,0,0,1" tween="true" delay="0.75"/>
				<gearSize controller="state" pages="0,1" values="80,30,1,1|90,40,1,1" tween="false" ease="Linear" duration="0.6" delay="0.25"/>
			</text>
			<component id="instance" name="instance" src="page" xy="0,0" size="100,100" controller="style,1"/>
		</displayList>
	</component>`,
	);
	const runtime = createBackendRuntime({ allowedProjectRoots: [directory] });
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	try {
		t.is(opened.data.uamFidelity, 'full');
		const transaction = {
			sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps' as const,
					selector: { packageId: 'pkg001', componentResourceId: 'host', displayNodeId: 'title' },
					props: { position: { x: 20, y: 30 } },
				},
			],
		};
		t.true((await runtime.preflightTransaction(transaction)).ok);
		t.true((await runtime.applyTransaction(transaction)).ok);
		const saved = await runtime.saveSession({ sessionId, expectedRevision: 1 });
		assert(saved.ok);
		t.false(saved.data.dirty);
	} finally {
		await runtime.closeSession({ sessionId });
	}
	const doc = await new NodeIO().readProject(fairyPath);
	const host = doc.getRoot().getPackage('Main')!.getComponent('Host')!;
	const title = host.getChildById('title') as ReturnType<typeof doc.createGTextField>;
	t.deepEqual([title.getX(), title.getY()], [20, 30]);
	t.deepEqual(
		title
			.listGears()
			.sort((a, b) => a.getGearType() - b.getGearType())
			.map((gear) => [gear.getTween(), gear.getTweenDelay(), gear.getTweenDuration(), gear.getEaseType()]),
		[
			[false, 0.25, 0.6, 0],
			[true, 0.75, 0.3, 5],
		],
	);
	const instance = host.getChildById('instance');
	assert(instance && 'getControllerOverrides' in instance);
	t.is((instance as ReturnType<typeof doc.createGComponent>).getControllerOverrides(), 'style,1');
	const reopened = await runtime.openSession({ projectPath: fairyPath });
	assert(reopened.ok);
	t.is(reopened.data.uamFidelity, 'full');
	await runtime.closeSession({ sessionId: reopened.data.sessionId });
});

test('loader group survives a sibling edit', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-loader-group-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const fairyPath = path.join(directory, 'Project.fairy');
	const assets = path.join(directory, 'assets', 'Main');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(fairyPath, '<projectDescription id="groups" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		'<packageDescription id="pkg001"><resources><component id="host" name="Host.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	const hostPath = path.join(assets, 'Host.xml');
	const source = `<component size="100,100"><displayList>
		<group id="g1" name="top" xy="0,0" size="30,30"/>
		<loader id="icon" name="icon" group="g1" xy="0,0" size="10,10"/>
		<loader3D id="fx" name="fx" group="g1" xy="10,0" size="10,10"/>
		<loader id="free" name="free" xy="20,0" size="10,10"/>
		<loader3D id="free3D" name="free3D" xy="30,0" size="10,10"/>
		<text id="title" name="title" xy="0,40" size="80,30" text="Title"/>
	</displayList></component>`;
	await fs.writeFile(hostPath, source);
	const runtime = createBackendRuntime({ allowedProjectRoots: [directory] });
	const selector = (displayNodeId: string) => ({ packageId: 'pkg001', componentResourceId: 'host', displayNodeId });
	const readNode = (sessionId: string, id: string) => {
		const result = runtime.queryEntity({ sessionId, target: { kind: 'displayNode', selector: selector(id) } });
		assert(result.ok && result.data.entity.kind === 'displayNode');
		return result.data.entity.properties;
	};
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	const members = ['g1', 'icon', 'fx', 'free', 'free3D'];
	const before = members.map((id) => readNode(sessionId, id));
	try {
		t.is(opened.data.uamFidelity, 'full');
		t.like(before[0], { kind: 'group' });
		t.like(before[1], { kind: 'loader', group: 'g1' });
		t.like(before[2], { kind: 'loader3D', group: 'g1' });
		for (const node of before.slice(3)) t.false('group' in node);
		const rejected = await runtime.applyTransaction({
			sessionId,
			expectedRevision: 0,
			operations: [{ kind: 'detachDisplayNode', selector: selector('g1') }],
		});
		assert(!rejected.ok);
		t.is(rejected.error.code, 'transaction_unsupported');
		t.deepEqual(
			members.map((id) => readNode(sessionId, id)),
			before,
		);
		t.is(await fs.readFile(hostPath, 'utf8'), source);
		const transaction = {
			sessionId,
			expectedRevision: 0,
			operations: [
				{ kind: 'setDisplayNodeProps' as const, selector: selector('title'), props: { text: 'Edited' } },
			],
		};
		t.true((await runtime.preflightTransaction(transaction)).ok);
		t.true((await runtime.applyTransaction(transaction)).ok);
		const validation = runtime.validateSession({ sessionId });
		assert(validation.ok);
		t.is(validation.data.status, 'valid');
		t.true(validation.data.complete);
		const saved = await runtime.saveSession({ sessionId, expectedRevision: 1 });
		assert(saved.ok);
		t.false(saved.data.dirty);
	} finally {
		await runtime.closeSession({ sessionId });
	}
	const reopened = await runtime.openSession({ projectPath: fairyPath });
	assert(reopened.ok);
	try {
		t.is(reopened.data.uamFidelity, 'full');
		t.deepEqual(
			members.map((id) => readNode(reopened.data.sessionId, id)),
			before,
		);
		t.like(readNode(reopened.data.sessionId, 'title'), { kind: 'text', text: 'Edited' });
	} finally {
		await runtime.closeSession({ sessionId: reopened.data.sessionId });
	}
	const xml = await fs.readFile(hostPath, 'utf8');
	t.deepEqual(xml.match(/\bgroup="[^"]*"/g), ['group="g1"', 'group="g1"']);
	const after = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
	t.deepEqual(validateUamProject(after), []);
});

test('unrepresented resource attributes allow inspection but block clean, dirty and copied sessions', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unsupported-attributes-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const fairyPath = path.join(directory, 'Project.fairy');
	const assets = path.join(directory, 'assets', 'Main');
	const branch = path.join(directory, 'assets_night', 'Main');
	await fs.mkdir(assets, { recursive: true });
	await fs.mkdir(branch, { recursive: true });
	await fs.writeFile(fairyPath, '<projectDescription id="attributes" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		`<packageDescription id="pkg"><resources>
		<font id="face" name="Face.ttf" renderMode="sdfaa" samplePointSize="60" italicStyle="18" boldWeight="0" atlasPadding="9"/>
		<component id="host" name="Host.xml"/>
	</resources></packageDescription>`,
	);
	await fs.writeFile(path.join(assets, 'Face.ttf'), 'font probe');
	await fs.writeFile(
		path.join(assets, 'Host.xml'),
		'<component size="20,20"><displayList><text id="title" name="title" xy="0,0" text="Title"/></displayList></component>',
	);
	await fs.writeFile(
		path.join(branch, 'package_branch.xml'),
		'<branchDescription><resources><image id="icon" name="Icon.svg" disableTrim="true"/></resources></branchDescription>',
	);
	await fs.writeFile(path.join(branch, 'Icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
	const snapshot = async () =>
		Promise.all(
			(await fs.readdir(directory, { recursive: true, withFileTypes: true })).map(async (entry) => {
				const file = path.join(entry.parentPath, entry.name);
				return [file, entry.isDirectory() ? null : await fs.readFile(file)];
			}),
		);
	const sourceBefore = await snapshot();
	const base = createNodeBackendFileSystem();
	let targetProbes = 0;
	const fileSystem = {
		...base,
		resolvePath: async (file: string) => {
			targetProbes++;
			return base.resolvePath(file);
		},
	};
	const runtime = createBackendRuntime({ fileSystem, allowedProjectRoots: [directory] });
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const { sessionId } = opened.data;
	const copy = path.join(directory, 'copy.fairy');
	try {
		t.is(opened.data.uamFidelity, 'unsupported');
		const state = runtime.readSessionState({ sessionId, expectedRevision: 0 });
		assert(state.ok);
		t.false(state.data.readComplete);
		t.is(state.data.project.unsupportedResourceAttributes?.length, 4);
		t.like(state.data.project.packages[0]!.resources[0]!, {
			kind: 'font',
			metadata: { renderMode: 'sdfaa', samplePointSize: 60 },
		});
		t.deepEqual(
			state.data.readDiagnostics.map(({ code, path }) => [code, path]),
			[
				['unsupported_resource_attribute', 'assets/Main/package.xml#resources[0].italicStyle'],
				['unsupported_resource_attribute', 'assets/Main/package.xml#resources[0].boldWeight'],
				['unsupported_resource_attribute', 'assets/Main/package.xml#resources[0].atlasPadding'],
				['unsupported_resource_attribute', 'assets_night/Main/package_branch.xml#resources[0].disableTrim'],
			],
		);
		const validation = runtime.validateSession({ sessionId });
		assert(validation.ok);
		t.false(validation.data.complete);
		t.is(validation.data.status, 'incomplete');
		t.is(validation.data.diagnostics.length, 4);
		targetProbes = 0;
		const clean = await runtime.saveSession({ sessionId, expectedRevision: 0, targetPath: fairyPath });
		assert(!clean.ok);
		t.is(clean.error.code, 'uam_fidelity_unsupported');
		const stale = { sessionId, expectedRevision: 1, targetPath: copy };
		for (const result of [await runtime.saveSession(stale), await runtime.materializeSession(stale)]) {
			assert(!result.ok);
			t.is(result.error.code, 'stale_write');
		}
		t.is(targetProbes, 0);
		const draft = await runtime.applyTransaction({
			sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'detachDisplayNode',
					selector: { packageId: 'pkg', componentResourceId: 'host', displayNodeId: 'title' },
				},
			],
		});
		assert(draft.ok);
		const beforeSave = runtime.readSessionState({ sessionId, expectedRevision: 1 });
		assert(beforeSave.ok);
		t.true(beforeSave.data.dirty);
		t.deepEqual(
			beforeSave.data.project.unsupportedResourceAttributes,
			state.data.project.unsupportedResourceAttributes,
		);
		targetProbes = 0;
		const dirty = await runtime.saveSession({ sessionId, expectedRevision: 1, targetPath: fairyPath });
		assert(!dirty.ok);
		t.is(dirty.error.code, 'uam_fidelity_unsupported');
		const exported = await runtime.materializeSession({ sessionId, expectedRevision: 1, targetPath: copy });
		assert(!exported.ok);
		t.is(exported.error.code, 'uam_fidelity_unsupported');
		t.is(targetProbes, 0);
		const afterSave = runtime.readSessionState({ sessionId, expectedRevision: 1 });
		assert(afterSave.ok);
		t.deepEqual(afterSave.data, beforeSave.data);
	} finally {
		await runtime.closeSession({ sessionId });
	}
	const project = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
	const memory = runtime.openProjectSession({ project: structuredClone(project) });
	assert(memory.ok);
	try {
		t.is(memory.data.uamFidelity, 'unsupported');
		const sessionId = memory.data.sessionId;
		const state = runtime.readSessionState({ sessionId });
		assert(state.ok);
		t.false(state.data.readComplete);
		t.is(state.data.project.unsupportedResourceAttributes?.length, 4);
		t.is(state.data.readDiagnostics.length, 4);
		const stale = await runtime.saveSession({ sessionId, expectedRevision: 1 });
		assert(!stale.ok);
		t.is(stale.error.code, 'stale_write');
		const refused = await runtime.saveSession({ sessionId, expectedRevision: 0 });
		assert(!refused.ok);
		t.is(refused.error.code, 'uam_fidelity_unsupported');
		const result = await runtime.materializeSession({
			sessionId,
			expectedRevision: 0,
			storage: { fairyPath: copy, fileSystem },
		});
		assert(!result.ok);
		t.is(result.error.code, 'uam_fidelity_unsupported');
	} finally {
		await runtime.closeSession({ sessionId: memory.data.sessionId });
	}
	t.deepEqual(await snapshot(), sourceBefore);
});

test('foreign image edit and rename save and reopen without rebinding an equal local id', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-foreign-image-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const fairyPath = path.join(directory, 'Project.fairy');
	await fs.writeFile(fairyPath, '<projectDescription id="collision" type="Unity" version="3.0"/>');
	const red = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVR4nGP4z8DwHx9mGBkKAMLXf4EvceABAAAAAElFTkSuQmCC',
		'base64',
	);
	const blue = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVR4nGNgYPj/Hz8eEQoAQ1d/gZtbdTsAAAAASUVORK5CYII=',
		'base64',
	);
	for (const [id, bytes] of [
		['A', red],
		['B', blue],
	] as const) {
		const dir = path.join(directory, 'assets', id);
		await fs.mkdir(dir, { recursive: true });
		const host = id === 'A' ? '<component id="host" name="Host.xml" path="/" exported="true"/>' : '';
		await fs.writeFile(
			path.join(dir, 'package.xml'),
			`<packageDescription id="${id}"><resources><image id="icon" name="icon.png" path="/" exported="true"/>${host}</resources></packageDescription>`,
		);
		await fs.writeFile(path.join(dir, 'icon.png'), bytes);
	}
	const hostPath = path.join(directory, 'assets', 'A', 'Host.xml');
	const source =
		'<component size="8,8"><displayList><image id="n0" name="image" xy="0,0" src="icon" fileName="icon.png"/></displayList></component>';
	await fs.writeFile(hostPath, source);
	const runtime = createBackendRuntime({ allowedProjectRoots: [directory] });
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	const selector = { packageId: 'A', componentResourceId: 'host', displayNodeId: 'n0' };
	const resource = { packageId: 'B', resourceId: 'icon' };
	const edit = { kind: 'setDisplayNodeProps' as const, selector, props: { resource } };
	try {
		t.is(opened.data.uamFidelity, 'full');
		const rejected = await runtime.applyTransaction({
			sessionId,
			expectedRevision: 0,
			operations: [edit, { kind: 'setResourceExported', selector: resource, exported: false }],
		});
		t.false(rejected.ok);
		t.is(await fs.readFile(hostPath, 'utf8'), source);
		const transaction = {
			sessionId,
			expectedRevision: 0,
			operations: [edit, { kind: 'renameResource' as const, selector: resource, newName: 'blue' }],
		};
		t.true((await runtime.preflightTransaction(transaction)).ok);
		t.true((await runtime.applyTransaction(transaction)).ok);
		t.false((await runtime.applyTransaction(transaction)).ok);
		const validation = runtime.validateSession({ sessionId });
		assert(validation.ok);
		t.is(validation.data.status, 'valid');
		t.true(validation.data.complete);
		t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	} finally {
		await runtime.closeSession({ sessionId });
	}
	const reopened = await runtime.openSession({ projectPath: fairyPath });
	assert(reopened.ok);
	try {
		t.is(reopened.data.uamFidelity, 'full');
		const result = runtime.queryEntity({
			sessionId: reopened.data.sessionId,
			target: { kind: 'displayNode', selector },
		});
		assert(result.ok && result.data.entity.kind === 'displayNode');
		t.like(result.data.entity.properties, { kind: 'image', resource, fileName: 'blue.png' });
		const project = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
		for (const [id, bytes] of [
			['A', red],
			['B', blue],
		] as const) {
			const image = project.packages.find((pkg) => pkg.id === id)!.resources.find((item) => item.id === 'icon');
			assert(image?.kind === 'image');
			t.deepEqual(image.sourceBytes, new Uint8Array(bytes));
		}
	} finally {
		await runtime.closeSession({ sessionId: reopened.data.sessionId });
	}
});

test('foreign image rename must not create a private implicit branch link on reopen', async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-image-branch-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const fairyPath = path.join(directory, 'Project.fairy');
	const main = path.join(directory, 'assets', 'Main');
	const shared = path.join(directory, 'assets', 'Shared');
	const dark = path.join(directory, 'assets_dark', 'Shared');
	for (const dir of [main, shared, dark]) await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(fairyPath, '<projectDescription id="branch" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(main, 'package.xml'),
		'<packageDescription id="A"><resources><component id="host" name="Host.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(
		path.join(main, 'Host.xml'),
		'<component size="8,8"><displayList><image id="n0" name="image" xy="0,0" src="icon" pkg="B" fileName="blue.svg"/></displayList></component>',
	);
	await fs.writeFile(
		path.join(shared, 'package.xml'),
		'<packageDescription id="B"><resources><image id="icon" name="blue.svg" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(
		path.join(dark, 'package_branch.xml'),
		'<branchDescription><resources><image id="variant" name="night.svg" path="/"/></resources></branchDescription>',
	);
	const svg = (color: string) =>
		`<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${color}"/></svg>`;
	await fs.writeFile(path.join(shared, 'blue.svg'), svg('blue'));
	await fs.writeFile(path.join(dark, 'night.svg'), svg('black'));
	const runtime = createBackendRuntime({ allowedProjectRoots: [directory] });
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	try {
		const hydrated = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
		const base = hydrated.packages.find((pkg) => pkg.id === 'B')!.resources.find((item) => item.id === 'icon');
		assert(base?.kind === 'image');
		const variant = {
			...base,
			id: 'private',
			name: 'different',
			branch: 'dark',
			branchItemIds: [],
			exported: false,
		};
		delete variant.sourcePath;
		const addition = {
			sessionId,
			expectedRevision: 0,
			operations: [{ kind: 'addResource' as const, selector: { packageId: 'B' }, resource: variant }],
		};
		t.false((await runtime.preflightTransaction(addition)).ok);
		t.false((await runtime.applyTransaction(addition)).ok);
		t.deepEqual((await fs.readdir(dark)).sort(), ['night.svg', 'package_branch.xml']);
		const rename = {
			kind: 'renameResource' as const,
			selector: { packageId: 'B', resourceId: 'icon' },
			newName: 'night',
		};
		const bad = { sessionId, expectedRevision: 0, operations: [rename] };
		t.false((await runtime.preflightTransaction(bad)).ok);
		t.false((await runtime.applyTransaction(bad)).ok);
		t.is(await fs.readFile(path.join(shared, 'blue.svg'), 'utf8'), svg('blue'));
		const repaired = await runtime.applyTransaction({
			sessionId,
			expectedRevision: 0,
			operations: [
				rename,
				{ kind: 'setResourceExported', selector: { packageId: 'B', resourceId: 'variant' }, exported: true },
			],
		});
		assert(repaired.ok);
		const validation = runtime.validateSession({ sessionId });
		assert(validation.ok);
		t.like(validation.data, { status: 'valid', complete: true });
		t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	} finally {
		await runtime.closeSession({ sessionId });
	}
	const reopened = await runtime.openSession({ projectPath: fairyPath });
	assert(reopened.ok);
	try {
		const validation = runtime.validateSession({ sessionId: reopened.data.sessionId });
		assert(validation.ok);
		t.like(validation.data, { status: 'valid', complete: true });
		const project = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
		const pkg = project.packages.find((pkg) => pkg.id === 'B')!;
		t.deepEqual(pkg.branchNames, ['dark']);
		t.deepEqual(pkg.resources.find((item) => item.id === 'icon')!.branchItemIds, ['variant']);
	} finally {
		await runtime.closeSession({ sessionId: reopened.data.sessionId });
	}
});

test('clean TTF and image attributes survive a revision-checked edit and fresh Backend session', async (t) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-clean-attributes-'));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const projectPath = path.join(root, 'Project.fairy');
	const assets = path.join(root, 'assets', 'Main');
	await fs.mkdir(assets, { recursive: true });
	await fs.writeFile(projectPath, '<projectDescription id="clean" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(assets, 'package.xml'),
		`<packageDescription id="pkg"><resources>
		<font id="face" name="Face.ttf" renderMode="sdfaa" samplePointSize="60"/>
		<image id="icon" name="Icon.svg" qualityOption="source" duplicatePadding="true"/>
	</resources><publish name="Main"><atlas index="0" name="atlasPadding"/></publish></packageDescription>`,
	);
	await fs.writeFile(path.join(assets, 'Face.ttf'), 'font probe');
	await fs.writeFile(path.join(assets, 'Icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
	for (const reopened of [false, true]) {
		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath });
		assert(opened.ok);
		const { sessionId } = opened.data;
		try {
			t.is(opened.data.uamFidelity, 'full');
			t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
			const state = runtime.readSessionState({ sessionId, expectedRevision: 0 });
			assert(state.ok);
			const resources = state.data.project.packages[0]!.resources;
			t.like(resources[0], { kind: 'font', metadata: { renderMode: 'sdfaa', samplePointSize: 60 } });
			t.like(resources[1], {
				kind: 'image',
				favorite: reopened,
				image: { qualityOption: 'source', duplicatePadding: true },
			});
			if (reopened) continue;
			const input = {
				sessionId,
				expectedRevision: 0,
				operations: [
					{
						kind: 'setResourceFavorite' as const,
						selector: { packageId: 'pkg', resourceId: 'icon' },
						favorite: true,
					},
				],
			};
			t.true((await runtime.applyTransaction(input)).ok);
			t.false((await runtime.applyTransaction(input)).ok);
			t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
			t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
		} finally {
			await runtime.closeSession({ sessionId });
		}
	}
});
