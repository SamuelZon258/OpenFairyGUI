import test from 'ava';
import {
	Document,
	ProjectType,
	UamTransactionError,
	applyUamTransaction,
	liftDocumentToUamProject,
	validateTransactionSupport,
	validateUamReferences,
	type UamTransactionOperation,
} from '../src/index.js';

function loaderProject(url = 'ui://main0001red', withBrokenSibling = false) {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('loaderTest').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(100, 50);
	panel.addChild(doc.createGLoader('icon').setId('icon').setSize(24, 24).setUrl(url));
	if (withBrokenSibling) panel.addChild(doc.createGLoader('old').setId('old').setUrl('ui://gone0001red'));
	pkg.addResource(panel);
	for (const id of ['red', 'blue']) {
		pkg.addResource(doc.createImageResource(id).setId(id).setFileName(`${id}.png`).setPath('/'));
	}
	pkg.addResource(doc.createSoundResource('click.wav').setId('click').setPath('/'));
	return liftDocumentToUamProject(doc);
}

function setLoaderUrl(url: string): UamTransactionOperation {
	return {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'icon' },
		props: {
			loaderProperties: {
				url,
				fill: 0,
				shrinkOnly: false,
				autoSize: false,
				useResize: false,
				showErrorSign: false,
				align: 0,
				vAlign: 0,
				frame: 0,
				playing: true,
				color: '#FFFFFF',
				fillMethod: 0,
				fillOrigin: 0,
				fillClockwise: true,
				fillAmount: 100,
				clearOnPublish: false,
			},
		},
	};
}

for (const [reason, url] of [
	['missing package', 'ui://gone0001red'],
	['missing resource', 'ui://main0001missing'],
	['non-visual resource', 'ui://main0001click'],
] as const) {
	test(`Unity standalone Loader URL patch rejects a ${reason} without changing the input`, (t) => {
		const project = loaderProject();
		t.deepEqual(validateUamReferences(project), []);
		const before = structuredClone(project);
		const operations = [setLoaderUrl(url)];
		const error = t.throws(() => applyUamTransaction(project, operations), { instanceOf: UamTransactionError });
		t.deepEqual(project, before);
		t.is(error?.code, 'transaction_unsupported');
		const issues = validateTransactionSupport(project, operations);
		t.deepEqual(
			issues.map(({ code, path }) => ({ code, path })),
			[
				{
					code: 'invalid_resource_reference',
					path: 'packages.main0001.resources.panel.component.displayList.icon.url',
				},
			],
		);
		t.deepEqual(error?.issues, issues);
	});
}

test('Unity Loader URL patch cannot replace a dangling target with a different dangling target', (t) => {
	const project = loaderProject('ui://main0001missing');
	const issues = validateTransactionSupport(project, [setLoaderUrl('ui://gone0001red')]);
	t.deepEqual(
		issues.map((issue) => issue.code),
		['invalid_resource_reference'],
	);
});

for (const url of ['ui://main0001blue', 'ui://Main/blue', 'https://example.invalid/blue.png', '']) {
	test(`Unity Loader accepts ${url || 'an empty URL'} despite an unrelated broken Loader`, (t) => {
		const project = loaderProject('ui://main0001red', true);
		const before = structuredClone(project);
		const result = applyUamTransaction(project, [setLoaderUrl(url)]);
		t.deepEqual(project, before);
		t.deepEqual(
			validateUamReferences(result).map((issue) => issue.nodeId),
			['old'],
		);
		const panel = result.packages[0]!.resources.find((resource) => resource.id === 'panel');
		if (panel?.kind !== 'component') return t.fail('Expected Panel');
		t.like(panel.component.displayList[0]!, { kind: 'loader', id: 'icon', url });
	});
}

test('Unity Loader URL patches validate only the final projected target', (t) => {
	const project = loaderProject();
	const valid = setLoaderUrl('ui://main0001blue');
	const missing = setLoaderUrl('ui://gone0001red');
	t.deepEqual(validateUamReferences(applyUamTransaction(project, [missing, valid])), []);
	t.deepEqual(
		validateTransactionSupport(project, [valid, missing]).map((issue) => issue.code),
		['invalid_resource_reference'],
	);
});
