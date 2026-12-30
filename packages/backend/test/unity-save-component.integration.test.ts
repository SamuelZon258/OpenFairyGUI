import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type ExecutionContext } from 'ava';
import sharp from 'sharp';
import { ProjectType, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { readProjectAsUam, type UamProject } from '@openfairygui/core/uam';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import { createNodeBackendRuntime } from '../src/node.js';

const main = { packageId: 'pkg001', componentResourceId: 'cmp001' };
const details = { packageId: 'pkg001', componentResourceId: 'cmp002' };
const mainXml = path.join('assets', 'Main', 'MainView.xml');
const detailsXml = path.join('assets', 'Main', 'Details.xml');
const original = ['Title', 'Details', 'Notes'];
const edited = ['Overview', 'Breakdown', 'Notes'];
const pending = { revision: 2, lastSavedRevision: 0, dirty: true };
const clean = { revision: 2, lastSavedRevision: 2, dirty: false };

async function snapshot(root: string) {
	const bytes: Record<string, Buffer> = {};
	const stamps: Record<string, { ino: bigint; mtimeNs: bigint }> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		const file = path.join(entry.parentPath, entry.name);
		const relative = path.relative(root, file);
		bytes[relative] = await fs.readFile(file);
		const { ino, mtimeNs } = await fs.stat(file, { bigint: true });
		stamps[relative] = { ino, mtimeNs };
	}
	return { bytes, stamps };
}

function titles(project: UamProject) {
	const pkg = project.packages.find((item) => item.id === 'pkg001');
	assert(pkg);
	return ['cmp001', 'cmp002', 'cmp003'].map((id) => {
		const view = pkg.resources.find((item) => item.id === id);
		assert(view?.kind === 'component');
		const node = view.component.displayList.find((item) => item.id === 'n1');
		assert(node?.kind === 'text');
		return node.text;
	});
}

async function editTwoComponents(t: ExecutionContext) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-save-component-')));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const fairyPath = path.join(root, 'Project.fairy');
	const project = createMinimalUamProject('SaveComponent');
	project.projectType = ProjectType.Unity;
	const resources = project.packages[0].resources;
	const [image, view] = resources;
	assert(image.kind === 'image' && view.kind === 'component');
	image.sourceBytes = await sharp({ create: { width: 320, height: 180, channels: 4, background: '#112233' } })
		.png()
		.toBuffer();
	for (const [id, name] of [
		['cmp002', 'Details'],
		['cmp003', 'Notes'],
	]) {
		const copy = structuredClone(view);
		const title = copy.component.displayList.find((node) => node.id === 'n1');
		assert(title?.kind === 'text');
		title.text = name;
		resources.push({ ...copy, id, name });
	}
	await writeProjectFromUam(new NodeIO(), project, fairyPath);
	const before = await snapshot(root);
	t.regex(before.bytes[mainXml].toString(), /text="Title"/);
	t.regex(before.bytes[detailsXml].toString(), /text="Details"/);
	const mainEdit = {
		[mainXml]: Buffer.from(before.bytes[mainXml].toString().replace('text="Title"', 'text="Overview"')),
	};
	const detailsEdit = {
		[detailsXml]: Buffer.from(before.bytes[detailsXml].toString().replace('text="Details"', 'text="Breakdown"')),
	};
	const runtime = createNodeBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	t.true(opened.data.lockHeld);

	function checkLive(revision: number, lastSavedRevision: number, expected = edited) {
		const state = runtime.readSessionState({ sessionId, expectedRevision: revision });
		assert(state.ok);
		t.like(state.data, {
			revision,
			lastSavedRevision,
			dirty: revision !== lastSavedRevision,
			uamFidelity: 'full',
			readComplete: true,
		});
		t.deepEqual(titles(state.data.project), expected);
		return state.data.project;
	}
	async function checkDisk(expectedBytes: Record<string, Buffer>, expected: string[]) {
		t.deepEqual((await snapshot(root)).bytes, expectedBytes);
		const reread = await readProjectAsUam(new NodeIO(), fairyPath);
		t.is(reread.projectType, ProjectType.Unity);
		t.is(reread.projectId, 'SaveComponent');
		t.deepEqual(titles(reread), expected);
	}
	async function edit(expectedRevision: number, component: typeof main, text: string) {
		const selector = { ...component, displayNodeId: 'n1' };
		const transaction = {
			sessionId,
			expectedRevision,
			operations: [{ kind: 'setDisplayNodeProps' as const, selector, props: { text } }],
		};
		assert((await runtime.preflightTransaction(transaction)).ok);
		assert((await runtime.applyTransaction(transaction)).ok);
	}
	checkLive(0, 0, original);
	await edit(0, main, 'Overview');
	checkLive(1, 0, ['Overview', 'Details', 'Notes']);
	await edit(1, details, 'Breakdown');
	checkLive(2, 0);
	t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
	t.deepEqual(await snapshot(root), before);
	await checkDisk(before.bytes, original);
	return { root, before, mainEdit, detailsEdit, runtime, sessionId, checkLive, checkDisk };
}

