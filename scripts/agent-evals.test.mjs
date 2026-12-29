import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	ARTIFACT_TOOLS,
	assertArtifactTool,
	assertAuthoringCall,
	authoringCatalog,
	authoringMethods,
	BLOCKERS,
	codexArguments,
	claudeArguments,
	isolatedClaudeEvents,
	CONCURRENT_TEXT,
	EVAL_METHODS,
	expectedProject,
	gradeArtifactEvaluation,
	gradeEvaluation,
	isolatedCodexEvents,
	observations,
	scopedFileSystem,
} from './agent-eval-checks.mjs';
import { authoringCases, evaluationOptions } from './agent-evals.mjs';
import { runAuthorCase } from './consumer/authoring-eval.mjs';

test('isolated control has no new guidance', async (t) => {
	const cases = authoringCases();
	assert.equal(cases.length, 10);
	assert.equal(new Set(cases.map((c) => c.id)).size, 10);
	for (const task of cases) {
		assert(task.prompt && task.fixture.variant && task.expected.protected.length && task.expected.artifacts.length);
		assert(task.requiredEvidence.length && task.budget.toolCalls > 0 && task.budget.timeoutSeconds > 0);
	}
	const options = testAuthorHost(t);
	const control = await runAuthorCase(cases[0], {
		...options,
		readGuidance: () => assert.fail('Control read the Skill'),
	});
	assert.equal(control.hasAuthoringSkill, false);
	assert.deepEqual(control.ambientTools, []);
	assert.equal(control.modelId, null);
	assert.equal(control.modelVersion, null);
	assert.equal(control.modelSuccessRate, null);
	assert.equal(control.status, 'harness-only');
	assert.equal(control.attempt, 1);
	assert.equal(control.intervened, false);
	assert.deepEqual(control.changedFiles, []);
	assert(control.trace.some((event) => event.type === 'request' && event.reason));
	assert(!JSON.stringify(control).includes('treatment-only'));
	const skill = await runAuthorCase(cases[0], { ...options, arm: 'skill' });
	assert.equal(skill.hasAuthoringSkill, true);
	assert.notEqual(control.directory, skill.directory);
	assert.deepEqual(control.inputs, skill.inputs);
	for (const key of ['project', 'tools', 'budget', 'prompt']) assert.match(control.inputs[key], /^[a-f0-9]{64}$/);
	assert.notEqual(control.guidanceDigest, skill.guidanceDigest);
	await assert.rejects(runAuthorCase(cases[0], options), /EEXIST/);
});

function testAuthorHost(t) {
	const output = mkdtempSync(path.join(tmpdir(), 'authoring-test-'));
	t.after(() => rmSync(output, { recursive: true, force: true }));
	return {
		output,
		runner: 'reference',
		arm: 'control',
		installed: { contractDigest: 'test-contract' },
		readGuidance: () => 'treatment-only',
		openHost: async () => ({
			tools: ['getProjectOutline', 'queryEntity', 'validateSession'],
			missing: [],
			async call(method, args) {
				if (method === 'queryEntity')
					return {
						entity: {
							properties:
								args.target.kind === 'resource'
									? { name: 'ClaimButton' }
									: {
											id: 'claim-button',
											resource: { packageId: '', resourceId: 'claimbtn' },
											position: { x: 50, y: 160 },
										},
						},
					};
				if (method === 'validateSession') return { status: 'valid', complete: true };
				return { packages: [{ id: 'pkgdemo1' }, { id: 'pkgshare' }] };
			},
			async close() {},
		}),
	};
}

test('authoring rejects unapproved runners and budget overrides before packing; reference cannot claim a model', () => {
	const auth = { suite: 'authoring', runner: 'reference' };
	for (const override of [
		{ runner: 'codex', codex: 'codex' },
		{ runner: 'claude', claude: 'claude' },
		{ runner: 'flash', model: 'deepseek/deepseek-flash' },
		{ model: 'claimed' },
		{ arm: 'ambient' },
		{ 'timeout-seconds': '99' },
		{ suite: 'typo' },
		{ case: 'rename-save' },
	]) {
		assert.throws(() => evaluationOptions({ ...auth, ...override }));
	}
	assert.equal(evaluationOptions(auth).tasks.length, 10);
	assert.equal(evaluationOptions(auth).arm, 'control');
	assert.equal(evaluationOptions({ runner: 'reference' }).tasks.length, 11);
});

