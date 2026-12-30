import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import ts from 'typescript';
import {
	checkGeneratedFiles,
	contractTables,
	corePayloadSchema,
	createContractProgram,
	generateContract,
	generatedFiles,
	nativeBytePaths,
	payloadFields,
} from './generate-contracts.mjs';
import { readJson, ROOT } from './repo-utils.mjs';
import { CORE_GENERATED, OPERATION_SHAPE } from './contracts/schema.mjs';

const { z } = createRequire(new URL('../packages/mcp/package.json', import.meta.url))('zod');
const contract = generateContract();

/** Type-checks one source file with the repository options, reading the given files from memory. */
function typeErrorsIn(entry, overrides) {
	const config = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
	const options = {
		...ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT).options,
		types: ['node'],
		noEmit: true,
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile.bind(host);
	const relative = (file) => path.relative(ROOT, file).replaceAll('\\', '/');
	host.readFile = (file) => overrides[relative(file)] ?? read(file);
	return ts
		.getPreEmitDiagnostics(ts.createProgram([path.join(ROOT, entry)], options, host))
		.filter((diagnostic) => diagnostic.file && relative(diagnostic.file.fileName) === entry)
		.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}

test('CLI schemas cover every registered command and reject malformed envelopes; new diagnostic codes fail closed', async () => {
	const { createProgram } = await tsImport('../packages/cli/src/cli.ts', import.meta.url);
	const paths = ['ofgui'];
	function visit(command, prefix = '') {
		for (const child of command.commands) {
			const name = `${prefix}${child.name()}`;
			paths.push(name);
			visit(child, `${name} `);
		}
	}
	visit(createProgram());
	assert.deepEqual(Object.keys(contract.cli).sort(), paths.sort());
	for (const [command, output] of Object.entries(contract.cli)) {
		assert(
			z.fromJSONSchema({ ...output, $defs: contract.$defs }).safeParse({
				schemaVersion: 1,
				command,
				success: false,
				error: { code: 'invalid_arguments', message: 'Invalid arguments' },
			}).success,
			`CLI failure schema: ${command}`,
		);
	}
	const schema = z.fromJSONSchema({ ...contract.cli.validate, $defs: contract.$defs });
	const report = {
		schemaVersion: 1,
		command: 'validate',
		success: true,
		result: { status: 'valid', complete: true, diagnostics: [] },
	};
	assert(schema.safeParse(report).success);
	assert(!schema.safeParse({ ...report, result: { status: 'ready' } }).success);
	assert(!schema.safeParse({ ...report, command: 'inspect' }).success);
	assert(!schema.safeParse({ ...report, success: false }).success);
	assert(
		!schema.safeParse({
			...report,
			result: {
				...report.result,
				diagnostics: [{ code: 'invented', message: 'x', severity: 'error', path: '' }],
			},
		}).success,
	);
	const file = 'packages/core/src/validation.ts';
	const before = readFileSync(path.join(ROOT, file), 'utf8');
	assert.throws(
		() =>
			generateContract(
				createContractProgram(ROOT, {
					[file]: before.replace("| 'invalid_project_xml'", "| 'contract_probe' | 'invalid_project_xml'"),
				}),
			),
		/every formal diagnostic code/,
	);
	const cli = 'packages/cli/src/contracts.ts';
	const source = readFileSync(path.join(ROOT, cli), 'utf8');
	const changed = generateContract(
		createContractProgram(ROOT, { [cli]: source.replace('schemaVersion: 1;', 'schemaVersion: 2;') }),
	);
	assert.notEqual(changed.digest, contract.digest);
	assert.throws(() => checkGeneratedFiles(generatedFiles(changed)), /Generated contract drift/);
});

