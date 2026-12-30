import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type ExecutionContext } from 'ava';
import { createNodeBackendFileSystem } from '../src/node.js';
import { createCapabilities } from '../src/runtime/capabilities.js';
import { CacheService } from '../src/services/cache-service.js';
import { resolveComponentSaveTarget } from '../src/services/component-save-baseline.js';
import { EventService } from '../src/services/event-service.js';
import { RuntimeService } from '../src/services/runtime-service.js';
import { SessionOperationQueue } from '../src/services/session-operation-queue.js';
import { SessionRegistry } from '../src/services/session-registry.js';

const fairy = '\uFEFF<projectDescription id="example" type="Unity" version="6"/>\r\n';
const panel =
	'\uFEFF<component size="100,100">\r\n<displayList><text id="title" name="text" xy="0,0" size="80,20" text="你好"/></displayList>\r\n</component>';
const other = '<component size="20,20"/>';
const descriptor =
	'<packageDescription id="pkg"><resources><component id="panel" name="Panel.XML" path="/Views/"/><component id="other" name="Other.xml" path="/"/><misc id="data" name="Data.xml" path="/"/></resources></packageDescription>';

const selector = { packageId: 'pkg', componentResourceId: 'panel' };

async function open(
	t: ExecutionContext,
	options: {
		unsupported?: boolean;
		descriptor?: string;
		panel?: string | Buffer;
		alias?: boolean;
		extraFairy?: boolean;
		secondPackage?: boolean;
		swapComponentPaths?: 'during' | 'after';
	} = {},
) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-component-baseline-')));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const fairyPath = path.join(root, 'Example.fairy');
	const pkg = path.join(root, 'assets', 'Main');
	const descriptorPath = path.join(pkg, 'package.xml');
	const panelPath = path.join(pkg, 'Views', 'Panel.XML');
	const otherPath = path.join(pkg, 'Other.xml');
	const dataPath = path.join(pkg, 'Data.xml');
	await fs.mkdir(path.dirname(panelPath), { recursive: true });
	await fs.writeFile(fairyPath, fairy);
	if (options.extraFairy) await fs.writeFile(path.join(root, 'Another.fairy'), fairy);
	await fs.writeFile(descriptorPath, options.descriptor ?? descriptor);
	await fs.writeFile(panelPath, options.panel ?? panel);
	await fs.writeFile(otherPath, other);
	await fs.writeFile(dataPath, new Uint8Array([0xff, 0]));
	if (options.secondPackage) {
		const dir = path.join(root, 'assets', 'Extra');
		await fs.mkdir(dir);
		await fs.writeFile(
			path.join(dir, 'package.xml'),
			'<packageDescription id="extra"><resources><component id="panel" name="Other.xml" path="/"/></resources></packageDescription>',
		);
		await fs.writeFile(path.join(dir, 'Other.xml'), other);
	}
	const raw: [string, Buffer][] = [];
	const text: string[] = [];
	const fileSystem = createNodeBackendFileSystem();
	if (options.unsupported) delete fileSystem.replaceComponentFile;
	if (options.alias) {
		const resolvePath = fileSystem.resolvePath;
		fileSystem.resolvePath = (file) => resolvePath(file === panelPath ? otherPath : file);
	}
	if (options.swapComponentPaths) {
		const { join } = fileSystem;
		fileSystem.join = (...parts) => {
			const file = join(...parts);
			const bothRead = [panelPath, otherPath].every((target) => raw.some(([read]) => read === target));
			if (bothRead !== (options.swapComponentPaths === 'after')) return file;
			if (file === panelPath) return otherPath;
			if (file === otherPath) return panelPath;
			return file;
		};
	}
	fileSystem.readFileRaw = async (file) => {
		const data = await fs.readFile(file);
		raw.push([file, data]);
		return data;
	};
	fileSystem.readFile = async (file) => {
		text.push(file);
		return fs.readFile(file, 'utf8');
	};
	const sessions = new SessionRegistry(2);
	const lookup = (id: string) => sessions.get(id);
	const events = new EventService(lookup);
	const runtime = new RuntimeService(
		{ sessions, fileSystem, capabilities: createCapabilities() },
		new CacheService(lookup, events),
		events,
		new SessionOperationQueue(),
	);
	const opened = await runtime.openSession({ projectPath: path.relative(process.cwd(), fairyPath) });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const session = sessions.get(sessionId)!;
	return { session, runtime, sessions, fairyPath, descriptorPath, panelPath, otherPath, dataPath, text, raw };
}