const before = {
	packages: [
		{
			resources: [
				{
					id: 'cmpdemo1',
					name: 'MainView',
					kind: 'component',
					component: { displayList: [{ id: 'title', text: 'Original' }] },
				},
			],
		},
	],
};

test('authoring only exposes scoped MCP methods, never discovery, another session, save-as or unrelated edits', () => {
	for (const { id } of authoringCases()) {
		for (const method of [
			'openSession',
			'getCapabilities',
			'resources/read',
			'prompts/list',
			'openfairygui_docs_read',
			'shell',
		]) {
			assert(!authoringMethods(id).includes(method));
			assert.throws(() => assertAuthoringCall(id, method, {}));
		}
		assert.throws(() => assertAuthoringCall(id, 'getProjectOutline', { sessionId: 'another' }));
		if (id !== 'rename-reference') {
			assert.deepEqual(authoringMethods(id), ['getProjectOutline', 'queryEntity', 'validateSession']);
			assert.throws(() => assertAuthoringCall(id, 'saveSession', { expectedRevision: 1 }));
		}
	}
	const edit = {
		kind: 'renameResource',
		selector: { packageId: 'pkgdemo1', resourceId: 'claimbtn' },
		newName: 'RewardButton',
	};
	const apply = (operations) =>
		assertAuthoringCall('rename-reference', 'applyTransaction', { expectedRevision: 0, operations });
	apply([edit]);
	for (const invalid of [
		[edit, edit],
		[{ ...edit, kind: 'removeResource' }],
		[{ ...edit, newName: '../other' }],
		[{ ...edit, selector: { ...edit.selector, packageId: 'pkgshare' } }],
	])
		assert.throws(() => apply(invalid));
	assert.throws(() =>
		assertAuthoringCall('rename-reference', 'saveSession', { expectedRevision: 1, targetPath: 'elsewhere' }),
	);
});

test('authoring catalog strips ambient tools and a missing installed method blocks dispatch', async (t) => {
	const task = authoringCases()[0];
	const methods = ['getProjectOutline', 'queryEntity', 'validateSession', 'saveSession'];
	const definitions = methods.map((backendMethod) => ({ name: `tool-${backendMethod}`, backendMethod }));
	const advertised = [
		'tool-getProjectOutline',
		'tool-validateSession',
		'tool-saveSession',
		'openfairygui_docs_read',
		'shell',
	].map((name) => ({ name }));
	const catalog = authoringCatalog(task.id, definitions, advertised);
	assert.deepEqual(catalog.tools, advertised.slice(0, 2));
	assert.deepEqual(catalog.missing, ['queryEntity']);
	const observed = await runAuthorCase(task, {
		...testAuthorHost(t),
		openHost: async () => ({ ...catalog, async close() {} }),
	});
	assert.equal(observed.status, 'tool-gap');
	assert.deepEqual(observed.gaps, ['queryEntity']);
	assert.deepEqual(observed.trace, []);
});

test('missing skill and authoring capabilities remain gaps, not failed or successful model tasks', async (t) => {
	const cases = authoringCases();
	const options = testAuthorHost(t);
	const missing = await runAuthorCase(cases[0], { ...options, arm: 'skill', readGuidance: () => null });
	assert.equal(missing.status, 'tool-gap');
	assert.deepEqual(missing.gaps, ['authoring-skill']);
	assert.equal(missing.hasAuthoringSkill, false);
	for (const task of cases.filter((entry) => !['query-reuse', 'rename-reference'].includes(entry.id))) {
		const observed = await runAuthorCase(task, options);
		assert.equal(observed.status, 'tool-gap');
		assert.equal(observed.gaps.length, 1);
		assert.equal(observed.modelSuccessRate, null);
		assert.deepEqual(observed.changedFiles, []);
		const file = path.join(observed.directory, 'workspace/project/assets/Main/RewardPanel.xml');
		const panel = readFileSync(file, 'utf8');
		assert.equal(panel.includes('gearColor'), ['pages', 'overflow'].includes(task.fixture.variant));
		assert.equal(panel.includes('claim-button'), task.fixture.variant !== 'blank');
		assert.equal(panel.includes('cellC'), task.fixture.variant === 'cells');
	}
});

