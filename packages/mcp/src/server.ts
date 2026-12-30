import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
	createNodeBackendRuntime,
	designId,
	prepareRegisteredDesign,
	type DesignHost,
	runAuthoring,
	runSavedPublish,
	type AuthorResult,
	type AuthorHost,
	type AuthorInput,
} from '@openfairygui/backend/node';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { getInstalledDocumentationIndex, readInstalledDocumentation } from '@openfairygui/backend/docs';
import { isOpenFairyGuiMcpPayloadWithinBudget } from './tool-definitions.js';
import { registerOpenFairyGuiBackendPrompts } from './prompt-definitions.js';
import { registerOpenFairyGuiBackendResources } from './resource-definitions.js';
import { compactToolSchema, contractObjectSchema, CONTRACT_SNAPSHOT } from './contract-schema.js';
import {
	bindBackendTool,
	ownPolicyValue,
	type OpenFairyGuiBackendRuntime,
	type OpenFairyGuiMcpToolPolicy,
} from './tool-handler.js';
import { OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS, type OpenFairyGuiBackendToolName } from './tool-definitions.js';

const require = createRequire(import.meta.url);
declare const __OPENFAIRYGUI_PACKAGE_VERSION__: string | undefined;

function getInjectedPackageVersion(): string | null {
	const version = typeof __OPENFAIRYGUI_PACKAGE_VERSION__ === 'string' ? __OPENFAIRYGUI_PACKAGE_VERSION__ : null;
	return typeof version === 'string' && version.length > 0 ? version : null;
}

function readPackageVersion(): string {
	const injectedVersion = getInjectedPackageVersion();
	if (injectedVersion) return injectedVersion;
	try {
		const pkg = require('../package.json') as { version?: unknown };
		if (typeof pkg.version === 'string' && pkg.version.length > 0) {
			return pkg.version;
		}
	} catch {
		// Keep the MCP server usable when executed from a bundled artifact missing package.json.
	}
	return '0.0.0-dev';
}

const PACKAGE_VERSION = readPackageVersion();

export const DEFAULT_INSTRUCTIONS = [
	'Read openfairygui_docs_read with id index, then workflow and the needed operation/method documents.',
	'Open a project directory or .fairy file within the configured allowed roots.',
	'Read the project outline, then query exact entity IDs and their current revision.',
	'Preflight the operation batch with expectedRevision before applying it.',
	'Apply at that same revision; on stale_write re-query and reconsider, never retry blindly.',
	'Validate the edited session, save with its current revision, and close the session when finished.',
].join('\n');

export interface CreateOpenFairyGuiMcpServerOptions {
	/** Separate intake only; no project, service or credential arguments. */
	designHost?: DesignHost;
	/** Opt-in host authority, independent of the low-level runtime and publish hook. */
	authorHost?: Omit<AuthorHost, 'planId'>;
	/** Separate opt-in: publish saved sources using only the host's fixed scope. */
	savedPublishHost?: Omit<AuthorHost, 'planId'>;
	/** Explicit host-owned publishing authority. Absent by default; host validates paths, permissions and plugin policy. */
	publish?: (input: {
		projectPath: string;
		outputDirectory: string;
		packageNames?: string[];
	}) => Promise<CallToolResult>;
	runtime?: OpenFairyGuiBackendRuntime;
	/** Filesystem roots exposed by the default Node backend runtime. Defaults to process.cwd(). */
	allowedProjectRoots?: readonly string[];
	name?: string;
	version?: string;
	/** Host guidance returned by the SDK initialize handshake. */
	instructions?: string;
	/**
	 * Per-tool Host failures do not change the canonical Backend contracts.
	 * Selective saves require an explicit openfairygui_backend_save_component policy.
	 */
	toolPolicies?: Partial<Record<OpenFairyGuiBackendToolName, OpenFairyGuiMcpToolPolicy>>;
}

function authorResponse(result: AuthorResult) {
	return {
		isError: result.status === 'blocked',
		structuredContent: { ...result },
		content: [{ type: 'text' as const, text: result.blockers[0]?.code ?? result.status }],
	};
}

