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
import { createFailingFileSystem } from './helpers.js';

const main = path.join('assets', 'Main', 'MainView.xml');
const details = path.join('assets', 'Main', 'Details.xml');
const notes = path.join('assets', 'Main', 'Notes.xml');

async function snapshot(root: string) {
	const files: Record<string, Buffer> = {};
	for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		if (!entry.isDirectory()) files[path.relative(root, file)] = await fs.readFile(file);
	}
	return files;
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

async function editTwoComponents(t: ExecutionContext, runtime = createNodeBackendRuntime()) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-save-all-')));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const fairyPath = path.join(root, 'Project.fairy');
	const project = createMinimalUamProject('SaveAll');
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
	t.regex(before[main].toString(), /text="Title"/);
	t.regex(before[details].toString(), /text="Details"/);
	t.regex(before[notes].toString(), /text="Notes"/);
	const opened = await runtime.openSession({ projectPath: fairyPath });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	function checkState(revision: number, lastSavedRevision: number, expected: string[]) {
		const state = runtime.readSessionState({ sessionId, expectedRevision: revision });
		assert(state.ok);
		t.like(state.data, {
			revision,
			lastSavedRevision,
			dirty: revision !== lastSavedRevision,
			uamFidelity: 'full',
			readComplete: true,
			project: { projectType: ProjectType.Unity, projectId: 'SaveAll' },
		});
		t.deepEqual(titles(state.data.project), expected);
	}
	async function edit(expectedRevision: number, componentResourceId: string, text: string) {
		const selector = { packageId: 'pkg001', componentResourceId, displayNodeId: 'n1' };
		const transaction = {
			sessionId,
			expectedRevision,
			operations: [{ kind: 'setDisplayNodeProps' as const, selector, props: { text } }],
		};
		assert((await runtime.preflightTransaction(transaction)).ok);
		assert((await runtime.applyTransaction(transaction)).ok);
		t.deepEqual(await snapshot(root), before);
	}
	checkState(0, 0, ['Title', 'Details', 'Notes']);
	await edit(0, 'cmp001', 'Overview');
	checkState(1, 0, ['Overview', 'Details', 'Notes']);
	await edit(1, 'cmp002', 'Breakdown');
	checkState(2, 0, ['Overview', 'Breakdown', 'Notes']);
	t.like(runtime.validateSession({ sessionId }), { ok: true, data: { status: 'valid', complete: true } });
	return { root, fairyPath, before, runtime, sessionId, checkState };
}

test('saveSession persists both dirty components in one Unity project with a single save', async (t) => {
	const { root, fairyPath, before, runtime, sessionId, checkState } = await editTwoComponents(t);
	t.deepEqual(await snapshot(root), before);
	const saved = await runtime.saveSession({ sessionId, expectedRevision: 2 });
	t.like(saved, { ok: true, data: { revision: 2, lastSavedRevision: 2, dirty: false } });
	checkState(2, 2, ['Overview', 'Breakdown', 'Notes']);
	t.deepEqual(await snapshot(root), {
		...before,
		[main]: Buffer.from(before[main].toString().replace('text="Title"', 'text="Overview"')),
		[details]: Buffer.from(before[details].toString().replace('text="Details"', 'text="Breakdown"')),
	});
	const reopened = await readProjectAsUam(new NodeIO(), fairyPath);
	t.is(reopened.projectType, ProjectType.Unity);
	t.is(reopened.projectId, 'SaveAll');
	t.deepEqual(titles(reopened), ['Overview', 'Breakdown', 'Notes']);
});

test('saveSession retains both Unity edits if staging the second dirty component fails', async (t) => {
	const writes: string[] = [];
	const fileSystem = createFailingFileSystem((file) => {
		if (!file.endsWith(main) && !file.endsWith(details)) return false;
		writes.push(file);
		return writes.length === 2;
	});
	const runtime = createNodeBackendRuntime({ fileSystem });
	const { root, before, sessionId, checkState } = await editTwoComponents(t, runtime);
	const failed = await runtime.saveSession({ sessionId, expectedRevision: 2 });
	assert(!failed.ok && failed.error.code === 'save_partial_failure');
	t.is(writes.length, 2);
	t.deepEqual(new Set(writes), new Set([path.join(root, main), path.join(root, details)]));
	t.deepEqual(failed.error.failedPaths, [writes[1]]);
	t.deepEqual(failed.error.committedPaths, []);
	t.false(failed.error.diskMayBePartiallyUpdated);
	t.like(failed.session, { revision: 2, lastSavedRevision: 0, dirty: true });
	t.deepEqual(await snapshot(root), before);
	checkState(2, 0, ['Overview', 'Breakdown', 'Notes']);
});