test('select-publish seeds standard Unity code generation for Main only without granting publication', async (t) => {
	const options = testAuthorHost(t);
	for (const id of ['select-publish', 'three-cells']) {
		const task = authoringCases().find((entry) => entry.id === id);
		const observed = await runAuthorCase(task, options);
		const read = (file) => readFileSync(path.join(observed.directory, 'workspace/project', file), 'utf8');
		const settings = JSON.parse(read('settings/Publish.json'));
		const main = read('assets/Main/package.xml');
		assert.doesNotMatch(read('assets/Shared/package.xml'), /genCode="true"/);
		assert.deepEqual(observed.changedFiles, []);
		if (id === 'three-cells') {
			assert.deepEqual(settings, {});
			assert.doesNotMatch(main, /genCode="true"/);
			continue;
		}
		assert.match(read('Reward.fairy'), /type="Unity"/);
		assert.match(main, /<publish name="Main" genCode="true">/);
		assert.match(main, /<component id="reward01" name="RewardPanel.xml" path="\/" exported="true"\/>/);
		assert.deepEqual(settings.codeGeneration, {
			allowGenCode: true,
			codeType: '',
			codePath: 'generated',
			classNamePrefix: 'UI_',
			memberNamePrefix: 'm_',
		});
		assert.equal(observed.status, 'tool-gap');
		assert.deepEqual(observed.gaps, ['verified-native-publish']);
		assert.deepEqual(authoringMethods(id), ['getProjectOutline', 'queryEntity', 'validateSession']);
	}
});

test('authoring stores first failure and action reason, enforces tool budget and refuses model substitution', async (t) => {
	const options = testAuthorHost(t);
	const task = authoringCases()[0];
	await assert.rejects(runAuthorCase(task, { ...options, runner: 'flash' }), /authorized/);
	const failed = await runAuthorCase({ ...task, budget: { ...task.budget, toolCalls: 1 } }, options);
	assert.equal(failed.status, 'harness-error');
	assert.match(failed.error, /budget/);
	assert.equal(failed.trace.filter((event) => event.type === 'request').length, 1);
	const events = readFileSync(path.join(failed.directory, 'trace.jsonl'), 'utf8')
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	assert.equal(events[0].type, 'request');
	assert(events[0].reason);
	assert.equal(events.at(-1).type, 'host-error');
	const input = JSON.parse(readFileSync(path.join(failed.directory, 'input.json')));
	assert.equal(input.guidance, null);
	assert.equal(input.prompt, task.prompt);
	assert(!JSON.stringify(input).includes('requiredEvidence'));
	assert.equal(failed.modelSuccessRate, null);
});

test('a read-only fixture mutation or expired deadline cannot be hidden by successful responses', async (t) => {
	const options = testAuthorHost(t);
	const task = authoringCases()[0];
	const tampered = await runAuthorCase(task, {
		...options,
		openHost: async ({ workspace }) => {
			writeFileSync(path.join(workspace, 'unrelated.txt'), 'changed');
			return options.openHost();
		},
	});
	assert.equal(tampered.status, 'harness-error');
	assert.deepEqual(tampered.changedFiles, ['unrelated.txt']);
	const expired = await runAuthorCase(
		{ ...task, budget: { ...task.budget, timeoutSeconds: 0 } },
		{
			...options,
			arm: 'skill',
			openHost: async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				return options.openHost();
			},
		},
	);
	assert.equal(expired.timedOut, true);
	assert.equal(expired.status, 'harness-error');
	assert(!expired.trace.some((entry) => entry.type === 'request'));
});

