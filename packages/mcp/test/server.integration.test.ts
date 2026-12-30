import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import test from 'ava';
import { BackendRuntime } from '@openfairygui/backend';
import { createOpenFairyGuiMcpServer, OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS } from '../src/index.js';

test('createOpenFairyGuiMcpServer exposes default backend P2 tools over MCP transport', async (t) => {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const server = createOpenFairyGuiMcpServer({
		runtime: new BackendRuntime(),
		version: 'test',
	});
	const client = new Client({ name: 'openfairygui-mcp-test', version: 'test' });

	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	try {
		const tools = await client.listTools();
		const defaultDefinitions = OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS.filter(
			(tool) => tool.name !== 'openfairygui_backend_save_component',
		);
		t.is(tools.tools.length, 18);
		t.deepEqual(
			tools.tools.map((tool) => tool.name),
			[...defaultDefinitions.map((tool) => tool.name), 'openfairygui_docs_read'],
		);
		for (const definition of defaultDefinitions) {
			const tool = tools.tools.find((candidate) => candidate.name === definition.name);
			t.truthy(tool);
			t.is(tool?._meta?.['openfairygui/backendMethod'], definition.backendMethod);
			t.is(tool?._meta?.['openfairygui/adapter'], 'backend');
			t.truthy(tool?.outputSchema);
		}

		const capabilities = await client.callTool(
			{
				name: 'openfairygui_backend_get_capabilities',
				arguments: {},
			},
			CallToolResultSchema,
		);
		t.false(capabilities.isError ?? false);
		t.truthy((capabilities.structuredContent as { backendResult?: unknown } | undefined)?.backendResult);
		const [content] = capabilities.content as Array<{ type: string; text?: string }>;
		const text = content?.type === 'text' ? (content.text ?? '') : '';
		t.is(text, 'Result available in structuredContent.backendResult.');
	} finally {
		await client.close();
		await server.close();
	}
});