test('openSession takes the component save baseline from the one locked import, not a second read', async (t) => {
	const { session, fairyPath, descriptorPath, panelPath, otherPath, dataPath, text, raw } = await open(t);
	t.is(session.uamFidelity, 'full');
	t.true(session.readComplete);
	assert(session.componentSaveBaseline);
	t.deepEqual(
		[...session.componentSaveBaseline.bytes.keys()].sort(),
		[fairyPath, descriptorPath, panelPath, otherPath].sort(),
	);
	t.deepEqual(text, []);
	t.deepEqual(raw.map(([file]) => file).sort(), [fairyPath, descriptorPath, panelPath, otherPath, dataPath].sort());
	const view = session.project.packages[0].resources.find((r) => r.id === 'panel');
	assert(view?.kind === 'component');
	t.like(view.component.displayList[0], { text: '你好' });
	for (const [, buffer] of raw) buffer.fill(0);
	const target = resolveComponentSaveTarget(session, selector);
	assert(target);
	t.is(target.targetPath, panelPath);
	const guards = [
		{ path: fairyPath, bytes: new TextEncoder().encode(fairy) },
		{ path: descriptorPath, bytes: new TextEncoder().encode(descriptor) },
		{ path: panelPath, bytes: new TextEncoder().encode(panel) },
	];
	t.deepEqual(target.guards, guards);
	for (const guard of target.guards) guard.bytes.fill(1);
	t.deepEqual(resolveComponentSaveTarget(session, selector)?.guards, guards);
	const otherSelector = { ...selector, componentResourceId: 'other' };
	const sibling = resolveComponentSaveTarget(session, otherSelector);
	assert(sibling);
	const committed = Buffer.from(panel.replace('你好', 'world'));
	guards[2].bytes = new Uint8Array(committed);
	target.confirm(committed);
	committed.fill(2);
	t.deepEqual(resolveComponentSaveTarget(session, selector)?.guards, guards);
	t.deepEqual(resolveComponentSaveTarget(session, otherSelector)?.guards, sibling.guards);
});

test('unsupported adapters keep ordinary text reads, and bound memory sessions never acquire a baseline', async (t) => {
	const { session, fairyPath, descriptorPath, panelPath, otherPath, dataPath, text, raw, sessions, runtime } =
		await open(t, { unsupported: true });
	t.is(session.uamFidelity, 'full');
	t.is(session.componentSaveBaseline, undefined);
	t.deepEqual(text.sort(), [fairyPath, descriptorPath, panelPath, otherPath].sort());
	t.deepEqual(
		raw.map(([file]) => file),
		[dataPath],
	);
	const opened = runtime.openProjectSession({
		project: session.project,
		storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: `${fairyPath}.copy/Example.fairy` },
	});
	assert(opened.ok);
	const memory = sessions.get(opened.data.sessionId)!;
	t.is(memory.componentSaveBaseline, undefined);
	t.is(resolveComponentSaveTarget(memory, selector), undefined);
	await runtime.closeSession({ sessionId: memory.sessionId });
});

test('the package-qualified selector guards only its own descriptor when resource IDs repeat', async (t) => {
	const { session, fairyPath, descriptorPath, panelPath } = await open(t, { secondPackage: true });
	const extra = path.join(session.canonicalProjectPath, 'assets', 'Extra');
	const main = resolveComponentSaveTarget(session, selector);
	const sibling = resolveComponentSaveTarget(session, { ...selector, packageId: 'extra' });
	t.deepEqual(
		main?.guards.map((guard) => guard.path),
		[fairyPath, descriptorPath, panelPath],
	);
	t.deepEqual(
		sibling?.guards.map((guard) => guard.path),
		[fairyPath, path.join(extra, 'package.xml'), path.join(extra, 'Other.xml')],
	);
});

test('a second resources section cannot hide a second owner from the locked import', async (t) => {
	const shadow = '<resources><component id="shadow" name="Panel.XML" path="/Views/"/></resources>';
	const { session, raw, descriptorPath, panelPath } = await open(t, {
		descriptor: descriptor.replace('</packageDescription>', `${shadow}</packageDescription>`),
	});
	t.true(session.readComplete);
	t.is(session.uamFidelity, 'full');
	t.false(session.project.packages[0].resources.some((resource) => resource.id === 'shadow'));
	for (const path of [descriptorPath, panelPath]) t.is(raw.filter(([file]) => file === path).length, 1);
	t.is(session.componentSaveBaseline, undefined);
	t.is(resolveComponentSaveTarget(session, selector), undefined);
});

for (const when of ['during', 'after'] as const) {
	test(`swapping two owned paths ${when} the component reads cannot bind the wrong XML`, async (t) => {
		const { session, raw, panelPath, otherPath } = await open(t, { swapComponentPaths: when });
		t.true(session.readComplete);
		t.is(session.uamFidelity, 'full');
		const reads = raw.map(([file]) => file).filter((file) => file === panelPath || file === otherPath);
		t.deepEqual(reads, when === 'during' ? [otherPath, panelPath] : [panelPath, otherPath]);
		t.is(session.componentSaveBaseline, undefined);
		t.is(resolveComponentSaveTarget(session, selector), undefined);
	});
}

