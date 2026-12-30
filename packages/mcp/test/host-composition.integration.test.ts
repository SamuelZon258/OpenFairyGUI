import { previewControl } from '../../backend/test/preview-control.js';
import { readFileSync } from 'node:fs';
import { authorFixture, edit, liveTree } from '../../backend/test/authoring-host.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRewardPanelProject, rewardPanelRequest } from '../../test-utils/test/reward-panel.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BackendRuntime } from '@openfairygui/backend';
import {
	createNodeBackendRuntime,
	recover,
	runAuthoring,
	type AuthorHost,
	type AuthorRequest,
} from '@openfairygui/backend/node';
import { readProjectAsUam, writeProjectFromUam } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import test from 'ava';
import { z } from 'zod';
import {
	callOpenFairyGuiBackendTool,
	createOpenFairyGuiMcpServer,
	type OpenFairyGuiMcpToolPolicy,
} from '../src/index.js';
import { createTempMcpProject, createMcpTestClient, createMcpFixtureProject } from './helpers.js';

const failureSchema = z.strictObject({
	ok: z.literal(false),
	error: z.strictObject({
		code: z.literal('save_approval_required'),
		message: z.string(),
		approval: z.strictObject({ approvalRequestId: z.string(), sessionId: z.string(), revision: z.number().int() }),
		approvalPath: z.literal('/#save-approvals'),
	}),
});
const approvalFailure = (sessionId: string, revision: number) => ({
	ok: false as const,
	error: {
		code: 'save_approval_required' as const,
		message: 'Host owner confirmation is required',
		approval: { approvalRequestId: 'host-request', sessionId, revision },
		approvalPath: '/#save-approvals' as const,
	},
});

test('SDK discovery includes Host tools before and after connection and follows public handles', async (t) => {
	const instructions = 'Host writes require owner approval.';
	const server = createOpenFairyGuiMcpServer({ runtime: new BackendRuntime(), instructions });
	const probe = server.registerTool('host_probe', { inputSchema: z.object({}) }, async () => ({
		content: [{ type: 'text', text: 'ok' }],
	}));
	const client = new Client({ name: 'host-discovery', version: 'test' });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		t.is(client.getInstructions(), instructions);
		t.is((await client.listTools()).tools.length, 19);
		t.deepEqual((await client.callTool({ name: 'host_probe', arguments: {} })).content, [
			{ type: 'text', text: 'ok' },
		]);
		probe.disable();
		t.false((await client.listTools()).tools.some(({ name }) => name === 'host_probe'));
		t.true((await client.callTool({ name: 'host_probe', arguments: {} })).isError);
		probe.enable();
		probe.update({ title: 'Updated Host tool' });
		t.is((await client.listTools()).tools.find(({ name }) => name === 'host_probe')?.title, 'Updated Host tool');
		probe.remove();
		t.is((await client.listTools()).tools.length, 18);
		server.registerTool('host_late', {}, async () => ({ content: [{ type: 'text', text: 'late' }] }));
		t.true((await client.listTools()).tools.some(({ name }) => name === 'host_late'));
		t.deepEqual((await client.callTool({ name: 'host_late', arguments: {} })).content, [
			{ type: 'text', text: 'late' },
		]);
		t.true((await client.readResource({ uri: 'openfairygui://docs/workflow' })).contents.length > 0);
		t.true((await client.getPrompt({ name: 'openfairygui_save_session' })).messages.length > 0);
	} finally {
		await client.close();
		await server.close();
	}
});

