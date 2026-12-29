import { InvalidArgumentError, type Command } from 'commander';
import { readFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isAlias, isMap, isScalar, parseDocument, visit } from 'yaml';
import { designId } from '@openfairygui/functions';
import {
	prepareRegisteredDesign,
	type DesignHost,
	runAuthoring,
	type AuthorHost,
	type AuthorRequest,
	type AuthorResult,
} from '@openfairygui/backend/node';
import { printJson } from '../utils/json-output.js';

function parseRequest(bytes: Uint8Array): AuthorRequest {
	const invalid = new InvalidArgumentError(
		'Expected one UTF-8 JSON or YAML data mapping, with unique string keys and no tags, anchors or aliases.',
	);
	try {
		if (bytes.length > 8 * 1024 * 1024) throw invalid;
		const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		const doc = parseDocument(source, { schema: 'core', uniqueKeys: true, resolveKnownTags: false, merge: false });
		if (
			doc.errors.length ||
			doc.warnings.length ||
			!isMap(doc.contents) ||
			doc.directives.yaml.explicit ||
			/^%/m.test(source)
		)
			throw invalid;
		visit(doc, {
			Node(key, node, parents) {
				if (parents.length > 64 || isAlias(node) || node.tag || node.anchor) throw invalid;
				if (
					key === 'key' &&
					(!isScalar(node) ||
						typeof node.value !== 'string' ||
						(node.type === 'PLAIN' && node.value === '<<'))
				)
					throw invalid;
				if (isScalar(node) && typeof node.value === 'number' && !Number.isFinite(node.value)) throw invalid;
			},
		});
		return doc.toJS({ maxAliasCount: 0 });
	} catch {
		throw invalid;
	}
}

function once(value: string, previous?: string) {
	if (previous !== undefined) throw new InvalidArgumentError('Specify each author option only once.');
	return value;
}

/** Only a trusted process preload may install this capability. No path or module option. */
export function cliAuthorHost(): AuthorHost | undefined {
	const key = Symbol.for('openfairygui.cli.authorHost');
	if (!(key in globalThis)) return;
	const host = Reflect.get(globalThis, key) as AuthorHost;
	if (!host || typeof host !== 'object') throw new Error('Invalid CLI host.');
	return host;
}

export function printAuthorResult(command: 'author' | 'publish', result: AuthorResult, json?: boolean) {
	const blocked = result.status === 'blocked';
	const incomplete = result.blockers.some((b) => b.code === 'validation_incomplete');
	if (json)
		printJson(
			command,
			result,
			blocked
				? {
						code: incomplete
							? 'validation_incomplete'
							: command === 'publish'
								? 'publish_failed'
								: 'command_failed',
						message: 'Authoring blocked; inspect result.blockers.',
					}
				: undefined,
		);
	else console.log(JSON.stringify(result, null, 2));
	process.exitCode = blocked ? (incomplete ? 3 : 1) : 0;
}

export function registerAuthorCommand(program: Command): void {
	program
		.command('design')
		.description('Prepare layers and asset metadata using a host-registered design source ID; never edit.')
		.argument('<sourceId>', 'Registered ID, never a path or URL')
		.option('--json', 'Print one machine-readable envelope')
		.action(async (sourceId: string, options: { json?: boolean }) => {
			if (!designId(sourceId)) throw new InvalidArgumentError('Expected a registered design source ID.');
			const host = Reflect.get(globalThis, Symbol.for('openfairygui.cli.designHost')) as DesignHost | undefined;
			const result = await prepareRegisteredDesign(sourceId, host);
			const blocked = result.status === 'blocked';
			if (options.json)
				printJson(
					'design',
					result,
					blocked
						? { code: 'command_failed', message: 'Design preparation blocked; inspect result.blockers.' }
						: undefined,
				);
			else console.log(JSON.stringify(result, null, 2));
			process.exitCode = blocked ? 1 : 0;
		});
	program
		.command('author')
		.description('Plan or draft in isolation; preview needs a bound renderer. Only save and publish may commit.')
		.argument('<project>', 'Project directory or .fairy file')
		.requiredOption('--request <file>', 'JSON or data-only YAML intent', once)
		.option('--mode <mode>', 'plan, draft, preview, save or publish (must agree with request.mode)', once)
		.option('--plan-id <id>', 'Require this prior plan for the edit', once)
		.option('--json', 'Print one machine-readable envelope')
		.action(
			async (
				project: string,
				options: { request: string; mode?: AuthorRequest['mode']; planId?: string; json?: boolean },
			) => {
				const bytes = await readFile(options.request).catch(() => {
					throw new Error('Cannot read the author request.');
				});
				const request = parseRequest(bytes);
				if (options.mode !== undefined) {
					if (Object.hasOwn(request, 'mode') && request.mode !== options.mode)
						throw new InvalidArgumentError('Conflicting author modes.');
					request.mode = options.mode;
				}
				const selected = path.resolve(project);
				const host = cliAuthorHost();
				if (host) {
					if (host.planId !== undefined && options.planId !== undefined && host.planId !== options.planId)
						throw new InvalidArgumentError('Conflicting plan handles.');
					const result = await runAuthoring(
						selected,
						request,
						Object.create(host, { planId: { value: host.planId ?? options.planId } }),
					);
					return printAuthorResult('author', result, options.json);
				}
				const entry = await lstat(selected).catch(() => {
					throw new Error('Cannot access the selected project.');
				});
				const root = entry.isDirectory() ? selected : path.dirname(selected);
				const result = await runAuthoring(selected, request, {
					allowedProjectRoots: [root],
					privateRoot: process.env.OPENFAIRYGUI_AUTHOR_STORE ?? path.join(homedir(), '.openfairygui-author'),
					permissionId: 'cli:selected-project',
					planId: options.planId,
				});
				printAuthorResult('author', result, options.json);
			},
		);
}
