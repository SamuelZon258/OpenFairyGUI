import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type ExecutionContext } from 'ava';
import sharp from 'sharp';
import { ProjectType, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { normalizeUamProject, readProjectAsUam, type UamProject } from '@openfairygui/core/uam';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import type { BackendRuntime } from '../src/index.js';
import { createNodeBackendRuntime } from '../src/node.js';
import { createFailingFileSystem } from './helpers.js';

const component = path.join('assets', 'Main', 'MainView.xml');
const background = path.join('assets', 'Main', 'images', 'background.png');
const png = (color: string) =>
	sharp({ create: { width: 320, height: 180, channels: 4, background: color } })
		.png()
		.toBuffer();

async function snapshot(root: string) {
	const files: Record<string, Buffer> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		if (!entry.isDirectory()) files[path.relative(root, file)] = await fs.readFile(file);
	}
	return files;
}

async function openUnityProject(t: ExecutionContext, runtime: BackendRuntime, id: string) {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-save-')));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const root = path.join(directory, id);
	await fs.mkdir(root);
	const fairyPath = path.join(root, 'Project.fairy');
	const project = createMinimalUamProject(id);
	project.projectType = ProjectType.Unity;
	const resources = project.packages[0].resources;
	const image = resources[0];
	assert(image.kind === 'image');
	image.sourceBytes = await png('#112233');
	resources.unshift({
		...image,
		id: 'img002',
		name: 'sibling.png',
		fileName: 'sibling.png',
		sourceBytes: await png('#445566'),
	});
	await writeProjectFromUam(new NodeIO(), project, fairyPath);
	const before = await snapshot(root);
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const state = runtime.readSessionState({ sessionId, expectedRevision: 0 });
	assert(state.ok);
	t.like(state.data, {
		dirty: false,
		lastSavedRevision: 0,
		uamFidelity: 'full',
		readComplete: true,
		project: { projectType: ProjectType.Unity, projectId: id },
	});
	return { root, fairyPath, sessionId, before, project: state.data.project };
}

function title(project: UamProject) {
	const view = project.packages[0].resources.find((resource) => resource.id === 'cmp001');
	assert(view?.kind === 'component');
	const node = view.component.displayList.find((item) => item.id === 'n1');
	assert(node?.kind === 'text');
	return node.text;
}

const dirty = { revision: 1, lastSavedRevision: 0, dirty: true };

function failFirstWrite(target: string) {
	let pending = true;
	const fileSystem = createFailingFileSystem((file) => {
		if (!pending || !file.endsWith(target)) return false;
		pending = false;
		return true;
	});
	return createNodeBackendRuntime({ fileSystem });
}

async function checkFailedSave(t: ExecutionContext, runtime: BackendRuntime, sessionId: string, target: string) {
	const failed = await runtime.saveSession({ sessionId, expectedRevision: 1 });
	assert(!failed.ok && failed.error.code === 'save_partial_failure');
	t.false(failed.error.diskMayBePartiallyUpdated);
	t.deepEqual(failed.error.committedPaths, []);
	t.deepEqual(failed.error.failedPaths, [target]);
	t.like(failed.session, dirty);
}