for (const [method, name] of [
	['saveSession', 'openfairygui_backend_save_session'],
	['materializeSession', 'openfairygui_backend_materialize_session'],
] as const) {
	test(`${method}: declared Host failure stops writes; a grant permits one unchanged Backend result`, async (t) => {
		const fixture = await createTempMcpProject();
		const runtime = createNodeBackendRuntime({ allowedProjectRoots: [fixture.rootDir] });
		const before = await readProjectAsUam(new NodeIO(), fixture.fairyPath);
		let grant: string | undefined;
		let policyCalls = 0;
		const backendResults: unknown[] = [];
		const monitored = new Proxy(runtime, {
			get(target, key) {
				if (key === method)
					return async (input: unknown) => {
						const result = await Reflect.apply(target[method], target, [input]);
						backendResults.push(result);
						return result;
					};
				const value = Reflect.get(target, key);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const server = createOpenFairyGuiMcpServer({
			runtime: monitored,
			toolPolicies: {
				[name]: {
					failureSchema,
					async beforeCall(input: Readonly<Record<string, unknown>>) {
						policyCalls++;
						if (grant === JSON.stringify(input)) {
							grant = undefined;
							return;
						}
						return approvalFailure(String(input.sessionId), Number(input.expectedRevision));
					},
				},
			},
		});
		const client = new Client({ name: 'host-save', version: 'test' });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await Promise.all([client.connect(ct), server.connect(st)]);
		let sessionId: string | undefined;
		try {
			const tools = (await client.listTools()).tools;
			const output = z.fromJSONSchema(
				tools.find((tool) => tool.name === name)!.outputSchema as Parameters<typeof z.fromJSONSchema>[0],
			);
			const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
			assert(opened.ok);
			sessionId = opened.data.sessionId;
			assert(
				(
					await runtime.applyTransaction({
						sessionId,
						expectedRevision: 0,
						operations: [
							{
								kind: 'renameResource',
								selector: { packageId: 'pkg001', resourceId: 'cmp001' },
								newName: 'Approved',
							},
						],
					})
				).ok,
			);
			const input = { sessionId, expectedRevision: 1 };
			const read = await client.callTool({ name: 'openfairygui_backend_read_session_state', arguments: input });
			t.false(read.isError);
			t.is(policyCalls, 0);
			const pending = await client.callTool({ name, arguments: input });
			t.true(pending.isError);
			t.deepEqual(pending.structuredContent, { backendResult: approvalFailure(sessionId, 1) });
			t.true(output.safeParse(pending.structuredContent).success);
			t.false(output.safeParse({ backendResult: { ok: false, error: { code: 'undeclared' } } }).success);
			const other = z.fromJSONSchema(
				tools.find((tool) => tool.name === 'openfairygui_backend_get_session')!.outputSchema as Parameters<
					typeof z.fromJSONSchema
				>[0],
			);
			t.false(
				other.safeParse(pending.structuredContent).success,
				'Host branch applies only to the selected tool',
			);
			t.is(backendResults.length, 0);
			t.deepEqual(await readProjectAsUam(new NodeIO(), fixture.fairyPath), before);
			grant = JSON.stringify(input); // Fixture owner approves; MCP has no approval tool.
			const retries = await Promise.all([
				client.callTool({ name, arguments: input }),
				client.callTool({ name, arguments: input }),
			]);
			t.is(retries.filter((result) => !result.isError).length, 1);
			t.is(backendResults.length, 1);
			t.deepEqual(retries.find((result) => !result.isError)!.structuredContent, {
				backendResult: JSON.parse(JSON.stringify(backendResults[0])),
			});
			t.is(
				(await readProjectAsUam(new NodeIO(), fixture.fairyPath)).packages[0].resources.find(
					(resource) => resource.id === 'cmp001',
				)?.name,
				'Approved',
			);
			const staleInput = { sessionId, expectedRevision: 0 };
			grant = JSON.stringify(staleInput);
			const stale = await client.callTool({ name, arguments: staleInput });
			t.true(stale.isError);
			t.deepEqual(stale.structuredContent, { backendResult: JSON.parse(JSON.stringify(backendResults[1])) });
			t.is(
				(stale.structuredContent as { backendResult: { error: { code: string } } }).backendResult.error.code,
				'stale_write',
			);
			t.true(output.safeParse(stale.structuredContent).success);
			t.true((await client.callTool({ name, arguments: staleInput })).isError);
			t.is(backendResults.length, 2, 'A Backend failure consumes the grant without retry');
		} finally {
			if (sessionId) await runtime.closeSession({ sessionId });
			await client.close();
			await server.close();
			await fixture.cleanup();
		}
	});
}

test('Host policy cannot bypass input validation, alter Backend input or validate Backend-owned failures', async (t) => {
	const runtime = new BackendRuntime();
	const name = 'openfairygui_backend_get_session';
	let policyCalls = 0;
	let backendCalls = 0;
	let mode = 'allow';
	const getSession = runtime.getSession.bind(runtime);
	runtime.getSession = (input) => {
		backendCalls++;
		return mode === 'invalid-backend' ? (approvalFailure('s', 0) as never) : getSession(input);
	};
	const policy: OpenFairyGuiMcpToolPolicy = {
		failureSchema,
		beforeCall(input) {
			policyCalls++;
			(input as Record<string, unknown>).sessionId = 'mutated';
			if (mode === 'invalid-host') return { ok: false };
			if (mode === 'throw') throw new Error('private host details');
		},
	};
	await t.throwsAsync(callOpenFairyGuiBackendTool(runtime, name, { sessionId: 1 }, policy));
	let deep: unknown = null;
	for (let i = 0; i < 35; i++) deep = [deep];
	await t.throwsAsync(callOpenFairyGuiBackendTool(runtime, name, { deep }, policy));
	t.is(policyCalls, 0);
	t.is(backendCalls, 0);
	const result = await callOpenFairyGuiBackendTool(runtime, name, { sessionId: 'original' }, policy);
	t.is((result.structuredContent?.backendResult as { error: { sessionId: string } }).error.sessionId, 'original');
	for (mode of ['invalid-host', 'throw', 'invalid-backend']) {
		const result = await callOpenFairyGuiBackendTool(runtime, name, { sessionId: 's' }, policy);
		t.true(result.isError);
		t.is(
			(result.structuredContent?.backendResult as { error: { code: string } }).error.code,
			'backend_unhandled_error',
		);
		t.false(JSON.stringify(result).includes('private host details'));
	}
	t.is(backendCalls, 2, 'Invalid/throwing policies must stop before Backend');
	t.throws(() => createOpenFairyGuiMcpServer({ runtime, toolPolicies: { misspelled_tool: policy } as never }), {
		instanceOf: RangeError,
	});
});

test('Host failures obey the same complete-response budget without invoking Backend', async (t) => {
	const runtime = new BackendRuntime();
	let calls = 0;
	runtime.readSessionState = () => {
		calls++;
		throw new Error('Host failure must stop Backend');
	};
	const result = await callOpenFairyGuiBackendTool(
		runtime,
		'openfairygui_backend_read_session_state',
		{ sessionId: 's' },
		{
			failureSchema: z.strictObject({
				ok: z.literal(false),
				error: z.strictObject({ code: z.literal('host_denied'), message: z.string() }),
			}),
			beforeCall: () => ({ ok: false, error: { code: 'host_denied', message: 'x'.repeat(17 * 1024 * 1024) } }),
		},
	);
	t.is(calls, 0);
	t.true(result.isError);
	t.is(
		(result.structuredContent?.backendResult as { error: { code: string } }).error.code,
		'mcp_response_budget_exceeded',
	);
	t.true(Buffer.byteLength(JSON.stringify(result)) < 2000);
});

test('host author is opt-in and matches SDK on isolated roundtrip, with no model authority', async (t) => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-host-author-'));
	t.teardown(() => fs.rm(base, { force: true, recursive: true }));
	const root = path.join(base, 'project');
	await fs.mkdir(root);
	const project = createMcpFixtureProject();
	const panel = project.packages[0].resources.pop();
	assert(panel?.kind === 'component');
	panel.component.displayList.shift();
	project.packages[0].resources = [panel];
	await writeProjectFromUam(new NodeIO(), project, path.join(root, 'Game.fairy'));
	const xml = 'assets/Main/MainView.xml';
	const source = await fs.readFile(path.join(root, xml));
	const host: AuthorHost = {
		allowedProjectRoots: [root],
		privateRoot: path.join(base, 'store'),
		permissionId: 'sdk',
	};
	const name = 'openfairygui_host_author';
	const request: AuthorRequest = {
		component: 'Main/MainView',
		mode: 'draft',
		patch: [{ kind: 'set', target: 'title', props: { text: 'Reward' } }],
	};
	for (const enabled of [false, true]) {
		const server = createOpenFairyGuiMcpServer({
			runtime: new BackendRuntime(),
			authorHost: enabled ? host : undefined,
		});
		const client = createMcpTestClient('host-author');
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await Promise.all([client.connect(ct), server.connect(st)]);
		try {
			const tool = (await client.listTools()).tools.find((tool) => tool.name === name);
			t.is(Boolean(tool), enabled);
			if (!tool) continue;
			t.truthy(tool.outputSchema);
			const args = { projectPath: root, request };
			for (const invalid of [
				{ ...args, privateRoot: root },
				{ ...args, request: { ...request, allowedProjectRoots: [base] } },
				{ ...args, projectPath: base },
				{ ...args, request: { ...request, mode: 'publish' } },
			])
				t.true((await client.callTool({ name, arguments: invalid })).isError);
			const preview = await client.callTool({
				name,
				arguments: { ...args, request: { ...request, mode: 'plan' } },
			});
			const planId = (preview.structuredContent as { draftId?: unknown })?.draftId;
			assert(typeof planId === 'string', JSON.stringify(preview));
			const call = await client.callTool({ name, arguments: { ...args, planId } });
			t.falsy(call.isError, JSON.stringify(call));
			const sdk = await runAuthoring(root, request, host);
			assert(sdk.draftId && sdk.status === 'staged', JSON.stringify(sdk));
			const result = call.structuredContent as unknown as typeof sdk;
			t.deepEqual(result, { ...sdk, draftId: result.draftId });
			const read = (id: string) => fs.readFile(path.join(host.privateRoot, id, 'project', xml), 'utf8');
			t.is(await read(result.draftId!), await read(sdk.draftId));
			t.regex(await read(result.draftId!), /Reward/);
			t.deepEqual(await fs.readFile(path.join(root, xml)), source);
			host.permissionId = 'revoked';
			const stale = await client.callTool({ name, arguments: { ...args, planId } });
			t.true(stale.isError);
			t.like(stale.structuredContent, { status: 'blocked', blockers: [{ code: 'stale_baseline' }] });
			for (const grant of ['permissionId', 'allowedProjectRoots']) {
				host.permissionId = 'sdk';
				let preflights = 0,
					applies = 0;
				host.createRuntime = (options) => {
					const runtime = createNodeBackendRuntime(options);
					const preflight = runtime.preflightTransaction.bind(runtime);
					runtime.preflightTransaction = async (input) => {
						const preview = await preflight(input);
						if (preview.ok) {
							t.false(Object.hasOwn(host, 'planId'));
							preflights++;
							if (grant === 'permissionId') host.permissionId = 'revoked';
							else host.allowedProjectRoots = [];
						}
						return preview;
					};
					const apply = runtime.applyTransaction.bind(runtime);
					runtime.applyTransaction = (input) => {
						applies++;
						return apply(input);
					};
					return runtime;
				};
				const revoked = await client.callTool({ name, arguments: { ...args, planId } });
				t.is(preflights, 1, grant);
				t.is(applies, 0, grant);
				t.true(revoked.isError, grant);
				t.like(revoked.structuredContent, {
					status: 'blocked',
					blockers: [{ code: grant === 'permissionId' ? 'stale_baseline' : 'path_not_allowed' }],
				});
				t.false(Object.hasOwn(host, 'planId'));
			}
			t.deepEqual(await fs.readFile(path.join(root, xml)), source);
		} finally {
			await client.close();
			await server.close();
		}
	}
});

test('example reward panel draft via opt-in MCP matches SDK', async (t) => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-mcp-panel-'));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const fairy = await createRewardPanelProject(base);
	const root = path.dirname(fairy);
	const host = { allowedProjectRoots: [root], privateRoot: path.join(base, 'store'), permissionId: 'test' };
	const server = createOpenFairyGuiMcpServer({ runtime: new BackendRuntime(), authorHost: host });
	const client = createMcpTestClient('host-panel');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		const xml = 'assets/Main/RewardPanel.xml';
		const before = await fs.readFile(path.join(root, xml));
		const call = await client.callTool({
			name: 'openfairygui_host_author',
			arguments: { projectPath: fairy, request: rewardPanelRequest },
		});
		t.falsy(call.isError, JSON.stringify(call));
		const sdk = await runAuthoring(fairy, rewardPanelRequest, host);
		assert(sdk.status === 'staged' && sdk.draftId, JSON.stringify(sdk));
		const result = call.structuredContent as unknown as typeof sdk;
		t.deepEqual(result, { ...sdk, draftId: result.draftId });
		const read = (id: string) => fs.readFile(path.join(host.privateRoot, id, 'project', xml));
		t.deepEqual(await read(result.draftId!), await read(sdk.draftId));
		t.deepEqual(await fs.readFile(path.join(root, xml)), before);
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
});

for (const publisher of (process.platform === 'win32' ? ['native', 'official'] : ['native']) as (
	| 'native'
	| 'official'
)[])
	test(`opt-in MCP verified ${publisher} author and separate saved-publish authority`, async (t) => {
		const { root, host, calls } = await authorFixture(t, publisher);
		const before = await liveTree(root);
		for (const saved of [false, true]) {
			const server = createOpenFairyGuiMcpServer({
				runtime: new BackendRuntime(),
				...(saved ? { savedPublishHost: host } : { authorHost: host }),
			});
			const client = createMcpTestClient('verified');
			const [ct, st] = InMemoryTransport.createLinkedPair();
			await Promise.all([client.connect(ct), server.connect(st)]);
			try {
				const name = saved ? 'openfairygui_host_publish' : 'openfairygui_host_author';
				const tools = (await client.listTools()).tools.filter((tool) =>
					tool.name.startsWith('openfairygui_host_'),
				);
				t.deepEqual(
					tools.map((tool) => tool.name),
					[name],
				);
				t.true(tools[0].annotations?.destructiveHint);
				const args = { projectPath: root, ...(!saved && { request: edit }) };
				t.true((await client.callTool({ name, arguments: { ...args, outputDirectory: root } })).isError);
				const result = await client.callTool({ name, arguments: args });
				if (publisher === 'official') {
					t.true(result.isError);
					t.like(result.structuredContent, {
						status: 'blocked',
						blockers: [{ code: 'publisher_events', target: 'official' }],
					});
					t.truthy((result.structuredContent as { draftId: string }).draftId);
					t.deepEqual(await liveTree(root), before);
				} else {
					t.falsy(result.isError, JSON.stringify(result));
					t.like(result.structuredContent, { status: 'committed' });
					t.truthy((result.structuredContent as { commitId: string }).commitId);
					t.regex(await fs.readFile(path.join(root, 'assets/Bag/Panel.xml'), 'utf8'), /Reward/);
				}
			} finally {
				await Promise.all([client.close(), server.close()]);
			}
		}
		if (publisher === 'official') t.is(calls.length, 2);
	});

test.serial('verified native MCP stdio carries only protocol messages without private job paths', async (t) => {
	const { base, root } = await authorFixture(t);
	const bootstrap = `import {authorTestHost} from '../backend/test/authoring-host.ts';
 import {createOpenFairyGuiMcpServer} from './dist/index.mjs';
 import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
 const {host}=await authorTestHost(${JSON.stringify(base)});
 await createOpenFairyGuiMcpServer({authorHost:host}).connect(new StdioServerTransport());`;
	const transport = new StdioClientTransport({
		command: process.execPath,
		cwd: path.resolve('packages/mcp'),
		args: ['--import', 'tsx/esm', '--input-type=module', '-e', bootstrap],
		stderr: 'inherit',
	});
	const client = createMcpTestClient('verified-stdio');
	const errors: Error[] = [];
	client.onerror = (error) => errors.push(error);
	await client.connect(transport);
	try {
		const result = await client.callTool({
			name: 'openfairygui_host_author',
			arguments: { projectPath: root, request: edit },
		});
		t.like(result.structuredContent, { status: 'committed' });
		t.false(JSON.stringify(result).includes(path.basename(base)));
		t.deepEqual(errors, []);
	} finally {
		await client.close();
	}
});

test('MCP plan/draft registration cannot acquire workflow authority later', async (t) => {
	const { root, host, calls } = await authorFixture(t);
	const workflow = host.workflow;
	delete host.workflow;
	const server = createOpenFairyGuiMcpServer({ runtime: new BackendRuntime(), authorHost: host });
	const client = createMcpTestClient('limited');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		host.workflow = workflow;
		const result = await client.callTool({
			name: 'openfairygui_host_author',
			arguments: { projectPath: root, request: edit },
		});
		t.true(result.isError);
		t.is(calls.length, 0);
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
});

test('final identical publish retry: MCP reports the interrupted journal, not unchanged', async (t) => {
	const { root, host, commit, calls } = await authorFixture(t);
	const acquire = commit.acquireExclusive;
	commit.acquireExclusive = async () => ({
		current: () => !readFileSync(path.join(root, 'assets/Bag/Panel.xml'), 'utf8').includes('Reward'),
		async release() {},
	});
	const interrupted = await runAuthoring(root, edit, host);
	assert(interrupted.commitId);
	commit.acquireExclusive = acquire;
	const server = createOpenFairyGuiMcpServer({ runtime: new BackendRuntime(), authorHost: host });
	const client = createMcpTestClient('retry');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		const retry = () =>
			client.callTool({ name: 'openfairygui_host_author', arguments: { projectPath: root, request: edit } });
		const pending = await retry();
		t.true(pending.isError);
		t.like(pending.structuredContent, {
			status: 'blocked',
			commitId: interrupted.commitId,
			blockers: [{ code: 'recovery_required' }],
		});
		await recover(interrupted.commitId, 'resume', commit);
		const clean = await retry();
		t.falsy(clean.isError);
		t.like(clean.structuredContent, { status: 'unchanged' });
		t.is(calls.length, 2);
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
});

test('MCP preview preserves the bound index and rejects model or registration overrides', async (t) => {
	const { host, root, calls } = await authorFixture(t, 'native', 'web');
	const before = await liveTree(root);
	host.preview = (await previewControl()).bind();
	const server = createOpenFairyGuiMcpServer({ authorHost: host });
	const client = createMcpTestClient('preview');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		const name = 'openfairygui_host_author';
		const args = { projectPath: root, request: { ...edit, mode: 'preview' } };
		const result = await client.callTool({ name, arguments: args });
		t.falsy(result.isError, JSON.stringify(result));
		t.like(result.structuredContent, { status: 'previewed', preview: { mode: 'web-simulation', issues: [] } });
		t.false(JSON.stringify(result).includes('private/'));
		t.true((await client.callTool({ name, arguments: { ...args, preview: { mode: 'web' } } })).isError);
		host.preview = (await previewControl()).bind();
		t.true((await client.callTool({ name, arguments: args })).isError);
		t.is(calls.length, 0);
		t.deepEqual(await liveTree(root), before);
	} finally {
		await client.close();
		await server.close();
	}
});