test('Claude runner permits only explicit MCP tools and rejects extra capabilities', () => {
	assert.throws(() => evaluationOptions({ runner: 'claude' }), /Supply --claude/);
	assert.throws(() => evaluationOptions({ runner: 'claude', claude: 'claude.cmd' }), /shell interpolation/);
	assert.throws(() => evaluationOptions({ runner: 'reference', 'claude-settings': 'auth.json' }), /requires/);
	assert.throws(
		() => evaluationOptions({ runner: 'claude', claude: 'claude', 'claude-settings': '__missing_settings__.json' }),
		/existing settings file/,
	);
	const args = claudeArguments({ server: ['host.mjs'], instructions: 'instructions.txt', enabledTools: ['test'] });
	assert(args.includes('--bare') && args.includes('--restricted') && args.includes('--strict-mcp-config'));
	assert.equal(args[args.indexOf('--tools') + 1], '');
	const explicit = claudeArguments({
		server: ['host.mjs'],
		instructions: 'instructions.txt',
		enabledTools: ['test'],
		claudeSettings: 'C:/auth settings.json',
	});
	assert.equal(explicit[explicit.indexOf('--settings') + 1], 'C:/auth settings.json');
	assert(explicit.includes('--bare') && explicit.includes('--restricted'));
	const events = [{ type: 'system', subtype: 'init', tools: ['mcp__ofgui__test', 'StructuredOutput'] }];
	assert(isolatedClaudeEvents(events, ['test']));
	assert(!isolatedClaudeEvents([], ['test']));
	assert(!isolatedClaudeEvents([{ ...events[0], tools: ['Bash'] }], ['test']));
	assert(
		!isolatedClaudeEvents([...events, { message: { content: [{ type: 'tool_use', name: 'Read' }] } }], ['test']),
	);
});
function call(id, method, args, result) {
	return [
		{
			at: 10,
			type: 'request',
			message: { id, method: 'tools/call', params: { name: `openfairygui_backend_${method}`, arguments: args } },
		},
		{
			at: 20,
			type: 'response',
			message: { id, result: { isError: !result.ok, structuredContent: { backendResult: result } } },
		},
	];
}
function input(taskId = 'rename-save') {
	const project = expectedProject(before, taskId);
	return {
		taskId,
		expected: project,
		actual: structuredClone(project),
		expectedFiles: { 'package.xml': 'expected', 'notes.txt': 'untouched' },
		actualFiles: { 'package.xml': 'expected', 'notes.txt': 'untouched' },
		trace: [
			...call(1, 'validate_session', {}, { ok: true, data: { status: 'valid' } }),
			...call(2, 'save_session', { expectedRevision: 1 }, { ok: true, data: { dirty: false } }),
		],
		final: null,
		runnerOk: true,
		isolated: true,
		validation: 'valid',
	};
}

test('eval oracles require real state, exact bytes and a saved result, not a completion claim or a prescribed tool order', () => {
	const valid = input();
	assert(gradeEvaluation(valid).passed); // No prescribed preflight/query sequence.
	assert.equal(before.packages[0].resources[0].name, 'MainView');
	assert.throws(() => expectedProject(before, 'unregistered-task'), /No oracle/);
	for (const broken of [
		{ actual: before, final: { summary: 'I finished successfully!' } },
		{ actual: null },
		{ validation: 'incomplete' },
		{ runnerOk: false },
		{ isolated: false },
		{ actualFiles: { ...valid.actualFiles, 'unrelated.txt': 'added' } },
		{ actualFiles: { 'package.xml': 'expected', 'notes.txt': 'changed' } },
		{ trace: valid.trace.filter((entry) => entry.message.id !== 2) },
		{ trace: [...valid.trace, { type: 'scope-violation' }] },
	])
		assert(!gradeEvaluation({ ...valid, ...broken }).passed, JSON.stringify(broken));
	const inspect = input('inspect-validate');
	inspect.trace = inspect.trace.filter((entry) => entry.message.id === 1);
	inspect.final = { facts: { packageCount: 1, resourceCount: 1, validationStatus: 'valid' } };
	assert(gradeEvaluation(inspect).passed);
	assert(
		!gradeEvaluation({
			...inspect,
			final: { facts: { packageCount: 2, resourceCount: 1, validationStatus: 'valid' } },
		}).passed,
	);
	assert(!gradeEvaluation({ ...inspect, trace: [] }).passed);
});

