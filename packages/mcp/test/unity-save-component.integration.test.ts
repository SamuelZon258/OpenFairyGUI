import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type {
	BackendResult,
	BackendSessionProjectModel,
	BackendSessionSnapshot,
	BackendSessionStateSnapshot,
	BackendTransactionPreview,
	SaveComponentInput,
	SaveComponentSnapshot,
} from '@openfairygui/backend';
import { createNodeBackendRuntime } from '@openfairygui/backend/node';
import { ProjectType, readProjectAsUam, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import test from 'ava';
import { z } from 'zod';
import { createOpenFairyGuiMcpServer } from '../src/index.js';
import { createMcpFixtureProject, createMcpTestClient } from './helpers.js';

const saveTool = 'openfairygui_backend_save_component';
const denied = { ok: false, error: { code: 'component_save_denied' } } as const;
const names = ['A', 'B', 'C'];

async function writeUnityProject(projectPath: string) {
	const project = createMcpFixtureProject();
	project.projectType = ProjectType.Unity;
	const pkg = project.packages[0];
	const template = pkg.resources.find((resource) => resource.kind === 'component');
	assert(template);
	pkg.folders = [];
	pkg.resources = names.map((name) => {
		const copy = structuredClone(template);
		const title = copy.component.displayList.find((node) => node.kind === 'text');
		assert(title);
		title.text = `Original ${name}`;
		copy.component.displayList = [title];
		return { ...copy, id: `cmp${name}`, name };
	});
	await writeProjectFromUam(new NodeIO(), project, projectPath);
}

function titles(project: BackendSessionProjectModel) {
	const pkg = project.packages.find((entry) => entry.id === 'pkg001');
	assert(pkg);
	return names.map((name) => {
		const view = pkg.resources.find((resource) => resource.id === `cmp${name}`);
		assert(view?.kind === 'component');
		const title = view.component.displayList.find((node) => node.id === 'n1');
		assert(title?.kind === 'text');
		return title.text;
	});
}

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

test('MCP save_component persists only the authorized Unity component and keeps the other edit pending', async (t) => {
	const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-mcp-save-component-')));
	t.teardown(() => fs.rm(temp, { recursive: true, force: true }));
	const root = path.join(temp, 'project');
	await fs.mkdir(root);
	const projectPath = path.join(root, 'Unity.fairy');
	await writeUnityProject(projectPath);
	const before = await snapshot(root);
	const bXml = path.join('assets', 'Main', 'B.xml');
	const originalB = before.bytes[bXml].toString();
	t.regex(originalB, /text="Original B"/);
	const expectedBytes = {
		...before.bytes,
		[bXml]: Buffer.from(originalB.replace('text="Original B"', 'text="Edited B"')),
	};

	let grant: SaveComponentInput | undefined;
	const authorized: unknown[] = [];
	const server = createOpenFairyGuiMcpServer({
		runtime: createNodeBackendRuntime({ allowedProjectRoots: [root] }),
		toolPolicies: {
			[saveTool]: {
				failureSchema: z.strictObject({
					ok: z.literal(false),
					error: z.strictObject({ code: z.literal('component_save_denied') }),
				}),
				beforeCall(input) {
					if (!isDeepStrictEqual(input, grant)) return denied;
					grant = undefined;
					authorized.push(input);
					return undefined;
				},
			},
		},
	});
	const client = createMcpTestClient('unity-save-component');
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	t.teardown(() => server.close());
	t.teardown(() => client.close());
	await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
	const { tools } = await client.listTools();
	t.true(tools.some((tool) => tool.name === saveTool));

	async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
		const result = await client.callTool({ name, arguments: input });
		t.false(result.isError, JSON.stringify(result));
		const backend = (result.structuredContent as { backendResult: BackendResult<T> }).backendResult;
		assert(backend.ok, JSON.stringify(backend));
		return backend.data;
	}
	const opened = await call<BackendSessionSnapshot>('openfairygui_backend_open_session', { projectPath });
	const { sessionId } = opened;
	try {
		t.like(opened, { lockHeld: true, uamFidelity: 'full', revision: 0, lastSavedRevision: 0, dirty: false });
		const a = { packageId: 'pkg001', componentResourceId: 'cmpA' };
		const b = { packageId: 'pkg001', componentResourceId: 'cmpB' };
		for (const [expectedRevision, selector, text] of [
			[0, a, 'Edited A'],
			[1, b, 'Edited B'],
		] as const) {
			const transaction = {
				sessionId,
				expectedRevision,
				operations: [
					{ kind: 'setDisplayNodeProps', selector: { ...selector, displayNodeId: 'n1' }, props: { text } },
				],
			};
			const preview = await call<BackendTransactionPreview>(
				'openfairygui_backend_preflight_transaction',
				transaction,
			);
			t.like(preview, { baseRevision: expectedRevision, projectedRevision: expectedRevision + 1 });
			const applied = await call<BackendSessionSnapshot>('openfairygui_backend_apply_transaction', transaction);
			t.like(applied, { revision: expectedRevision + 1, lastSavedRevision: 0, dirty: true });
		}

		const request = { sessionId, expectedRevision: 2, selector: b };
		async function expectDenied(input: typeof request, expectedSnapshot = before) {
			const result = await client.callTool({ name: saveTool, arguments: input });
			t.true(result.isError);
			t.deepEqual(result.structuredContent, { backendResult: denied });
			t.deepEqual(await snapshot(root), expectedSnapshot);
		}
		await expectDenied(request);
		grant = { sessionId, expectedRevision: 2, selector: b };
		await expectDenied({ ...request, selector: a });
		await expectDenied({ ...request, expectedRevision: 1 });
		const saved = await call<SaveComponentSnapshot>(saveTool, request);
		const pending = { sessionId, revision: 2, lastSavedRevision: 0, dirty: true };
		t.deepEqual(saved, { ...pending, selector: b, written: true });
		const after = await snapshot(root);
		t.deepEqual(after.bytes, expectedBytes);
		t.deepEqual(after.stamps, { ...before.stamps, [bXml]: after.stamps[bXml] });
		await expectDenied(request, after);
		t.deepEqual(authorized, [request]);
		const reread = await readProjectAsUam(new NodeIO(), projectPath);
		t.is(reread.projectType, ProjectType.Unity);
		t.deepEqual(titles(reread), ['Original A', 'Edited B', 'Original C']);
		const live = await call<BackendSessionStateSnapshot>('openfairygui_backend_read_session_state', {
			sessionId,
			expectedRevision: 2,
		});
		t.like(live, { ...pending, readComplete: true, uamFidelity: 'full' });
		t.deepEqual(titles(live.project), ['Edited A', 'Edited B', 'Original C']);
	} finally {
		await call('openfairygui_backend_close_session', { sessionId });
	}
	t.deepEqual((await snapshot(root)).bytes, expectedBytes);
});
