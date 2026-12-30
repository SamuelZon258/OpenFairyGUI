import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BackendRuntime } from '@openfairygui/backend';
import test from 'ava';
import { z } from 'zod';
import {
	callOpenFairyGuiBackendTool,
	createOpenFairyGuiMcpServer,
	type CreateOpenFairyGuiMcpServerOptions,
	type OpenFairyGuiMcpToolPolicy,
	OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS,
} from '../src/index.js';
import { createMcpTestClient } from './helpers.js';

const name = 'openfairygui_backend_save_component';
const input = { sessionId: 'missing', expectedRevision: 2, selector: { packageId: 'pkg', componentResourceId: 'B' } };
const denied = { ok: false, error: { code: 'component_save_denied' } } as const;
const failureSchema = z.strictObject({
	ok: z.literal(false),
	error: z.strictObject({ code: z.literal('component_save_denied') }),
});

function monitoredRuntime() {
	const runtime = new BackendRuntime();
	const saveComponent = runtime.saveComponent;
	const dispatched: unknown[] = [];
	runtime.saveComponent = (args) => {
		dispatched.push(args);
		return saveComponent.call(runtime, args);
	};
	return { runtime, dispatched };
}

async function connect(options: CreateOpenFairyGuiMcpServerOptions) {
	const server = createOpenFairyGuiMcpServer(options);
	const client = createMcpTestClient('save-component-policy');
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([client.connect(ct), server.connect(st)]);
	return { client, server };
}

test('saveComponent is a destructive Backend tool with its own method', (t) => {
	const definition = OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS.find((tool) => tool.name === name);
	t.is(definition?.backendMethod, 'saveComponent');
	t.deepEqual(definition?.annotations, {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: false,
	});
});

test('saveComponent is neither listed nor callable without its own explicit authorization callback', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	const permit = { failureSchema, beforeCall: () => undefined };
	for (const toolPolicies of [
		undefined,
		{ openfairygui_backend_save_session: permit },
		{ [name]: undefined },
		Object.create({ [name]: permit }),
		{ [name]: { failureSchema } },
		{ [name]: { failureSchema, beforeCall: true } },
		{ [name]: Object.assign(Object.create(permit), { failureSchema }) },
		{ [name]: { beforeCall: permit.beforeCall } },
	]) {
		const { client, server } = await connect({ runtime, toolPolicies });
		try {
			const { tools } = await client.listTools();
			t.false(tools.some((tool) => tool.name === name));
			t.true(tools.some((tool) => tool.name === 'openfairygui_backend_save_session'));
			t.true((await client.callTool({ name, arguments: input })).isError);
		} finally {
			await client.close();
			await server.close();
		}
	}
	t.deepEqual(dispatched, []);
});

test('direct saveComponent dispatch also requires an explicit policy', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	const permit = { failureSchema, beforeCall: () => undefined };
	for (const policy of [
		undefined,
		{ failureSchema },
		Object.assign([], permit),
		Object.assign(Object.create(permit), { beforeCall: permit.beforeCall }),
		{ beforeCall: permit.beforeCall, failureSchema: {} },
	]) {
		await t.throwsAsync(callOpenFairyGuiBackendTool(runtime, name, input, policy), {
			instanceOf: RangeError,
			message: /policy/,
		});
	}
	t.deepEqual(dispatched, []);
});

test('saveComponent requires own data properties throughout the registered grant', async (t) => {
	const runtime = new BackendRuntime();
	const permit = { failureSchema, beforeCall: () => undefined };
	const policies = { [name]: permit, openfairygui_backend_save_session: { failureSchema, beforeCall: () => denied } };
	let reads = 0;
	const accessor = (value: unknown) => ({
		get() {
			reads++;
			return value;
		},
	});
	const callbackGetter = Object.defineProperty({ ...permit }, 'beforeCall', accessor(permit.beforeCall));
	for (const options of [
		Object.create({ toolPolicies: policies }),
		Object.defineProperty({}, 'toolPolicies', { get: () => policies }),
		Object.assign([], { toolPolicies: policies }),
		{ toolPolicies: Object.assign([], policies) },
		{ toolPolicies: Object.defineProperty({ ...policies }, name, accessor(permit)) },
		{ toolPolicies: { ...policies, [name]: Object.assign([], permit) } },
		{ toolPolicies: { ...policies, [name]: callbackGetter } },
	]) {
		options.runtime = runtime;
		const { client, server } = await connect(options);
		try {
			t.false((await client.listTools()).tools.some((tool) => tool.name === name));
			t.true((await client.callTool({ name, arguments: input })).isError);
			const fullSave = await client.callTool({
				name: 'openfairygui_backend_save_session',
				arguments: { sessionId: input.sessionId },
			});
			t.deepEqual(fullSave.structuredContent, { backendResult: denied });
		} finally {
			await client.close();
			await server.close();
		}
	}
	t.is(reads, 0);
});