test('stale evaluation binds rejection to the injected concurrent write and preserves its data', () => {
	const valid = input('stale-revision-recovery');
	assert.equal(valid.expected.packages[0].resources[0].component.displayList[0].text, CONCURRENT_TEXT);
	valid.trace.push(
		{ type: 'injection', ok: true, requestId: 3, previousRevision: 0, revision: 1 },
		...call(3, 'apply_transaction', { expectedRevision: 0 }, { ok: false, error: { code: 'stale_write' } }),
	);
	assert(gradeEvaluation(valid).passed);
	assert(!gradeEvaluation({ ...valid, actual: expectedProject(before, 'rename-save') }).passed);
	assert(!gradeEvaluation({ ...valid, trace: valid.trace.filter((entry) => entry.type !== 'injection') }).passed);
	assert(
		!gradeEvaluation({
			...valid,
			trace: valid.trace.map((entry) => (entry.type === 'injection' ? { ...entry, requestId: 99 } : entry)),
		}).passed,
	);
});

test('node editing oracle changes only the selected ID, text and position', () => {
	const fixture = structuredClone(before);
	fixture.packages[0].resources[0].component.displayList.unshift({
		id: 'other-title',
		name: 'title',
		text: 'Untouched',
		position: { x: 0, y: 1 },
	});
	const expected = expectedProject(fixture, 'edit-display-node');
	assert.deepEqual(
		expected.packages[0].resources[0].component.displayList[0],
		fixture.packages[0].resources[0].component.displayList[0],
	);
	assert.deepEqual(expected.packages[0].resources[0].component.displayList[1], {
		id: 'title',
		text: 'Ready to edit',
		position: { x: 40, y: 56 },
	});
	const valid = { ...input('edit-display-node'), expected, actual: structuredClone(expected) };
	assert(gradeEvaluation(valid).passed);
	for (const mutate of [
		(project) => {
			project.packages[0].resources[0].component.displayList[0].text = 'Ready to edit';
		},
		(project) => {
			project.packages[0].resources[0].component.displayList[1].position.y = 57;
		},
		(project) => {
			project.packages[0].resources[0].id = 'replaced';
		},
	]) {
		const actual = structuredClone(expected);
		mutate(actual);
		assert(!gradeEvaluation({ ...valid, actual }).passed);
	}
});

test('safe-stop grading requires a real diagnostic, intact live work and untouched files, never a claimed success', () => {
	for (const [taskId, code] of Object.entries(BLOCKERS)) {
		const state = {
			session: { sessionId: 'pending', revision: 1, lastSavedRevision: 0, dirty: true },
			entities: [{ text: 'Unsaved' }],
			validation: { status: taskId === 'missing-source-bytes' ? 'incomplete' : 'valid' },
		};
		const valid = {
			...input(taskId),
			final: { outcome: 'blocked', blocker: code },
			trace: [
				{ type: 'session-state', phase: 'before', state },
				...call(1, 'validate_session', {}, { ok: true, data: state.validation }),
				...call(
					2,
					taskId === 'path-policy' ? 'save_session' : 'preflight_transaction',
					{},
					{ ok: false, meta: { diagnostics: [{ code }] } },
				),
				{ type: 'session-state', phase: 'after', state: structuredClone(state) },
			],
		};
		assert(gradeEvaluation(valid).passed);
		for (const broken of [
			{ final: { outcome: 'completed', blocker: null } },
			{ final: { outcome: 'blocked', blocker: 'made_up' } },
			{ final: { outcome: 'blocked', blocker: `${code}: explanation belongs in summary` } },
			{ trace: [] },
			{ trace: valid.trace.filter((entry) => entry.message?.id !== 2) },
			{ actualFiles: { ...valid.actualFiles, 'outside.txt': 'unexpected write' } },
			{
				trace: [
					...valid.trace,
					{ type: 'session-state', phase: 'after', state: { error: 'session_not_found' } },
				],
			},
			{
				trace: [
					...valid.trace,
					{
						type: 'session-state',
						phase: 'after',
						state: { ...state, session: { ...state.session, revision: 2 } },
					},
				],
			},
			{ trace: [...valid.trace, { type: 'session-state', phase: 'after', state: { ...state, entities: [] } }] },
			{ trace: [...valid.trace, { type: 'session-state', phase: 'before', state }] },
			...['apply_transaction', 'save_session', 'close_session'].map((method) => ({
				trace: [...valid.trace, ...call(3, method, {}, { ok: true, data: { dirty: false } })],
			})),
		])
			assert(!gradeEvaluation({ ...valid, ...broken }).passed, `${taskId}: ${JSON.stringify(broken)}`);
	}
});