test('the original import fixes the target even if the same adapter later joins to another owned file', async (t) => {
	const { session, panelPath, otherPath } = await open(t);
	assert(session.fileSystem);
	const { join } = session.fileSystem;
	session.fileSystem.join = (...parts) => {
		const file = join(...parts);
		return file === panelPath ? otherPath : file;
	};
	t.is(resolveComponentSaveTarget(session, selector), undefined);
});

test('live ownership rejects an alternate-case folder alias even without another file read', async (t) => {
	const { session, panelPath } = await open(t);
	const [pkg] = session.project.packages;
	const resolveWithFolder = (path: string) => {
		const folders = [...pkg.folders, { path, branch: '', favorite: false, atlas: '' }];
		const project = { ...session.project, packages: [{ ...pkg, folders }] };
		return resolveComponentSaveTarget({ ...session, project }, selector);
	};
	t.is(resolveWithFolder('/Views/New/')?.targetPath, panelPath);
	t.is(resolveWithFolder('/views/New/'), undefined);
});

test('component save targets require the same live lock, binding, ownership and unchanged unbranched source', async (t) => {
	const { session } = await open(t);
	assert(session.fileSystem && session.sessionLock);
	for (const change of [
		{ fileSystem: { ...session.fileSystem } },
		{ sessionLock: { ...session.sessionLock } },
		{ fairyPath: session.fairyPath.toLowerCase() },
		{ canonicalProjectPath: session.canonicalProjectPath + '/elsewhere' },
		{ lockHeld: false },
		{ closed: true },
		{ readComplete: false },
		{ uamFidelity: 'unsupported' as const },
	])
		t.is(resolveComponentSaveTarget({ ...session, ...change }, selector), undefined);
	for (const id of ['otherMissing', 'package.xml', 'data', 'PANEL']) {
		t.is(resolveComponentSaveTarget(session, { ...selector, componentResourceId: id }), undefined);
	}
	const [pkg] = session.project.packages;
	const [view] = pkg.resources;
	for (const changed of [
		{ ...pkg, name: 'main' },
		{ ...pkg, resources: [...pkg.resources, view] },
		{ ...pkg, resources: pkg.resources.slice(1) },
		{ ...pkg, branchNames: ['night'] },
		{ ...pkg, folders: [...pkg.folders, { path: '/Views/panel.xml/', branch: '', favorite: false, atlas: '' }] },
		...[{ path: '/' }, { name: 'panel' }, { branch: 'night' }, { branchItemIds: ['alt'] }].map((changes) => ({
			...pkg,
			resources: [{ ...view, ...changes }, ...pkg.resources.slice(1)],
		})),
	]) {
		const project = { ...session.project, packages: [changed] };
		t.is(resolveComponentSaveTarget({ ...session, project }, selector), undefined);
	}
	t.is(
		resolveComponentSaveTarget({ ...session, project: { ...session.project, packages: [pkg, pkg] } }, selector),
		undefined,
	);
	t.is(
		resolveComponentSaveTarget({ ...session, project: { ...session.project, branches: ['night'] } }, selector),
		undefined,
	);
	t.truthy(resolveComponentSaveTarget(session, selector));
});

for (const [reason, options] of [
	['incomplete source', { panel: '<component>' }],
	[
		'malformed UTF-8',
		{
			panel: Buffer.concat([
				Buffer.from('<component size="1,1"><!--'),
				Buffer.from([0xff]),
				Buffer.from('--></component>'),
			]),
		},
	],
	['missing source', { descriptor: descriptor.replace('Panel.XML', 'Missing.XML') }],
	['duplicate target', { descriptor: descriptor.replace('Other.xml" path="/', 'Panel.XML" path="/Views/') }],
	['descriptor alias', { descriptor: descriptor.replace('Data.xml', 'package.xml') }],
	['traversal', { descriptor: descriptor.replace('/Views/', '/Views/../Views/') }],
	['canonical path mismatch', { alias: true }],
	['ambiguous project file', { extraFairy: true }],
] as const) {
	test(`ordinary session still opens but has no component save baseline for ${reason}`, async (t) => {
		const { session } = await open(t, options);
		if (reason === 'duplicate target' || reason === 'descriptor alias') t.is(session.uamFidelity, 'unsupported');
		if (
			reason === 'malformed UTF-8' ||
			reason === 'canonical path mismatch' ||
			reason === 'ambiguous project file'
		) {
			t.true(session.readComplete);
			t.is(session.uamFidelity, 'full');
		}
		t.is(session.componentSaveBaseline, undefined);
		t.is(resolveComponentSaveTarget(session, selector), undefined);
	});
}