test('saveSession commits only the selected dirty Unity project after a staged write failure', async (t) => {
	const runtime = failFirstWrite(component);
	const other = await openUnityProject(t, runtime, 'Other');
	const selected = await openUnityProject(t, runtime, 'Selected');
	const selector = { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' };
	for (const { sessionId, project, root, before } of [selected, other]) {
		const text = `${project.projectId} title`;
		const transaction = {
			sessionId,
			expectedRevision: 0,
			operations: [{ kind: 'setDisplayNodeProps' as const, selector, props: { text } }],
		};
		assert((await runtime.preflightTransaction(transaction)).ok);
		assert((await runtime.applyTransaction(transaction)).ok);
		t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
		const state = runtime.readSessionState({ sessionId, expectedRevision: 1 });
		assert(state.ok);
		t.like(state.data, dirty);
		t.is(title(state.data.project), text);
		t.deepEqual(await snapshot(root), before);
	}
	const { sessionId, root, before } = selected;
	t.like(await runtime.saveSession({ sessionId, expectedRevision: 0 }), {
		ok: false,
		error: { code: 'stale_write' },
		session: dirty,
	});
	t.deepEqual(await snapshot(root), before);
	await checkFailedSave(t, runtime, sessionId, path.join(root, component));
	t.deepEqual(await snapshot(root), before);
	t.deepEqual(await snapshot(other.root), other.before);

	const saved = { revision: 1, lastSavedRevision: 1, dirty: false };
	t.like(await runtime.saveSession({ sessionId, expectedRevision: 1 }), { ok: true, data: saved });
	t.like(runtime.readSessionState({ sessionId, expectedRevision: 1 }), { ok: true, data: saved });
	const xml = before[component].toString('utf8');
	t.regex(xml, /text="Title"/);
	t.deepEqual(await snapshot(root), {
		...before,
		[component]: Buffer.from(xml.replace('text="Title"', 'text="Selected title"')),
	});
	const reopened = await readProjectAsUam(new NodeIO(), selected.fairyPath);
	t.is(reopened.projectType, ProjectType.Unity);
	t.is(title(reopened), 'Selected title');
	t.deepEqual(await snapshot(other.root), other.before);
	const pending = runtime.readSessionState({ sessionId: other.sessionId, expectedRevision: 1 });
	assert(pending.ok);
	t.like(pending.data, dirty);
	t.is(title(pending.data.project), 'Other title');
});

test('replaceResourceBytes updates one existing Unity PNG and rejects invalid bytes without a commit', async (t) => {
	const runtime = failFirstWrite(background);
	const { sessionId, root, fairyPath, before, project } = await openUnityProject(t, runtime, 'Replacement');
	const selector = { packageId: 'pkg001', resourceId: 'img001' };
	const bytes = (expectedRevision: number, resourceId = selector.resourceId) => {
		const result = runtime.readResourceBytes({
			sessionId,
			expectedRevision,
			selector: { ...selector, resourceId },
		});
		assert(result.ok);
		return Buffer.from(result.data.sourceBytes);
	};
	const sibling = path.join('assets', 'Main', 'images', 'sibling.png');
	t.deepEqual(
		project.packages[0].resources.map((item) => item.id),
		['img002', 'img001', 'cmp001'],
	);
	t.notDeepEqual(before[background], before[sibling]);
	t.deepEqual(bytes(0), before[background]);
	t.deepEqual(bytes(0, 'img002'), before[sibling]);
	const replace = (sourceBytes: Uint8Array) => ({
		sessionId,
		expectedRevision: 0,
		operations: [{ kind: 'replaceResourceBytes' as const, selector, sourceBytes }],
	});
	const invalid = replace(new Uint8Array([1, 2, 3]));
	for (const result of [await runtime.preflightTransaction(invalid), await runtime.applyTransaction(invalid)]) {
		assert(!result.ok && result.error.code === 'transaction_unsupported');
		t.true(result.error.diagnostics.some((issue) => issue.code === 'invalid_resource_bytes'));
		t.like(result.session, { revision: 0, lastSavedRevision: 0, dirty: false });
	}
	t.deepEqual(bytes(0), before[background]);
	t.deepEqual(bytes(0, 'img002'), before[sibling]);
	const unchanged = runtime.readSessionState({ sessionId, expectedRevision: 0 });
	assert(unchanged.ok);
	t.deepEqual(unchanged.data.project, project);
	t.deepEqual(await snapshot(root), before);

	const replacement = path.join(path.dirname(root), 'replacement.png');
	const expected = await png('#778899');
	t.notDeepEqual(expected, before[background]);
	await fs.writeFile(replacement, expected);
	const transaction = replace(await fs.readFile(replacement));
	assert((await runtime.preflightTransaction(transaction)).ok);
	t.deepEqual(bytes(0), before[background]);
	assert((await runtime.applyTransaction(transaction)).ok);
	t.deepEqual(bytes(1), expected);
	t.deepEqual(bytes(1, 'img002'), before[sibling]);
	const edited = runtime.readSessionState({ sessionId, expectedRevision: 1 });
	assert(edited.ok);
	t.like(edited.data, dirty);
	// Session state omits bytes; transactions normalize the local image reference's empty package ID.
	t.deepEqual(edited.data.project, normalizeUamProject(project));
	t.deepEqual(await snapshot(root), before);
	t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
	await checkFailedSave(t, runtime, sessionId, path.join(root, background));
	t.deepEqual(await snapshot(root), before);
	t.deepEqual(bytes(1), expected);
	assert((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.deepEqual(await snapshot(root), { ...before, [background]: expected });
	const reopened = await readProjectAsUam(new NodeIO(), fairyPath, { hydrateResourceBytes: true });
	const resources = reopened.packages[0].resources;
	t.deepEqual(
		resources.map((item) => item.id),
		project.packages[0].resources.map((item) => item.id),
	);
	const target = resources.find((item) => item.id === selector.resourceId);
	assert(target?.kind === 'image' && target.sourceBytes);
	t.is(target.sourcePath, '/images/background.png');
	t.deepEqual(Buffer.from(target.sourceBytes), expected);
});