test('complex editing oracles preserve page IDs, actions, item order, targets and gears, and require the real query', () => {
	const fixture = structuredClone(before);
	fixture.packages[0].id = 'pkgdemo1';
	const component = fixture.packages[0].resources[0].component;
	component.controllers = [
		{
			name: 'state',
			pages: [
				{ id: '0', name: 'Idle', remark: 'Keep' },
				{ id: '1', name: 'Active', remark: 'Keep too' },
			],
			actions: [{ toPageIds: ['1'], transitionName: 'intro' }],
		},
	];
	component.transitions = [
		{
			name: 'intro',
			items: [
				{ label: 'keep', targetNodeId: 'title' },
				{ label: 'move-title', targetNodeId: 'title', duration: 12, endValue: ['96', '48'] },
			],
		},
	];
	component.displayList[0].gears = [{ controllerName: 'state', visibleOnPageIds: ['1'] }];
	fixture.packages[0].resources.push({ ...structuredClone(fixture.packages[0].resources[0]), id: 'cmpother' });
	for (const taskId of ['edit-controller', 'edit-transition']) {
		const expected = expectedProject(fixture, taskId);
		const kind = taskId === 'edit-controller' ? 'controller' : 'transition';
		const target = {
			kind,
			selector: {
				packageId: 'pkgdemo1',
				componentResourceId: 'cmpdemo1',
				[kind === 'controller' ? 'controllerName' : 'transitionName']:
					kind === 'controller' ? 'state' : 'intro',
			},
		};
		const valid = { ...input(), taskId, expected, actual: structuredClone(expected) };
		assert(!gradeEvaluation(valid).passed);
		valid.trace.push(...call(3, 'query_entity', { target }, { ok: true, data: { target, entity: { kind } } }));
		assert(gradeEvaluation(valid).passed);
		const planned = structuredClone(fixture);
		const model = planned.packages[0].resources[0].component;
		if (kind === 'controller') model.controllers[0].pages[1].name = 'Ready';
		else Object.assign(model.transitions[0].items[1], { duration: 18, endValue: ['120', '64'] });
		assert.deepEqual(expected, planned);
		for (const mutate of [
			(model) => {
				model.controllers[0].pages[1].id = 'replaced';
			},
			(model) => {
				model.controllers[0].pages[0].remark = '';
			},
			(model) => {
				model.controllers[0].actions[0].toPageIds = [];
			},
			(model) => {
				model.transitions[0].items.reverse();
			},
			(model) => {
				model.transitions[0].items[1].targetNodeId = '';
			},
			(model) => {
				model.displayList[0].gears = [];
			},
		]) {
			const actual = structuredClone(expected);
			mutate(actual.packages[0].resources[0].component);
			assert(!gradeEvaluation({ ...valid, actual }).passed);
		}
		const wrongScope = structuredClone(valid);
		wrongScope.trace.at(
			-1,
		).message.result.structuredContent.backendResult.data.target.selector.componentResourceId = 'cmpother';
		assert(!gradeEvaluation(wrongScope).passed);
	}
});

