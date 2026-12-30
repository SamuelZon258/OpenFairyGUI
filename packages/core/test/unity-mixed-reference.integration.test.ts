import test from 'ava';
import {
	Document,
	ProjectType,
	UamTransactionError,
	applyUamTransaction,
	liftDocumentToUamProject,
	validateTransactionSupport,
	validateUamProject,
	validateUamReferences,
	type UamTransactionOperation,
} from '../src/index.js';
import { canApplyOperationsInUam } from '../src/uam/transaction-uam-apply.js';

function mixedProject() {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('mixedTest').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(100, 50);
	panel.addChild(doc.createGTextField('label').setId('label').setText('Hello'));
	panel.addChild(doc.createGLoader('old').setId('old').setUrl('ui://main0001legacy'));
	pkg.addResource(panel);
	pkg.addResource(doc.createComponent('Row').setId('row').setPath('/').setSize(100, 20));
	return liftDocumentToUamProject(doc);
}

function labelText(url: string): UamTransactionOperation {
	return {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'label' },
		props: { text: `see ${url} here` },
	};
}

const rename: UamTransactionOperation = {
	kind: 'renameResource',
	selector: { packageId: 'main0001', resourceId: 'row' },
	newName: 'Final',
};
const missing = labelText('ui://gone0001row');
const valid = labelText('ui://Main/Final');

test('Unity mixed Document batch rejects a final missing text reference without changing the input', (t) => {
	const project = mixedProject();
	t.deepEqual(validateUamProject(project), []);
	t.deepEqual(
		validateUamReferences(project).map((issue) => issue.nodeId),
		['old'],
	);
	const before = structuredClone(project);
	const operations = [valid, rename, missing];
	t.false(canApplyOperationsInUam(operations));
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
				path: 'packages.main0001.resources.panel.component.displayList.label.text.0',
			},
		],
	);
});

test('Unity mixed Document batch resolves the final text reference and preserves a legacy defect', (t) => {
	const project = mixedProject();
	const before = structuredClone(project);
	const legacy = validateUamReferences(project);
	t.deepEqual(
		legacy.map((issue) => issue.nodeId),
		['old'],
	);
	const operations = [missing, rename, valid];
	t.false(canApplyOperationsInUam(operations));
	t.deepEqual(validateTransactionSupport(project, operations), []);
	const result = applyUamTransaction(project, operations);
	t.deepEqual(project, before);
	t.deepEqual(validateUamReferences(result), legacy);
	const [panel, row] = result.packages[0]!.resources;
	if (panel?.kind !== 'component') return t.fail('Expected Panel');
	t.like(panel.component.displayList[0]!, { id: 'label', text: 'see ui://Main/Final here' });
	t.like(row!, { id: 'row', name: 'Final' });
});