export function createOpenFairyGuiMcpServer(options: CreateOpenFairyGuiMcpServerOptions = {}): McpServer {
	if (options.publish && (options.savedPublishHost || options.authorHost?.workflow))
		throw new Error('Do not combine legacy and verified publishing authority.');
	for (const name of Object.keys(options.toolPolicies ?? {})) {
		if (!OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS.some((definition) => definition.name === name)) {
			throw new RangeError(`Unknown OpenFairyGUI backend MCP tool policy: ${name}`);
		}
	}
	const runtime =
		options.runtime ??
		createNodeBackendRuntime({
			allowedProjectRoots: options.allowedProjectRoots ?? [process.cwd()],
		});
	const server = new McpServer(
		{
			name: options.name ?? 'openfairygui-mcp',
			version: options.version ?? PACKAGE_VERSION,
		},
		{ instructions: options.instructions ?? DEFAULT_INSTRUCTIONS },
	);

	for (const definition of OPENFAIRYGUI_BACKEND_TOOL_DEFINITIONS) {
		// Other tools retain legacy policy lookup. Only own data properties can grant a selective write.
		const selective = definition.backendMethod === 'saveComponent';
		const policies = selective ? ownPolicyValue(options, 'toolPolicies') : options.toolPolicies;
		const selected = selective ? ownPolicyValue(policies, definition.name) : policies?.[definition.name];
		const tool = bindBackendTool(
			runtime,
			definition,
			selected,
			() =>
				ownPolicyValue(options, 'toolPolicies') === policies &&
				ownPolicyValue(policies, definition.name) === selected,
		);
		if (!tool) continue;
		const { policy } = tool;
		let outputSchema: z.ZodObject | undefined;
		const getOutputSchema = () =>
			(outputSchema ??= policy
				? definition.outputSchema.extend({
						backendResult: z.union([definition.outputSchema.shape.backendResult, policy.failureSchema]),
					})
				: definition.outputSchema);
		const metadata = {
			name: definition.name,
			title: definition.title,
			description: definition.description,
			annotations: definition.annotations,
			_meta: {
				'openfairygui/backendMethod': definition.backendMethod,
				'openfairygui/adapter': 'backend',
				'openfairygui/contractDigest': CONTRACT_SNAPSHOT.digest,
				...(policy ? { 'openfairygui/hostPolicy': true } : {}),
			},
		};
		server.registerTool(
			definition.name,
			{
				...metadata,
				inputSchema: compactToolSchema(
					() => definition.inputSchema,
					'input',
					(value) =>
						isOpenFairyGuiMcpPayloadWithinBudget(
							value,
							CONTRACT_SNAPSHOT.tools[definition.backendMethod].bytePaths,
						),
				),
				outputSchema: compactToolSchema(getOutputSchema, 'output'),
			},
			tool.call,
		);
	}
	server.registerTool(
		'openfairygui_docs_read',
		{
			title: 'Read installed documentation',
			description:
				'Read index first, then an exact document ID from that index. Offline, read-only and bound to the installed version.',
			inputSchema: z.object({ id: z.string().min(1).max(256).default('index') }),
			_meta: { 'openfairygui/contractDigest': CONTRACT_SNAPSHOT.digest },
			annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		},
		async ({ id }) => {
			try {
				return {
					content: [
						{
							type: 'text' as const,
							text:
								id === 'index'
									? JSON.stringify(getInstalledDocumentationIndex())
									: readInstalledDocumentation(id).text,
						},
					],
				};
			} catch {
				return {
					isError: true,
					content: [{ type: 'text' as const, text: 'Unknown document ID; read index for available IDs.' }],
				};
			}
		},
	);

	registerOpenFairyGuiBackendResources(server, runtime);
	if (options.designHost) {
		const host = options.designHost;
		const registered = new Map(
			[...host.sources].map(([id, source]) => [id, { source, provider: source.provider }]),
		);
		const output = contractObjectSchema(CONTRACT_SNAPSHOT.design.output);
		server.registerTool(
			'openfairygui_host_design',
			{
				title: 'Prepare a registered design',
				description:
					'Prepare structured layers and staged asset metadata only. May use services explicitly approved by the host; never edits the project.',
				// JSON Schema counts code points; Zod max() counts UTF-16 code units.
				inputSchema: z.strictObject({ sourceId: z.string().min(1).refine(designId).meta({ maxLength: 96 }) }),
				outputSchema: compactToolSchema(() => output, 'output'),
				_meta: { 'openfairygui/contractDigest': CONTRACT_SNAPSHOT.digest },
				annotations: {
					readOnlyHint: false,
					destructiveHint: false,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			async ({ sourceId }) => {
				const registration = registered.get(sourceId);
				const result = await prepareRegisteredDesign(
					sourceId,
					registration &&
						registration.source === host.sources.get(sourceId) &&
						registration.provider === registration.source.provider
						? host
						: undefined,
				);
				return {
					isError: result.status === 'blocked',
					structuredContent: { ...result },
					content: [{ type: 'text' as const, text: result.blockers[0]?.code ?? result.status }],
				};
			},
		);
	}
	if (options.authorHost) {
		const host = options.authorHost;
		// Registration caps authority; a live grant may be revoked but not enlarged behind the advertised tool.
		const { workflow, preview } = host;
		const registered = Object.create(host, {
			workflow: { get: () => (host.workflow === workflow ? workflow : undefined) },
			preview: { get: () => (host.preview === preview ? preview : undefined) },
		});
		const input = contractObjectSchema(CONTRACT_SNAPSHOT.author.input);
		const output = contractObjectSchema(CONTRACT_SNAPSHOT.author.output);
		server.registerTool(
			'openfairygui_host_author',
			{
				title: 'Author through the configured host',
				description:
					'Use explicit plan or draft for isolation. Preview requires a bound renderer and returns image IDs and layout issues, never private files. With workflow authority save commits sources; default or publish commits sources and verified outputs.',
				inputSchema: compactToolSchema(
					() => input,
					'input',
					(value) =>
						isOpenFairyGuiMcpPayloadWithinBudget(value) &&
						Buffer.byteLength(JSON.stringify(value)) <= 8 * 1024 * 1024,
				),
				outputSchema: compactToolSchema(() => output, 'output'),
				_meta: { 'openfairygui/contractDigest': CONTRACT_SNAPSHOT.digest },
				annotations: {
					readOnlyHint: false,
					destructiveHint: Boolean(workflow),
					idempotentHint: false,
					openWorldHint: Boolean(workflow || preview),
				},
			},
			async (args: Record<string, unknown>) => {
				const { projectPath, request, planId } = args as unknown as AuthorInput;
				// Only the handle belongs to this call. Backend rechecks the live grant after preflight.
				return authorResponse(
					await runAuthoring(projectPath, request, Object.create(registered, { planId: { value: planId } })),
				);
			},
		);
	}
	if (options.savedPublishHost) {
		const host = options.savedPublishHost;
		const output = contractObjectSchema(CONTRACT_SNAPSHOT.author.output);
		server.registerTool(
			'openfairygui_host_publish',
			{
				title: 'Verify and publish saved sources',
				description: 'Commit verified outputs for the host-selected packages, excluding unsaved edits.',
				inputSchema: z.strictObject({ projectPath: z.string().min(1).max(4096) }),
				outputSchema: compactToolSchema(() => output, 'output'),
				_meta: { 'openfairygui/contractDigest': CONTRACT_SNAPSHOT.digest },
				annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
			},
			async ({ projectPath }) => authorResponse(await runSavedPublish(projectPath, host)),
		);
	}
	if (options.publish) {
		server.registerTool(
			'openfairygui_host_publish',
			{
				title: 'Publish project through host',
				description:
					'Publish saved project files through an explicitly enabled host. Host owns path authorization, output policy and plugin execution; unsaved session edits are not included.',
				inputSchema: z.object({
					projectPath: z.string().min(1).max(4096),
					outputDirectory: z.string().min(1).max(4096),
					packageNames: z.array(z.string().min(1).max(256)).max(1000).optional(),
				}),
				annotations: {
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: false,
				},
			},
			options.publish,
		);
	}
	registerOpenFairyGuiBackendPrompts(server);

	return server;
}