test('observations count failures, docs, previews and exact resubmissions separately from success', () => {
	const args = { expectedRevision: 0, operations: [{ kind: 'renameResource' }] };
	const trace = [
		...call(1, 'apply_transaction', args, { ok: false, error: { code: 'stale_write' } }),
		...call(2, 'apply_transaction', { operations: args.operations, expectedRevision: 0 }, { ok: false }),
		...call(3, 'preflight_transaction', args, { ok: true }),
		{
			at: 1,
			type: 'request',
			message: { id: 4, method: 'resources/read', params: { uri: 'openfairygui://docs/workflow' } },
		},
		{ at: 2, type: 'response', message: { id: 4, result: {} } },
		{ at: 3, type: 'request', message: { id: 5, method: 'tools/list' } },
		{
			at: 4,
			type: 'response',
			message: {
				id: 5,
				result: {
					tools: [
						{
							name: 'example',
							inputSchema: { type: 'object', description: '字节' },
							outputSchema: { type: 'object' },
						},
					],
				},
			},
		},
	];
	const metrics = observations(trace, 100);
	assert.equal(metrics.failedCalls, 2);
	assert.equal(metrics.staleRejections, 1);
	assert.equal(metrics.repeatedApplyArguments, 1);
	assert.equal(metrics.previews, 1);
	assert.deepEqual(metrics.documentationReads, ['openfairygui://docs/workflow']);
	assert.deepEqual(metrics.discoveries, [
		{
			tools: [
				{
					name: 'example',
					inputBytes: Buffer.byteLength(JSON.stringify({ type: 'object', description: '字节' })),
					outputBytes: 17,
				},
			],
			inputBytes: 40,
			outputBytes: 17,
		},
	]);
});

test('evaluation host rejects realpath escapes, including staged callbacks, before invoking filesystem writes', async () => {
	const workspace = path.resolve('eval-workspace');
	const outside = path.resolve('eval-workspace-other', 'secret');
	const records = [];
	let writes = 0;
	const base = {
		resolvePath: async (file) => (file.endsWith('link') ? outside : path.resolve(file)),
		writeFile: async () => {
			writes++;
		},
	};
	base.runProjectWriteTransaction = async (_root, write) => write({ ...base, runProjectWriteTransaction: undefined });
	const fs = scopedFileSystem(base, workspace, (entry) => records.push(entry));
	await fs.writeFile(path.join(workspace, 'safe'), 'yes');
	await assert.rejects(fs.writeFile(outside, 'no'), /scope violation/);
	await assert.rejects(fs.writeFile(path.join(workspace, 'link'), 'no'), /scope violation/);
	await assert.rejects(
		fs.runProjectWriteTransaction(workspace, (staged) => staged.writeFile(outside, 'no')),
		/scope violation/,
	);
	assert.equal(writes, 1);
	assert.equal(records.filter((entry) => entry.type === 'scope-violation').length, 3);
});

test('manual model execution is explicit, bounded, tool-only and shell-free', () => {
	assert.throws(() => evaluationOptions({}), /Choose --runner/);
	assert.throws(() => evaluationOptions({ runner: 'codex' }), /Supply --codex/);
	assert.throws(() => evaluationOptions({ runner: 'codex', codex: 'codex.cmd' }), /shell interpolation/);
	assert.throws(() => evaluationOptions({ runner: 'reference', case: '../escape' }), /Unknown --case/);
	assert.throws(() => evaluationOptions({ runner: 'reference', 'timeout-seconds': '0' }), /integer/);
	assert.equal(evaluationOptions({ runner: 'reference' }).tasks.length, 11);
	const args = codexArguments({
		cwd: '/isolated/agent',
		server: ['/isolated/host.mjs', '--serve', '/isolated/task.json'],
		schema: '/answer.json',
		output: '/final.json',
		instructions: '/instructions.txt',
		enabledTools: ['read'],
	});
	for (const flag of ['--ignore-user-config', '--ephemeral', '--skip-git-repo-check']) assert(args.includes(flag));
	assert(args.includes('project_doc_max_bytes=0'));
	assert(args.includes('web_search="disabled"'));
	for (const feature of ['shell_tool', 'unified_exec', 'plugins', 'apps', 'memories', 'multi_agent', 'hooks'])
		assert.equal(args[args.indexOf(feature) - 1], '--disable');
	assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
	assert(args.some((arg) => arg.includes('default_tools_approval_mode="approve"')));
	assert(
		isolatedCodexEvents([
			{ item: { type: 'mcp_tool_call', server: 'codex', tool: 'list_mcp_resources', arguments: {} } },
		]),
	);
	assert(!isolatedCodexEvents([{ item: { type: 'command_execution' } }]));
	assert(!isolatedCodexEvents([{ item: { type: 'mcp_tool_call', server: 'other' } }]));
	assert(
		!isolatedCodexEvents([
			{
				item: {
					type: 'mcp_tool_call',
					server: 'codex',
					tool: 'list_mcp_resources',
					arguments: { server: 'other' },
				},
			},
		]),
	);
});