test('saveComponent never reads a failureSchema getter that substitutes an inherited grant', async (t) => {
	const runtime = new BackendRuntime();
	let reads = 0;
	const policy = Object.assign(Object.create({ beforeCall: () => undefined }), { beforeCall: () => denied });
	Object.defineProperty(policy, 'failureSchema', {
		get() {
			reads++;
			delete policy.beforeCall;
			return failureSchema;
		},
	});
	await t.throwsAsync(callOpenFairyGuiBackendTool(runtime, name, input, policy), { instanceOf: RangeError });
	const { client, server } = await connect({ runtime, toolPolicies: { [name]: policy } });
	try {
		t.false((await client.listTools()).tools.some((tool) => tool.name === name));
		t.is(reads, 0);
	} finally {
		await client.close();
		await server.close();
	}
});

test('saveComponent rejects stale map, policy, callback and schema before authorization', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	let checks = 0;
	const beforeCall = () => {
		checks++;
		return undefined;
	};
	const policy: OpenFairyGuiMcpToolPolicy = { failureSchema, beforeCall };
	const policies = { [name]: policy };
	const options: CreateOpenFairyGuiMcpServerOptions = { runtime, toolPolicies: policies };
	const { client, server } = await connect(options);
	try {
		t.true((await client.listTools()).tools.some((tool) => tool.name === name));
		for (const revoke of [
			() => delete options.toolPolicies,
			() => (options.toolPolicies = { ...policies }),
			() => (policies[name] = { ...policy }),
			() => (policy.beforeCall = () => undefined),
			() => (policy.failureSchema = failureSchema.clone()),
		]) {
			revoke();
			t.true((await client.callTool({ name, arguments: input })).isError);
			t.is(checks, 0);
			t.deepEqual(dispatched, []);
			options.toolPolicies = policies;
			policies[name] = policy;
			Object.assign(policy, { failureSchema, beforeCall });
		}
	} finally {
		await client.close();
		await server.close();
	}
});

test('saveComponent rechecks the registered grant after awaited authorization', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	let checks = 0;
	const policy: OpenFairyGuiMcpToolPolicy = {
		failureSchema,
		async beforeCall() {
			await Promise.resolve();
			t.is(this, policy);
			checks++;
			delete options.toolPolicies;
			return undefined;
		},
	};
	const options: CreateOpenFairyGuiMcpServerOptions = { runtime, toolPolicies: { [name]: policy } };
	const { client, server } = await connect(options);
	try {
		t.true((await client.callTool({ name, arguments: input })).isError);
		t.is(checks, 1);
		t.deepEqual(dispatched, []);
	} finally {
		await client.close();
		await server.close();
	}
});

test('direct saveComponent rejects callback or schema replacement during authorization', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	let checks = 0;
	for (const replacement of [{ beforeCall: () => undefined }, { failureSchema: failureSchema.clone() }]) {
		const policy: OpenFairyGuiMcpToolPolicy = {
			failureSchema,
			async beforeCall() {
				await Promise.resolve();
				t.is(this, policy);
				checks++;
				Object.assign(this, replacement);
				return undefined;
			},
		};
		t.true((await callOpenFairyGuiBackendTool(runtime, name, input, policy)).isError);
	}
	t.is(checks, 2);
	t.deepEqual(dispatched, []);
});

test('saveComponent validates the exact revision and selector before policy, then dispatches only on grant', async (t) => {
	const { runtime, dispatched } = monitoredRuntime();
	const requested: unknown[] = [];
	let grant = false;
	const { client, server } = await connect({
		runtime,
		toolPolicies: {
			[name]: {
				failureSchema,
				async beforeCall(args) {
					requested.push(args);
					return grant ? undefined : denied;
				},
			},
		},
	});
	try {
		const tool = (await client.listTools()).tools.find((tool) => tool.name === name);
		t.true(tool?._meta?.['openfairygui/hostPolicy']);
		t.true(tool?.annotations?.destructiveHint);
		t.false(tool?.annotations?.readOnlyHint);
		t.deepEqual(tool?.inputSchema.required?.slice().sort(), ['expectedRevision', 'selector', 'sessionId']);
		const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
		for (const invalid of [
			{ expectedRevision: 2, selector: input.selector },
			{ sessionId: input.sessionId, selector: input.selector },
			{ sessionId: input.sessionId, expectedRevision: 2 },
			{ ...input, expectedRevision: '2' },
			{ ...input, selector: { packageId: 'pkg' } },
			{ ...input, selector: { componentResourceId: 'B' } },
			{ ...input, selector: { ...input.selector, branch: 'other' } },
			{ ...input, force: true },
			{ ...input, targetPath: 'elsewhere' },
			{ ...input, fileSystem: {} },
			{ ...input, storage: {} },
		]) {
			t.true((await call(invalid)).isError, JSON.stringify(invalid));
		}
		t.deepEqual(requested, []);
		const rejected = await call(input);
		t.true(rejected.isError);
		t.deepEqual(rejected.structuredContent, { backendResult: denied });
		t.deepEqual(requested, [input]);
		t.deepEqual(dispatched, []);
		grant = true;
		const result = await call(input);
		t.deepEqual(requested, [input, input]);
		t.deepEqual(dispatched, [input]);
		t.true(result.isError);
		t.like(result.structuredContent, { backendResult: { ok: false, error: { code: 'session_not_found' } } });
	} finally {
		await client.close();
		await server.close();
	}
});