test('canonical types generate precise schemas for the four representative operations', async () => {
	const schema = (kind) => z.fromJSONSchema({ ...contract.operations[kind], $defs: contract.$defs });
	const { createMcpFixtureProject } = await tsImport('../packages/mcp/test/helpers.ts', import.meta.url);
	const project = createMcpFixtureProject();
	const component = project.packages[0].resources.find((resource) => resource.kind === 'component');
	const rename = { kind: 'renameResource', selector: { packageId: 'p', resourceId: 'r' }, newName: 'new' };
	assert(schema(rename.kind).safeParse(rename).success);
	assert(!schema(rename.kind).safeParse({ ...rename, selector: { packageId: 'p' } }).success);
	const update = {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'p', componentResourceId: 'c', displayNodeId: 'n' },
		props: { text: 'ok', position: { x: 1, y: 2 } },
	};
	assert(schema(update.kind).safeParse(update).success);
	assert(!schema(update.kind).safeParse({ ...update, props: { position: { x: 'wrong', y: 2 } } }).success);
	assert(!schema(update.kind).safeParse({ ...update, props: { inventedProperty: true } }).success);
	const add = { kind: 'addComponent', selector: { packageId: 'p' }, component, atIndex: 0 };
	assert(schema(add.kind).safeParse(add).success);
	assert(
		!schema(add.kind).safeParse({
			...add,
			component: {
				...component,
				component: { ...component.component, displayList: [{ kind: 'text', text: 'incomplete' }] },
			},
		}).success,
	);
	const replace = {
		kind: 'replaceResourceBytes',
		selector: { packageId: 'p', resourceId: 'r' },
		sourceBytes: [0, 255],
	};
	assert(schema(replace.kind).safeParse(replace).success);
	assert(!schema(replace.kind).safeParse({ ...replace, sourceBytes: [256] }).success);
	assert(!schema(replace.kind).safeParse({ ...replace, sourceBytes: new Uint8Array([1]) }).success);
	assert(
		schema('addResourceFolder').safeParse({
			kind: 'addResourceFolder',
			selector: { packageId: 'p' },
			path: '/icons/',
			branch: '',
		}).success,
	);
	assert(
		schema('removeResourceFolder').safeParse({
			kind: 'removeResourceFolder',
			selector: { packageId: 'p', path: '/icons/', branch: '' },
		}).success,
	);
	assert(!schema('removeBranch').safeParse({ kind: 'removeBranch', selector: { branch: '' } }).success);
});

test('current snapshot and bilingual tables match; a canonical field change fails drift checks without editing files', () => {
	checkGeneratedFiles(generatedFiles(contract));
	assert.match(contractTables(contract), /\| `refreshCache` .*`reason\?`/);
	const file = 'packages/core/src/uam/transaction-contracts.ts';
	const before = readFileSync(path.join(ROOT, file), 'utf8');
	const edited = before.replace('newName: string;', 'newName: string; contractProbe?: boolean;');
	assert.notEqual(edited, before);
	const changed = generateContract(createContractProgram(ROOT, { [file]: edited }));
	assert.notEqual(changed.digest, contract.digest);
	const files = generatedFiles(changed);
	assert.throws(() => checkGeneratedFiles(files), /Generated contract drift/);
	assert.throws(
		() => checkGeneratedFiles({ 'docs/guide/contracts.md': files['docs/guide/contracts.md'] }),
		/Generated contract drift/,
	);
	assert.throws(
		() => checkGeneratedFiles({ 'docs/en/guide/contracts.md': files['docs/en/guide/contracts.md'] }),
		/Generated contract drift/,
	);
	// Extraction ignores the runtime envelope table, but type checking still rejects the same unmirrored change.
	assert.deepEqual(typeErrorsIn(OPERATION_SHAPE, {}), []);
	assert(
		typeErrorsIn(OPERATION_SHAPE, { [file]: edited }).some((message) =>
			message.includes("Property 'contractProbe' is missing"),
		),
	);
	assert.equal(readFileSync(path.join(ROOT, file), 'utf8'), before);
	const backendFile = 'packages/backend/src/runtime.ts';
	const backend = readFileSync(path.join(ROOT, backendFile), 'utf8');
	const extraMethod = backend.replace(
		'public getCapabilities()',
		'public contractProbe() { return this.getCapabilities(); }\n\tpublic getCapabilities()',
	);
	assert.notEqual(extraMethod, backend);
	assert.throws(
		() => generateContract(createContractProgram(ROOT, { [backendFile]: extraMethod })),
		/MCP mapping must cover every public Backend method/,
	);
});

