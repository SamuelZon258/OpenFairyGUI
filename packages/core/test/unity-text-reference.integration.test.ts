import test, { type ExecutionContext } from 'ava';
import {
	Document,
	ProjectType,
	UamTransactionError,
	applyUamTransaction,
	liftDocumentToUamProject,
	validateTransactionSupport,
	validateUamProject,
	validateUamReferences,
	type UamProject,
	type UamTransactionOperation,
} from '../src/index.js';
import { textPropertiesFromNode } from '../src/uam/property-rules/text.js';
import { canApplyOperationsInUam } from '../src/uam/transaction-uam-apply.js';

type TextKind = 'text' | 'richText' | 'textInput';
type TextEdit = { font: string } | { text: string };

function textProject(kind: TextKind, initial?: TextEdit, brokenSibling = false) {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('textTest').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(100, 50);
	const label =
		kind === 'richText'
			? doc.createGRichTextField('label')
			: kind === 'textInput'
				? doc.createGTextInput('label')
				: doc.createGTextField('label');
	label.setId('label').setSize(100, 20);
	label.setFont(initial && 'font' in initial ? initial.font : 'Arial');
	label.setText(initial && 'text' in initial ? initial.text : 'Hello');
	panel.addChild(label);
	if (brokenSibling) panel.addChild(doc.createGTextField('old').setId('old').setFont('ui://main0001legacy'));
	pkg.addResource(panel);
	pkg.addResource(doc.createFontResource('Body').setId('body').setFileName('Body.fnt').setPath('/'));
	pkg.addResource(doc.createImageResource('red').setId('red').setFileName('red.png').setPath('/'));
	return liftDocumentToUamProject(doc);
}

function labelNode(project: UamProject) {
	const panel = project.packages[0]!.resources.find((resource) => resource.id === 'panel');
	if (panel?.kind !== 'component') throw new Error('Expected Panel');
	const node = panel.component.displayList[0];
	if (node?.kind !== 'text' && node?.kind !== 'richText' && node?.kind !== 'textInput') {
		throw new Error('Expected a text node');
	}
	return node;
}

function editLabel(project: UamProject, form: 'scalar' | 'snapshot', edit: TextEdit): UamTransactionOperation {
	return {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'label' },
		props:
			form === 'scalar' ? edit : { textProperties: { ...textPropertiesFromNode(labelNode(project)), ...edit } },
	};
}

function assertRejected(
	t: ExecutionContext,
	project: UamProject,
	operations: UamTransactionOperation[],
	suffix: 'font' | `text.${number}`,
) {
	const before = structuredClone(project);
	const issues = validateTransactionSupport(project, operations);
	try {
		const error = t.throws(
			() => {
				const accepted = applyUamTransaction(project, operations);
				return { support: issues, references: validateUamReferences(accepted) };
			},
			{ instanceOf: UamTransactionError },
		);
		t.is(error.code, 'transaction_unsupported');
		t.deepEqual(error.issues, issues);
	} finally {
		t.deepEqual(project, before);
	}
	t.deepEqual(
		issues.map(({ code, path }) => ({ code, path })),
		[
			{
				code: 'invalid_resource_reference',
				path: `packages.main0001.resources.panel.component.displayList.label.${suffix}`,
			},
		],
	);
}