test('MCP blocked preview retains actionable safe node and receiver details', async (t) => {
	const { host, root } = await authorFixture(t, 'native', 'web');
	host.preview = (await previewControl('web', true)).bind();
	const server = createOpenFairyGuiMcpServer({ authorHost: host });
	const client = createMcpTestClient('blocked-preview');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	try {
		const result = await client.callTool({
			name: 'openfairygui_host_author',
			arguments: { projectPath: root, request: { ...edit, mode: 'preview' } },
		});
		t.true(result.isError);
		t.like(result.structuredContent, {
			status: 'blocked',
			preview: {
				images: [
					{ nodes: [{ selector: 'self' }, { selector: 'title', visible: true, bounds: [0, 0, 32, 16] }] },
				],
				issues: [{ node: 1, code: 'hit_blocked', reason: 'click', expected: 1, observed: 0 }],
			},
		});
		t.true(JSON.stringify(result.structuredContent).includes('overlay'));
		t.false(JSON.stringify(result).includes('private/'));
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
});

test('same source across hosts: CLI bin and opt-in MCP prepare only the registered ID, no grant or provider override', async (t) => {
	const { spawnSync } = await import('node:child_process');
	const { pathToFileURL } = await import('node:url');
	const { grantDesign } = await import('@openfairygui/backend/node');
	const name = 'openfairygui_host_design';
	const layer = {
		id: 'heading',
		parentId: null,
		bounds: [10, 20, 80, 30] as [number, number, number, number],
		text: 'Hello',
		style: { fontSize: 18 },
		confidence: 1,
		version: 'v1',
	};
	const input = { kind: 'screenshot' as const, sourceId: '𐐀'.repeat(96) };
	const manifest = {
		version: 'v1',
		digest: 'a'.repeat(64),
		access: [],
		effects: [],
		unit: 'project-px',
		assets: [],
		fonts: [],
		offers: [],
		availableFonts: [],
	};
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-design-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const module = pathToFileURL(path.resolve('packages/backend/dist/node.mjs')).href;
	const preload = path.join(dir, 'host.mjs');
	await fs.writeFile(
		preload,
		`import {grantDesign} from '${module}';
 const source=${JSON.stringify({ input, manifest })};
 source.provider={async inspect(){return source.manifest},async read(){return [${JSON.stringify(layer)}]}};
 grantDesign(source,[],()=>true);
 globalThis[Symbol.for('openfairygui.cli.designHost')]={sources:new Map([[source.input.sourceId,source]])};`,
	);
	const runDesign = (sourceId: string) =>
		spawnSync(
			process.execPath,
			[
				'--import',
				pathToFileURL(preload).href,
				path.resolve('packages/cli/bin/cli.cjs'),
				'design',
				sourceId,
				'--json',
			],
			{ encoding: 'utf8' },
		);
	const tooLong = '𐐀'.repeat(97);
	t.is(runDesign(tooLong).status, 2);
	const run = runDesign(input.sourceId);
	t.is(run.status, 0, run.stdout + run.stderr);
	const cli = JSON.parse(run.stdout);
	t.like(cli, { command: 'design', success: true, result: { status: 'prepared', layers: [layer] } });
	let calls = 0;
	const source = {
		input,
		manifest,
		provider: {
			async inspect() {
				return manifest;
			},
			async read() {
				calls++;
				return [layer];
			},
		},
	};
	grantDesign(source, [], () => true);
	const missing = { input: { ...input, sourceId: 'other' }, manifest };
	grantDesign(missing, [], () => true);
	const sources = new Map<string, import('@openfairygui/backend/node').DesignSource>([
		[input.sourceId, source],
		['other', missing],
	]);
	for (const enabled of [false, true]) {
		const server = createOpenFairyGuiMcpServer({ designHost: enabled ? { sources } : undefined });
		const client = createMcpTestClient('design');
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await Promise.all([client.connect(ct), server.connect(st)]);
		try {
			const tool = (await client.listTools()).tools.find((tool) => tool.name === name);
			t.is(Boolean(tool), enabled);
			if (!tool) continue;
			t.truthy(tool.outputSchema);
			t.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ['sourceId']);
			t.like(tool.inputSchema.properties, { sourceId: { minLength: 1, maxLength: 96 } });
			const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
			const invalid = await call({ sourceId: tooLong });
			t.true(invalid.isError);
			t.is(invalid.structuredContent, undefined);
			for (const args of [
				{ sourceId: '../x' },
				{ sourceId: 'https://example.invalid' },
				{ sourceId: 'unknown' },
				{ sourceId: 'other' },
				{ sourceId: input.sourceId, grant: true },
				{ sourceId: input.sourceId, provider: 'x' },
			])
				t.true((await call(args)).isError);
			t.is(calls, 0);
			const result = await call({ sourceId: input.sourceId });
			t.falsy(result.isError, JSON.stringify(result));
			t.deepEqual(result.structuredContent, cli.result);
			source.provider = { ...source.provider };
			grantDesign(source, [], () => true);
			t.true((await call({ sourceId: input.sourceId })).isError);
			const replacement = { ...source };
			grantDesign(replacement, [], () => true);
			sources.set(input.sourceId, replacement);
			t.true((await call({ sourceId: input.sourceId })).isError);
			t.is(calls, 1);
		} finally {
			await client.close();
			await server.close();
		}
	}
});