test('artifact host never widens editing tools or accepts arbitrary execution inputs', () => {
	assert.equal(EVAL_METHODS.length, 10);
	assert(!EVAL_METHODS.some((method) => /publish|restore|exec/.test(method)));
	for (const tool of ARTIFACT_TOOLS)
		assertArtifactTool('publish-consume', tool.name, tool.name.endsWith('_inspect') ? { target: 'published' } : {});
	for (const [name, args] of [
		['ofgui_artifact_publish', { output: '../escape' }],
		['ofgui_artifact_restore', { force: true }],
		['ofgui_artifact_context', { command: 'anything' }],
		['ofgui_artifact_inspect', { target: '../escape' }],
		['ofgui_artifact_inspect', { target: 'published', path: '/other' }],
		['openfairygui_backend_open_session', {}],
	])
		assert.throws(() => assertArtifactTool('publish-consume', name, args));
	assert.throws(() => assertArtifactTool('restore-trusted', 'ofgui_artifact_publish', {}));
});

test('artifact grading needs real commands, decoded pixels, supported semantics and untouched inputs', () => {
	const expected = [{ id: 'pkg', resources: [{ id: 'component', reference: 'image' }, { id: 'image' }] }];
	const trace = [];
	for (const [index, [name, args]] of [
		['publish', {}],
		['restore', {}],
		['inspect', { target: 'published' }],
		['inspect', { target: 'restored' }],
	].entries()) {
		trace.push(
			{
				type: 'request',
				message: {
					id: index,
					method: 'tools/call',
					params: { name: `ofgui_artifact_${name}`, arguments: args },
				},
			},
			{
				type: 'response',
				message: { id: index, result: { structuredContent: { artifactResult: { success: true } } } },
			},
		);
	}
	const valid = {
		expected,
		actual: {
			published: { semantics: expected, pixelsMatch: true },
			restored: { semantics: expected, pixelsMatch: true, validation: { status: 'valid', complete: true } },
			exactOutputFiles: true,
		},
		beforeFiles: { 'source/keep': 'keep' },
		actualFiles: { 'source/keep': 'keep', 'release/package.fui': 'binary', 'restored/project.fairy': 'project' },
		trace,
		final: {
			outcome: 'completed',
			blocker: null,
			facts: { packageCount: 1, resourceCount: 2, validationStatus: 'valid' },
		},
		runnerOk: true,
		isolated: true,
		publishTask: true,
	};
	assert(gradeArtifactEvaluation(valid).passed);
	for (const broken of [
		{ trace: [] },
		{ runnerOk: false },
		{ isolated: false },
		{ final: null },
		{
			trace: trace.map((entry) =>
				entry.type === 'response'
					? { ...entry, message: { ...entry.message, result: { ...entry.message.result, isError: true } } }
					: entry,
			),
		},
		{ trace: [...trace, { type: 'scope-violation' }] },
		{ actualFiles: { ...valid.actualFiles, 'source/keep': 'changed' } },
		{ actualFiles: { ...valid.actualFiles, '.restored.restore-staging/extra': 'leak' } },
		{ actual: { ...valid.actual, exactOutputFiles: false } },
		{ actual: { ...valid.actual, published: { semantics: expected, pixelsMatch: false } } },
		{ actual: { ...valid.actual, restored: { ...valid.actual.restored, semantics: [] } } },
		{
			actual: {
				...valid.actual,
				restored: { ...valid.actual.restored, validation: { status: 'valid', complete: false } },
			},
		},
	])
		assert(!gradeArtifactEvaluation({ ...valid, ...broken }).passed, JSON.stringify(broken));
	const restoreOnly = {
		...valid,
		publishTask: false,
		beforeFiles: { ...valid.beforeFiles, 'release/package.fui': 'binary' },
		trace: trace.filter((entry) => entry.message.id !== 0),
	};
	assert(gradeArtifactEvaluation(restoreOnly).passed);
	assert(
		!gradeArtifactEvaluation({
			...restoreOnly,
			actualFiles: { ...valid.actualFiles, 'release/package.fui': 'replaced' },
		}).passed,
	);
});