test('installed documentation is bound to the package version, source text and generated contract', async () => {
	const { getInstalledDocumentationIndex, readInstalledDocumentation, getInstalledContractSnapshot } = await tsImport(
		'../packages/backend/src/docs.ts',
		import.meta.url,
	);
	const index = getInstalledDocumentationIndex();
	const manifest = JSON.parse(readFileSync(path.join(ROOT, 'packages/backend/package.json'), 'utf8'));
	assert.equal(index.packageName, manifest.name);
	assert.equal(index.packageVersion, manifest.version);
	assert.equal(index.nodeEngine, manifest.engines.node);
	assert.equal(index.contractDigest, contract.digest);
	assert.equal(
		readInstalledDocumentation('workflow').text,
		readFileSync(path.join(ROOT, 'packages/backend/docs/workflow.md'), 'utf8').replaceAll('\r\n', '\n'),
	);
	assert.equal(
		readInstalledDocumentation('restore-limits').text,
		readFileSync(path.join(ROOT, 'docs/published-project-restore-limitations.md'), 'utf8').replaceAll('\r\n', '\n'),
	);
	assert.equal(new Set(index.documents.map((entry) => entry.id)).size, index.documents.length);
	assert.deepEqual(getInstalledContractSnapshot().diagnostics, contract.diagnostics);
	const copy = getInstalledContractSnapshot();
	copy.operations = {};
	assert(Object.keys(getInstalledContractSnapshot().operations).length > 0);
	const files = generatedFiles(contract);
	const docsFile = 'packages/backend/src/generated/docs.ts';
	assert.throws(
		() => checkGeneratedFiles({ [docsFile]: files[docsFile].replace(manifest.version, '0.0.0-drift') }),
		/Generated contract drift/,
	);
});

test('distributed Skill matches installed Skill', async () => {
	const { readInstalledDocumentation } = await tsImport('../packages/backend/src/docs.ts', import.meta.url);
	const source = readFileSync(
		path.join(ROOT, 'packages/backend/docs/skills/openfairygui/SKILL.md'),
		'utf8',
	).replaceAll('\r\n', '\n');
	const files = generatedFiles(contract);
	assert.equal(files['skills/openfairygui/SKILL.md'], source);
	assert.equal(readInstalledDocumentation('skill').text, source);
});

const skillFiles = {
	'SKILL.md': 'skill',
	'references/authoring.md': 'skill/references/authoring',
	'references/publish.md': 'skill/references/publish',
	'references/preview.md': 'skill/references/preview',
	'examples/reward-panel.json': 'skill/examples/reward-panel',
};

function skillFixture(t) {
	const root = mkdtempSync(path.join(tmpdir(), 'ofgui-skill-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function write(file, text) {
		const target = path.join(root, file);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, text);
	}
	for (const file of [
		...Object.keys(generatedFiles(contract)).filter((name) => name.endsWith('.md')),
		'docs/published-project-restore-limitations.md',
		'packages/backend/docs/workflow.md',
		'packages/backend/package.json',
		'packages/cli/package.json',
		'packages/mcp/package.json',
		'packages/backend/src/docs.ts',
		'packages/backend/src/diagnostics.ts',
	])
		write(file, readFileSync(path.join(ROOT, file)));
	const base = 'packages/backend/docs/skills/openfairygui';
	const put = (file, text) => write(`${base}/${file}`, text);
	const entry = '---\nname: openfairygui\ndescription: Use when testing.\n---\n# Fixture\n';
	put('SKILL.md', entry);
	function complete() {
		for (const file of Object.keys(skillFiles).slice(1))
			put(file, file.endsWith('.json') ? '{ "probe": 1 }\n' : `# ${file}\n`);
		put(
			'SKILL.md',
			entry +
				Object.keys(skillFiles)
					.slice(1)
					.map((file) => `[fixture](${file})`)
					.join('\n'),
		);
	}
	function generate() {
		const files = generatedFiles(contract, root);
		for (const name of ['docs', 'contracts']) {
			const file = `packages/backend/src/generated/${name}.ts`;
			write(file, files[file]);
		}
		return files['packages/backend/src/generated/docs.ts'];
	}
	return { root, directory: path.join(root, base), put, write, generate, complete };
}