for (const kind of ['text', 'richText', 'textInput'] as const) {
	for (const form of ['scalar', 'snapshot'] as const) {
		for (const field of ['font', 'text'] as const) {
			const title = `Unity ${kind} ${form} ${field}`;
			const reference = (url: string): TextEdit =>
				field === 'font' ? { font: url } : { text: `see ${url} here` };
			const cases = [
				{ reason: 'a missing package', url: 'ui://gone0001red', broken: false },
				{ reason: 'a different dangling target', url: 'ui://main0001missing', broken: true },
			];
			if (field === 'font') cases.push({ reason: 'an image as a font', url: 'ui://main0001red', broken: false });

			for (const { reason, url, broken } of cases) {
				test(`${title} rejects ${reason} without changing the input`, (t) => {
					const project = textProject(kind, broken ? reference('ui://main0001old') : undefined);
					t.is(project.projectType, ProjectType.Unity);
					t.is(labelNode(project).kind, kind);
					t.deepEqual(validateUamProject(project), []);
					const baseline = validateUamReferences(project);
					if (broken) {
						t.is(baseline.length, 1);
						t.like(baseline[0]!, { code: 'dangling_resource_reference', nodeId: 'label' });
						t.true(baseline[0]!.message.includes('ui://main0001old'));
					} else {
						t.deepEqual(baseline, []);
					}
					assertRejected(
						t,
						project,
						[editLabel(project, form, reference(url))],
						field === 'font' ? 'font' : 'text.0',
					);
				});
			}

			const valid = reference(field === 'font' ? 'ui://main0001body' : 'ui://main0001red');
			const ordinary = field === 'font' ? { font: 'Verdana' } : { text: 'ordinary prose' };
			for (const [description, edit] of [
				['a valid UI URL', valid],
				['an ordinary string', ordinary],
			] as const) {
				test(`${title} accepts ${description} despite an unrelated broken sibling`, (t) => {
					const project = textProject(kind, undefined, true);
					const before = structuredClone(project);
					const legacy = validateUamReferences(project);
					t.deepEqual(
						legacy.map((issue) => issue.nodeId),
						['old'],
					);
					const operations = [editLabel(project, form, edit)];
					t.deepEqual(validateTransactionSupport(project, operations), []);
					const result = applyUamTransaction(project, operations);
					t.deepEqual(project, before);
					t.deepEqual(labelNode(result), { ...labelNode(before), ...edit });
					t.deepEqual(validateUamReferences(result), legacy);
				});
			}
		}
	}
}

const docs = 'openfairygui://docs/diagnostics/dangling_resource_reference';
const old = 'ui://main0001old';
const other = 'ui://Main/Other';
const valid = 'ui://main0001red';

for (const [description, initial, text, dangling, rejectAt] of [
	['ignores non-UI schemes', '', `See ${docs} app+ui://Main/Row app-ui://Main/Row app.ui://Main/Row`, []],
	['recognizes a UI token after Chinese text', '', `请看${old}`, [[0, old]], 0],
	['counts only UI tokens inside markup', '', `${docs} [img]${valid}[/img] <img src="${other}">`, [[1, other]], 1],
	[
		'reorders legacy tokens',
		`${old} ${other}`,
		`${other} ${valid} ${old}`,
		[
			[0, other],
			[2, old],
		],
	],
	[
		'preserves duplicate occurrences',
		`${old} ${old}`,
		`see ${old} and ${old}`,
		[
			[0, old],
			[1, old],
		],
	],
	['removes a duplicate occurrence', `${old} ${old}`, old, [[0, old]]],
	[
		'adds a duplicate dangling token',
		old,
		`${old} ${old}`,
		[
			[0, old],
			[1, old],
		],
		1,
	],
	[
		'replaces another token with a duplicate',
		`${other} ${old}`,
		`${old} ${valid} ${old}`,
		[
			[0, old],
			[2, old],
		],
		2,
	],
] as const) {
	test(`Unity public reference validation: text that ${description}`, (t) => {
		const references = validateUamReferences(textProject('richText', { text }));
		t.is(references.length, dangling.length);
		for (const [index, [tokenIndex, url]] of dangling.entries()) {
			t.like(references[index]!, {
				code: 'dangling_resource_reference',
				nodeId: 'label',
				path: `packages[0].resources[0].component.displayList[0].text[${tokenIndex}]`,
			});
			t.true(references[index]!.message.includes(`"${url}"`));
		}
	});

	for (const route of ['native', 'mixed'] as const) {
		const verdict = rejectAt === undefined ? 'accepts' : 'rejects';
		test(`Unity ${route} preflight ${verdict} text that ${description}`, (t) => {
			const project = textProject('richText', { text: initial });
			const operations = [editLabel(project, route === 'native' ? 'scalar' : 'snapshot', { text })];
			if (route === 'mixed') {
				operations.push({
					kind: 'renameResource',
					selector: { packageId: 'main0001', resourceId: 'panel' },
					newName: 'Renamed',
				});
			}
			t.is(canApplyOperationsInUam(operations), route === 'native');
			if (rejectAt !== undefined) return assertRejected(t, project, operations, `text.${rejectAt}`);
			const before = structuredClone(project);
			t.deepEqual(validateTransactionSupport(project, operations), []);
			const result = applyUamTransaction(project, operations);
			t.deepEqual(project, before);
			t.is(labelNode(result).text, text);
			t.deepEqual(validateUamReferences(result), validateUamReferences(textProject('richText', { text })));
		});
	}
}