test('saveComponent writes only the second dirty Unity component, skips its repeat and saves the last pending component', async (t) => {
	const { root, before, mainEdit, detailsEdit, runtime, sessionId, checkLive, checkDisk } =
		await editTwoComponents(t);
	const input = { sessionId, expectedRevision: 2, selector: details };
	const saved = await runtime.saveComponent(input);
	t.like(saved, { ok: true, data: { ...pending, selector: details, written: true } });
	checkLive(2, 0);
	await checkDisk({ ...before.bytes, ...detailsEdit }, ['Title', 'Breakdown', 'Notes']);

	const partial = await snapshot(root);
	t.deepEqual(partial.stamps, { ...before.stamps, [detailsXml]: partial.stamps[detailsXml] });
	const repeated = await runtime.saveComponent(input);
	t.like(repeated, { ok: true, data: { ...pending, selector: details, written: false } });
	t.deepEqual(await snapshot(root), partial);
	checkLive(2, 0);

	const last = await runtime.saveComponent({ ...input, selector: main });
	t.like(last, { ok: true, data: { ...clean, selector: main, written: true } });
	checkLive(2, 2);
	await checkDisk({ ...before.bytes, ...mainEdit, ...detailsEdit }, edited);
	const complete = await snapshot(root);
	t.deepEqual(complete.stamps, { ...partial.stamps, [mainXml]: complete.stamps[mainXml] });
});

test('saveComponent can save the first Unity edit before the second and repeat after the session is clean', async (t) => {
	const { root, before, mainEdit, detailsEdit, runtime, sessionId, checkLive, checkDisk } =
		await editTwoComponents(t);
	const input = { sessionId, expectedRevision: 2 };
	const first = await runtime.saveComponent({ ...input, selector: main });
	t.like(first, { ok: true, data: { ...pending, selector: main, written: true } });
	checkLive(2, 0);
	await checkDisk({ ...before.bytes, ...mainEdit }, ['Overview', 'Details', 'Notes']);

	const last = await runtime.saveComponent({ ...input, selector: details });
	t.like(last, { ok: true, data: { ...clean, selector: details, written: true } });
	checkLive(2, 2);
	await checkDisk({ ...before.bytes, ...mainEdit, ...detailsEdit }, edited);
	const complete = await snapshot(root);
	const repeated = await runtime.saveComponent({ ...input, selector: details });
	t.like(repeated, { ok: true, data: { ...clean, selector: details, written: false } });
	t.deepEqual(await snapshot(root), complete);
	checkLive(2, 2);
});

test('saveSession persists remaining Unity edits after saveComponent', async (t) => {
	const { before, mainEdit, detailsEdit, runtime, sessionId, checkLive, checkDisk } = await editTwoComponents(t);
	const input = { sessionId, expectedRevision: 2 };
	const partial = await runtime.saveComponent({ ...input, selector: details });
	t.like(partial, { ok: true, data: { ...pending, selector: details, written: true } });
	checkLive(2, 0);
	await checkDisk({ ...before.bytes, ...detailsEdit }, ['Title', 'Breakdown', 'Notes']);
	const saved = await runtime.saveSession(input);
	t.like(saved, { ok: true, data: clean });
	checkLive(2, 2);
	await checkDisk({ ...before.bytes, ...mainEdit, ...detailsEdit }, edited);
});

test('saveComponent rejects stale revisions and unknown sessions or selectors without writing Unity files', async (t) => {
	const { root, before, runtime, sessionId, checkLive } = await editTwoComponents(t);
	const input = { sessionId, expectedRevision: 2, selector: details };
	const stale = await runtime.saveComponent({ ...input, expectedRevision: 1 });
	t.like(stale, { ok: false, error: { code: 'stale_write', expectedRevision: 1, actualRevision: 2 } });
	t.deepEqual(await snapshot(root), before);
	const unknown = await runtime.saveComponent({ ...input, sessionId: 'missing' });
	t.like(unknown, { ok: false, error: { code: 'session_not_found' } });
	t.deepEqual(await snapshot(root), before);
	for (const selector of [
		{ ...details, packageId: 'missing' },
		{ ...details, componentResourceId: 'missing' },
	]) {
		const rejected = await runtime.saveComponent({ ...input, selector });
		t.false(rejected.ok);
		t.deepEqual(await snapshot(root), before);
		checkLive(2, 0);
	}
});

test('saveComponent rejects a mixed Unity text and visibility edit even when saving the other component', async (t) => {
	const { root, before, runtime, sessionId, checkLive } = await editTwoComponents(t);
	const selector = { ...main, displayNodeId: 'n1' };
	const mixed = await runtime.applyTransaction({
		sessionId,
		expectedRevision: 2,
		operations: [{ kind: 'setDisplayNodeProps', selector, props: { text: 'Hidden', visible: false } }],
	});
	assert(mixed.ok);
	const expected = ['Hidden', 'Breakdown', 'Notes'];
	const live = checkLive(3, 0, expected);
	const rejected = await runtime.saveComponent({ sessionId, expectedRevision: 3, selector: details });
	t.false(rejected.ok);
	t.deepEqual(await snapshot(root), before);
	t.deepEqual(checkLive(3, 0, expected), live);
});

test('saveComponent preserves external Unity XML changes and both pending edits on failure', async (t) => {
	const { root, before, runtime, sessionId, checkLive, checkDisk } = await editTwoComponents(t);
	const external = Buffer.from(before.bytes[detailsXml].toString().replace('text="Details"', 'text="External"'));
	await fs.writeFile(path.join(root, detailsXml), external);
	const drifted = await snapshot(root);
	await checkDisk({ ...before.bytes, [detailsXml]: external }, ['Title', 'External', 'Notes']);
	const rejected = await runtime.saveComponent({ sessionId, expectedRevision: 2, selector: details });
	t.false(rejected.ok);
	t.deepEqual(await snapshot(root), drifted);
	checkLive(2, 0);
});