test('one skill source: only the complete exact companion set can extend a standalone entry', (t) => {
	const { directory, put, complete, generate, write, root } = skillFixture(t);
	assert.doesNotMatch(generate(), /skill\/(references|examples)\//);
	put('SKILL.md', '[probe](references/preview.md)');
	assert.throws(generate, /Invalid Skill reference/);
	put('references/authoring.md', '# probe');
	assert.throws(generate, /Incomplete Skill bundle/);
	complete();
	const digest = () => /"documentationDigest": "([a-f0-9]{64})"/.exec(generate())[1];
	const before = digest();
	put('examples/reward-panel.json', '{ "probe": 2 }\n');
	assert.notEqual(digest(), before);
	put('examples/reward-panel.json', '{');
	assert.throws(generate, SyntaxError);
	put('examples/reward-panel.json', '{}');
	for (const link of [
		'../workflow.md',
		'/SKILL.md',
		'file:///etc/passwd',
		'https://example.org',
		'references/missing.md',
		'references/../SKILL.md',
		'references%2Fpreview.md',
		'references\\preview.md',
	]) {
		put('references/preview.md', `[probe](${link})`);
		assert.throws(generate, /skill/i, link);
	}
	put('references/preview.md', '[probe]: ../workflow.md');
	assert.throws(generate, /skill/i);
	put('references/preview.md', '[probe](examples/reward-panel.json)');
	put('references/extra.md', 'extra');
	assert.throws(generate, /skill/i);
	rmSync(path.join(directory, 'references/extra.md'));
	for (const pkg of ['cli', 'mcp']) {
		const file = `packages/${pkg}/package.json`;
		const manifest = readJson(path.join(root, file));
		write(file, JSON.stringify({ ...manifest, version: '0.0.0-drift' }));
		assert.throws(generate, /version/i);
		write(file, JSON.stringify(manifest));
	}
	const backendFile = 'packages/backend/package.json';
	const backend = readJson(path.join(root, backendFile));
	write(backendFile, JSON.stringify({ ...backend, files: ['docs/', 'dist/'] }));
	assert.throws(generate, /whitelist/i);
	write(backendFile, JSON.stringify(backend));
	const example = path.join(directory, 'examples');
	rmSync(example, { recursive: true });
	write('outside/reward-panel.json', '{}');
	symlinkSync(path.join(root, 'outside'), example, 'junction');
	assert.throws(generate, /skill/i);
});

test('Skill Markdown accepts only exact inline references outside fenced examples', async (t) => {
	const { complete, put, generate } = skillFixture(t);
	complete();
	const quoted = '> [Outside][target]\n>\n> [target]: ../workflow.md';
	const html = '<a href = "../workflow.md">Outside</a>';
	for (const [name, markup] of Object.entries({
		'blockquote reference definition': quoted,
		'spaced HTML attribute': html,
		'nested list definition': '- [target]: ../workflow.md',
		'multiline HTML image': '<IMG\n SRC\t= ../workflow.md>',
		'raw HTML block next to a fence': '<div>\n```\n\n[bad](../workflow.md)\n```',
		autolink: '<https://example.org>',
		'unsupported reference even for present file': '[target]: references/preview.md',
		'image link': '![image](SKILL.md)',
		'unsupported link title': '[label](SKILL.md "title")',
		'multiline destination': '[label](\nSKILL.md)',
		'invalid fence hiding a link': '```bad`info\n[bad](../workflow.md)\n```',
		'unsupported opener cannot reverse fence boundaries': '  ```text\nexample\n```\n[bad](../workflow.md)\n```',
		'unclosed fence': '~~~md\n[bad](../workflow.md)',
		'link after fenced example': '```text\nexample\n```\n' + quoted,
	})) {
		await t.test(name, () => {
			put('SKILL.md', markup);
			assert.throws(generate, /Invalid Skill reference in SKILL.md/);
		});
	}
	put(
		'SKILL.md',
		[
			'> [Preview](references/preview.md) and [example](examples/reward-panel.json)',
			'`docs schema <kind>` and `ofgui doctor [project]`',
			'```markdown',
			quoted,
			html,
			'```',
			'~~~text',
			'[outside](../workflow.md)',
			'~~~',
			'[Back](SKILL.md)',
		].join('\n'),
	);
	assert.doesNotThrow(generate);
});

test('one skill source: synthetic generated bundle reaches CLI and MCP; consumer detects omission and drift', async (t) => {
	const { root, directory, complete, generate, put, write } = skillFixture(t);
	complete();
	const source = generate();
	for (const id of Object.values(skillFiles)) assert(source.includes(`"${id}"`), `Missing ${id}`);
	const manifest = readJson(path.join(root, 'packages/backend/package.json'));
	assert.deepEqual(
		manifest.files.filter((file) => file.startsWith('docs')),
		['docs/workflow.md', ...Object.keys(skillFiles).map((file) => `docs/skills/openfairygui/${file}`)],
	);
	// Point only the public docs entry at the disposable generated source. No build or installation required.
	const config = readJson(path.join(ROOT, 'tsconfig.json'));
	for (const paths of Object.values(config.compilerOptions.paths)) paths[0] = path.resolve(ROOT, paths[0]);
	const docsFile = path.join(root, 'packages/backend/src/docs.ts');
	config.compilerOptions.paths['@openfairygui/backend/docs'] = [docsFile];
	write('tsconfig.json', JSON.stringify(config));
	const tsconfig = path.join(root, 'tsconfig.json');
	const docs = await tsImport(pathToFileURL(docsFile).href, import.meta.url);
	const { packageName, packageVersion, nodeEngine, documentationDigest } = docs.getInstalledDocumentationVersion();
	const expected = {
		version: { packageName, packageVersion, nodeEngine },
		workflow: docs.readInstalledDocumentation('workflow').text,
		restoreLimits: docs.readInstalledDocumentation('restore-limits').text,
	};
	for (const [file, id] of Object.entries(skillFiles))
		expected[id] = readFileSync(path.join(directory, file), 'utf8');
	assert.equal(
		documentationDigest,
		createHash('sha256').update(JSON.stringify(expected)).update(contract.digest).digest('hex'),
	);
	assert.deepEqual(
		docs.findInstalledDocumentation('"probe": 1').documents.map(({ id }) => id),
		['skill/examples/reward-panel'],
	);
	const { createOpenFairyGuiMcpServer } = await tsImport('../packages/mcp/src/server.ts', {
		parentURL: import.meta.url,
		tsconfig,
	});
	const require = createRequire(new URL('../packages/mcp/package.json', import.meta.url));
	const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
	const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
	const server = createOpenFairyGuiMcpServer();
	const client = new Client({ name: 'synthetic-skill', version: 'test' });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	t.after(async () => {
		await client.close();
		await server.close();
	});
	await Promise.all([client.connect(ct), server.connect(st)]);
	const cli = (args) => {
		const output = execFileSync(process.execPath, ['--import', 'tsx/esm', 'packages/cli/src/cli.ts', ...args], {
			cwd: ROOT,
			env: { ...process.env, TSX_TSCONFIG_PATH: tsconfig },
			encoding: 'utf8',
			timeout: 30000,
		});
		const envelope = JSON.parse(output);
		assert(
			z.fromJSONSchema({ ...contract.cli[envelope.command], $defs: contract.$defs }).safeParse(envelope).success,
		);
		return output;
	};
	const { skillSourceHashes, verifySkillDocuments } = await import('./consumer/runtime.mjs');
	const hashes = skillSourceHashes(directory);
	for (const file of Object.keys(skillFiles))
		assert.equal(
			hashes[file],
			createHash('sha256')
				.update(readFileSync(path.join(directory, file)))
				.digest('hex'),
		);
	const verify = () => verifySkillDocuments(directory, hashes, docs, cli, client);
	await verify();
	for (const id of [
		'skill/references/../skill',
		'skill/references/preview.md',
		'skill/examples/reward-panel.json',
		'skill/constructor',
	])
		assert.throws(() => docs.readInstalledDocumentation(id), RangeError);
	assert.throws(
		() => cli(['docs', 'cat', 'skill/../workflow', '--json']),
		(error) => error.status === 1 && JSON.parse(error.stdout).error.code === 'documentation_unavailable',
	);
	for (const pkg of ['backend', 'cli', 'mcp']) {
		const file = `packages/${pkg}/package.json`;
		write(file, JSON.stringify({ ...readJson(path.join(root, file)), version: '0.0.0-drift' }));
	}
	generate();
	assert.throws(
		() => cli(['docs', 'cat', 'skill', '--json']),
		(error) => error.status === 1 && /versions differ/.test(JSON.parse(error.stdout).error.message),
	);
	put('examples/reward-panel.json', '{ "probe": 99 }\n');
	await assert.rejects(verify, /Skill source inventory or byte digest mismatch/);
	rmSync(path.join(directory, 'examples/reward-panel.json'));
	await assert.rejects(verify, /Skill source inventory or byte digest mismatch/);
});

test('generated byte paths cover declared resource snapshots and reject unsupported recursive native bytes', async () => {
	const { decodeToolBytes } = await tsImport('../packages/mcp/src/contract-schema.ts', import.meta.url);
	const resource = { kind: 'misc', sourceBytes: [0, 255], metadata: { sourceBytes: [7, 8] } };
	const input = { project: { packages: [{ resources: [resource] }] } };
	const decoded = decodeToolBytes(input, contract.tools.openProjectSession.bytePaths);
	assert(decoded.project.packages[0].resources[0].sourceBytes instanceof Uint8Array);
	assert.deepEqual(decoded.project.packages[0].resources[0].metadata.sourceBytes, [7, 8]);
	assert.deepEqual(resource.sourceBytes, [0, 255]);
	const batch = {
		operations: [
			{ kind: 'replaceResourceBytes', sourceBytes: [1] },
			{ kind: 'addResource', resource },
			{ kind: 'addPackage', package: { resources: [resource] } },
		],
	};
	const operations = decodeToolBytes(batch, contract.tools.applyTransaction.bytePaths).operations;
	assert(operations[0].sourceBytes instanceof Uint8Array);
	assert(operations[1].resource.sourceBytes instanceof Uint8Array);
	assert(operations[2].package.resources[0].sourceBytes instanceof Uint8Array);
	const byteList = { type: 'array', items: { 'x-openfairygui-native': 'Uint8Array' } };
	const byteListInput = { buffers: [[1], [2]] };
	const byteListPaths = nativeBytePaths({ type: 'object', properties: { buffers: byteList } }, {});
	assert.deepEqual(decodeToolBytes(byteListInput, byteListPaths).buffers, [new Uint8Array([1]), new Uint8Array([2])]);
	const recursive = {
		type: 'object',
		properties: { next: { $ref: '#/$defs/Node' }, bytes: { 'x-openfairygui-native': 'Uint8Array' } },
	};
	assert.throws(() => nativeBytePaths({ $ref: '#/$defs/Node' }, { Node: recursive }), /Recursive native bytes/);
});

test('Core payload table follows canonical snapshot types, drifts with the model and fails closed', () => {
	const { roots, nodes } = corePayloadSchema(contract);
	const rootFields = Object.entries(roots).flatMap(([kind, fields]) =>
		Object.keys(fields).map((field) => `${kind}.${field}`),
	);
	assert.deepEqual(
		rootFields,
		payloadFields(contract).map(([kind, field]) => `${kind}.${field}`),
	);
	assert(rootFields.includes('attachDisplayNode.node') && rootFields.includes('addPackage.package'));
	assert(
		!rootFields.some((field) => /\.(selector|opId|kind|atIndex|newName|favorite)$/.test(field)),
		'Scalars and selectors stay in the envelope table',
	);
	assert.deepEqual(nodes[roots.attachDisplayNode.node].slice(0, 1).concat(nodes[roots.attachDisplayNode.node][2]), [
		'union',
		'kind',
	]);
	// MCP bounds package ids to 1-256 characters; Core checks only that they are strings.
	assert.deepEqual(nodes[nodes[roots.addPackage.package][1].id], ['string']);
	const file = 'packages/core/src/uam/model.ts';
	const before = readFileSync(path.join(ROOT, file), 'utf8');
	const edited = before.replace(
		'export interface UamControllerPage {',
		'export interface UamControllerPage {\n\tcontractProbe?: boolean;',
	);
	assert.notEqual(edited, before);
	const changed = generatedFiles(generateContract(createContractProgram(ROOT, { [file]: edited })));
	assert.match(changed[CORE_GENERATED], /"contractProbe"/);
	assert.throws(() => checkGeneratedFiles({ [CORE_GENERATED]: changed[CORE_GENERATED] }), /Generated contract drift/);
	const tuple = { type: 'array', prefixItems: [{ type: 'string' }], minItems: 1, maxItems: 1, items: false };
	const probe = {
		type: 'object',
		properties: { value: { type: 'object', properties: { tuple }, required: [], additionalProperties: false } },
		required: ['value'],
		additionalProperties: false,
	};
	assert.throws(
		() => corePayloadSchema({ operations: { probe }, $defs: {} }),
		/Unsupported payload schema construct/,
	);
});
