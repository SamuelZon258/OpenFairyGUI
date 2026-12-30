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
	type UamProject,
	type UamTransactionOperation,
} from '../src/index.js';

const red = 'ui://main0001red';

function loader3DProject(url = red, withBrokenSibling = false) {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('loader3DTest').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(100, 50);
	panel.addChild(doc.createGLoader3D('hero').setId('hero').setSize(24, 24).setUrl(url).setAnimationName('idle'));
	if (withBrokenSibling) panel.addChild(doc.createGLoader3D('old').setId('old').setUrl('ui://gone0001old'));
	pkg.addResource(panel);
	for (const id of ['red', 'blue']) {
		pkg.addResource(doc.createSpineResource(id).setId(id).setFile(`${id}.skel`).setPath('/'));
	}
	pkg.addResource(doc.createSoundResource('click.wav').setId('click').setPath('/'));
	return liftDocumentToUamProject(doc);
}

function hero(project: UamProject) {
	const panel = project.packages[0]!.resources.find((resource) => resource.id === 'panel');
	const node = panel?.kind === 'component' && panel.component.displayList.find((child) => child.id === 'hero');
	if (!node || node.kind !== 'loader3D') throw new Error('Expected a Loader3D hero');
	return node;
}

function setLoader3DUrl(project: UamProject, url: string): UamTransactionOperation {
	const node = hero(project);
	return {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'hero' },
		props: {
			loader3DProperties: {
				url,
				fill: node.fill,
				shrinkOnly: node.shrinkOnly,
				autoSize: node.autoSize,
				align: node.align,
				vAlign: node.vAlign,
				animationName: node.animationName,
				skinName: node.skinName,
				playing: node.playing,
				frame: node.frame,
				loop: node.loop,
				color: node.color,
				clearOnPublish: node.clearOnPublish,
			},
		},
	};
}

for (const [reason, from, url] of [
	['a missing package', red, 'ui://gone0001red'],
	['a missing resource', red, 'ui://main0001missing'],
	['a non-visual resource', red, 'ui://main0001click'],
	['a different dangling target', 'ui://main0001missing', 'ui://main0001other'],
] as const) {
	test(`Unity standalone Loader3D URL patch rejects ${reason} without changing the input`, (t) => {
		const project = loader3DProject(from);
		t.is(project.projectType, ProjectType.Unity);
		t.deepEqual(validateUamProject(project), []);
		t.deepEqual(
			validateUamReferences(project).map(({ code, nodeId }) => ({ code, nodeId })),
			from === red ? [] : [{ code: 'dangling_resource_reference', nodeId: 'hero' }],
		);
		const before = structuredClone(project);
		const operations = [setLoader3DUrl(project, url)];
		const issues = validateTransactionSupport(project, operations);
		const error = t.throws(
			() => {
				applyUamTransaction(project, operations);
			},
			{ instanceOf: UamTransactionError },
		);
		t.deepEqual(project, before);
		t.is(error?.code, 'transaction_unsupported');
		t.deepEqual(
			issues.map(({ code, path }) => ({ code, path })),
			[
				{
					code: 'invalid_resource_reference',
					path: 'packages.main0001.resources.panel.component.displayList.hero.url',
				},
			],
		);
		t.deepEqual(error?.issues, issues);
	});
}

for (const url of [
	'ui://main0001blue',
	'ui://Main/blue',
	'avatars/blue.skel',
	'https://example.invalid/blue.skel',
	'',
]) {
	test(`Unity Loader3D accepts ${url || 'an empty URL'} despite an unrelated dangling sibling`, (t) => {
		const project = loader3DProject(red, true);
		const before = structuredClone(project);
		const legacy = validateUamReferences(project);
		t.deepEqual(
			legacy.map(({ code, nodeId }) => ({ code, nodeId })),
			[{ code: 'dangling_resource_reference', nodeId: 'old' }],
		);
		const operations = [setLoader3DUrl(project, url)];
		t.deepEqual(validateTransactionSupport(project, operations), []);
		const result = applyUamTransaction(project, operations);
		t.deepEqual(project, before);
		t.deepEqual(hero(result), { ...hero(before), url });
		t.deepEqual(validateUamReferences(result), legacy);
	});
}
