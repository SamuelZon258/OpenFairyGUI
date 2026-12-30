import assert from 'node:assert/strict';
import { ButtonMode, Document, TransitionActionType, liftDocumentToUamProject } from '@openfairygui/core';
import test from 'ava';
import * as authoring from '../src/index.js';

const key = { projectId: 'demo', branch: '', digest: 'first' };
const query = { targetPackageId: 'main0001', purpose: 'component', name: 'Action' } as const;
function fixture() {
	const doc = new Document();
	doc.getRoot()
		.setProjectId(key.projectId)
		.setBranches(['night'])
		.setSettings({ common: { fontSize: 24 } });
	const main = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('root').setPath('/').setSize(300, 200);
	main.addResource(panel);
	for (const id of ['shared02', 'shared01']) {
		const shared = doc.createPackage(id).setId(id).setBranchNames(['night']);
		const action = doc
			.createComponent('Action')
			.setId('act')
			.setPath('/')
			.setSize(64, 32)
			.setExported(true)
			.setExtensionType('Button');
		action.addChild(doc.createGTextField('title').setId('n1').setFontSize(20).setFont('Sans').setColor('#336699'));
		action.addChild(doc.createGImage('icon').setId('n2').setSrc('pic'));
		shared.addResource(action);
		shared.addResource(doc.createImageResource('Icon').setId('pic').setPath('/').setWidth(8).setHeight(8));
	}
	return liftDocumentToUamProject(doc);
}

test('branch and content invalidate: same path, distinct exact sources, references and capabilities', (t) => {
	const project = fixture();
	const [main, shared] = project.packages;
	const base = shared.resources[0];
	const panel = main.resources[0];
	assert(base.kind === 'component' && panel.kind === 'component');
	const variant = structuredClone(base);
	variant.id = 'other';
	variant.branch = 'night';
	variant.component.properties.extensionType = 'Label';
	base.branchItemIds = ['other'];
	shared.resources.push(variant);
	const doc = new Document();
	const wrapper = doc.createComponent();
	doc.createPackage().addResource(wrapper);
	wrapper.addChild(doc.createGComponent('instance').setId('i').setPackageId(shared.id).setSrc(base.id));
	const lifted = liftDocumentToUamProject(doc).packages[0].resources[0];
	assert(lifted.kind === 'component');
	panel.component.displayList = lifted.component.displayList;
	const before = authoring.indexProject(project, key);
	const night = authoring.indexProject(project, { ...key, branch: 'night' });
	t.notDeepEqual(before.key, night.key);
	const find = (index: authoring.ProjectIndex) =>
		authoring.findReuse(index, { ...query, required: ['button'] }).find((c) => c.identity.packageId === shared.id)!;
	t.like(find(before), { identity: { resourceId: 'act', branch: '' }, usable: true, referenceCount: 1 });
	t.like(find(night), {
		identity: { resourceId: 'other', branch: 'night' },
		referenceId: 'act',
		usable: false,
		referenceCount: 1,
	});
	t.deepEqual(night.resources.find((r) => r.name === 'Panel')?.dependencies, [find(night).identity]);
	base.path = variant.path = '/new/';
	const moved = authoring.indexProject(project, { ...key, digest: 'changed' });
	t.notDeepEqual(before.key, moved.key);
	t.is(find(before).path, '/');
	t.is(find(moved).path, '/new/');
	base.branchItemIds = ['pic'];
	t.true(find(authoring.indexProject(project, { ...key, branch: 'night' })).restrictions.includes('branch_mapping'));
	t.throws(() => authoring.indexProject(project, { ...key, branch: 'unknown' }));
	t.throws(() => authoring.indexProject(project, { ...key, projectId: 'wrong' }));
});

test('similar but private: preserve ties and flag ambiguity even across page boundaries', (t) => {
	const project = fixture();
	const search = () => authoring.findReuse(authoring.indexProject(project, key), query);
	const ties = search();
	t.deepEqual(
		ties.map((c) => c.identity.packageId),
		['shared01', 'shared02'],
	);
	t.true(ties.every((c) => c.ambiguous && c.usable));
	t.true(authoring.findReuse(authoring.indexProject(project, key), { ...query, limit: 1 })[0].ambiguous);
	project.packages[2].resources[0].exported = false;
	const [allowed, privateItem] = search();
	t.true(allowed.usable);
	t.false(privateItem.usable);
	t.true(privateItem.restrictions.includes('not_exported'));
	t.true(
		authoring.findReuse(authoring.indexProject(project, key), { ...query, targetPackageId: 'shared01' })[0].usable,
	);
	t.deepEqual(authoring.findReuse(authoring.indexProject(project, key), { ...query, targetPackageId: 'Main' }), []);
});

test('explicit style wins and only selected metadata survives the rebuild', (t) => {
	const project = fixture();
	project.settings.customProperties = { password: 'secret' };
	const [button, pic] = project.packages[1].resources;
	assert(button.kind === 'component' && pic.kind === 'image');
	button.component.customData = 'secret';
	pic.sourcePath = 'secret';
	Object.defineProperty(pic, 'sourceBytes', {
		get() {
			throw new Error('must not inspect primary bytes');
		},
	});
	const index = authoring.indexProject(project, { ...key, token: 'secret' } as authoring.IndexKey);
	t.is(index.patterns.fontSizes[0].value, 20);
	t.is(index.style.fontSize, 24);
	t.is(index.style.font, 'Sans');
	t.is(index.style.color, '#336699');
	t.false(JSON.stringify(index).includes('secret'));
	t.deepEqual(JSON.parse(JSON.stringify(index)), index);
	const icons = authoring.findReuse(index, { targetPackageId: 'shared02', purpose: 'image' });
	t.like(icons[0], { referenceCount: 1, thumbnail: { key, identity: icons[0].identity } });
	t.deepEqual(index.resources.find((r) => r.identity.packageId === 'shared02' && r.kind === 'image')?.consumers, [
		{ packageId: 'shared02', resourceId: 'act', branch: '' },
	]);
});

test('patterns and native behavior require actual fields, not a suggestive name or image child', (t) => {
	const project = fixture();
	const button = project.packages[1].resources[0];
	assert(button.kind === 'component');
	button.component.properties.buttonMode = ButtonMode.Check;
	const doc = new Document();
	const sample = doc.createComponent('Sample').setId('s');
	doc.createPackage().addResource(sample);
	sample.addChild(doc.createGGroup('items').setId('group').setLayout(1));
	sample.addController(doc.createController('state'));
	sample.addTransition(doc.createTransition('fade'));
	project.packages[0].resources.push(liftDocumentToUamProject(doc).packages[0].resources[0]);
	const index = authoring.indexProject(project, key);
	t.is(index.patterns.layouts[0].value, 'group:1');
	t.is(index.patterns.controllers.length, 1);
	t.is(index.patterns.transitions.length, 1);
	const both = authoring.findReuse(index, {
		...query,
		required: ['title', 'button'],
		size: [64, 32],
		buttonMode: ButtonMode.Common,
	});
	t.true(both[0].usable);
	t.false(both[1].usable);
	for (const extra of [{ required: ['icon'] as const }, { size: [32, 64] as const }])
		t.true(authoring.findReuse(index, { ...query, ...extra }).every((c) => !c.usable));
});

test('missing, ambiguous, cyclic and private indirect dependencies block only consumers', (t) => {
	for (const ref of ['ui://shared02/nope', 'ui://shared02/Icon', 'ui://main0001root', 'ui://shared01/Action']) {
		const project = fixture();
		const [main, other, shared] = project.packages;
		const panel = main.resources[0],
			action = shared.resources[0];
		assert(panel.kind === 'component' && action.kind === 'component');
		panel.exported = true;
		const doc = new Document();
		const container = doc.createComponent();
		doc.createPackage().addResource(container);
		container.addChild(doc.createGLoader().setId('i').setUrl(ref));
		const lifted = liftDocumentToUamProject(doc).packages[0].resources[0];
		assert(lifted.kind === 'component');
		action.component.displayList.push(...lifted.component.displayList);
		panel.component.properties.headerRes = 'ui://shared01act';
		if (ref === 'ui://shared01/Action')
			shared.resources.push({ ...structuredClone(action), id: 'duplicate', path: '/sub/' });
		const index = authoring.indexProject(project, key);
		t.false(authoring.findReuse(index, { ...query, name: 'Panel' })[0].usable, ref);
		t.true(authoring.findReuse(index, query).find((c) => c.identity.packageId === other.id)!.usable, ref);
	}
});

test('stable bounded pagination survives rebuilding in a different source order', (t) => {
	const project = fixture();
	const pkg = project.packages[1];
	for (let i = 0; i < 12; i++)
		pkg.resources.push({ ...structuredClone(pkg.resources[0]), id: `act${i}`, path: `/${i}/` });
	const index = authoring.indexProject(project, key);
	const pages = (source: authoring.ProjectIndex) =>
		[0, 5, 10].map((offset) => authoring.findReuse(source, { ...query, limit: 99, offset }));
	const first = pages(index);
	t.deepEqual(
		first.map((page) => page.length),
		[5, 5, 4],
	);
	t.is(new Set(first.flat().map((c) => JSON.stringify(c.identity))).size, 14);
	pkg.resources.reverse();
	project.packages.reverse();
	t.deepEqual(pages(authoring.indexProject(project, key)), first);
	for (const limit of [0, NaN, -1, 1.5]) t.deepEqual(authoring.findReuse(index, { ...query, limit }), []);
});

test('local list src, wrong native extension and returning package dependencies cannot be guessed', (t) => {
	const project = fixture();
	const [main, shared] = project.packages;
	const panel = main.resources[0],
		action = shared.resources[0];
	assert(panel.kind === 'component' && action.kind === 'component');
	const doc = new Document();
	const component = doc.createComponent();
	doc.createPackage().addResource(component);
	component.addChild(doc.createGList().setId('l').setSrc('absent'));
	component.addChild(
		doc.createGComponent().setId('b').setPackageId(shared.id).setSrc('act').setInstanceExtType('Label'),
	);
	const sample = liftDocumentToUamProject(doc).packages[0].resources[0];
	assert(sample.kind === 'component');
	const saved = sample.component.displayList;
	for (const child of saved) {
		panel.component.displayList = [child];
		const [blocked] = authoring.findReuse(authoring.indexProject(project, key), { ...query, name: 'Panel' });
		t.false(blocked.usable, child.kind);
	}
	panel.component.displayList = [];
	panel.exported = true;
	action.component.properties.headerRes = 'ui://main0001root';
	const [compatible, cycle] = authoring.findReuse(authoring.indexProject(project, key), query);
	t.true(compatible.usable);
	t.false(cycle.usable);
	t.true(cycle.restrictions.includes('package_cycle'));
});

test('ambiguous identities, excluded resources and unknown bitmap glyphs never advertise direct reuse', (t) => {
	const project = fixture();
	const shared = project.packages[1];
	const [action, icon] = shared.resources;
	assert(action.kind === 'component' && icon.kind === 'image' && shared.publish);
	const inspect = () =>
		authoring
			.findReuse(authoring.indexProject(project, key), query)
			.find((c) => c.identity.packageId === shared.id)!;
	shared.publish.excludedResourceIds = ['pic'];
	t.false(inspect().usable);
	shared.publish.excludedResourceIds = [];
	shared.resources.push({ ...icon, name: 'Alias' });
	t.false(inspect().usable);
	shared.resources.pop();
	const doc = new Document();
	doc.createPackage().addResource(doc.createFontResource('Custom').setId('font'));
	shared.resources.push(liftDocumentToUamProject(doc).packages[0].resources[0]);
	const title = action.component.displayList[0];
	assert(title.kind === 'text');
	title.font = 'ui://shared02font';
	t.false(inspect().usable);
});

test('out-of-bounds scale9, duplicate branch slots and private overrides cannot stand in for a public image', (t) => {
	const project = fixture();
	const pkg = project.packages[1];
	const base = pkg.resources[1];
	assert(base.kind === 'image');
	const search = (branch: string) =>
		authoring
			.findReuse(authoring.indexProject(project, { ...key, branch }), {
				...query,
				purpose: 'image',
				name: 'Icon',
				required: ['scale9'],
			})
			.find((c) => c.identity.packageId === pkg.id)!;
	base.exported = true;
	base.image.scaleOption = 1;
	base.image.scale9Grid = [1, 1, 9, 9];
	t.false(search('').usable);
	base.image.scale9Grid = [1, 1, 6, 6];
	t.true(search('').usable);
	const override = { ...structuredClone(base), id: 'v', branch: 'night', exported: false };
	pkg.resources.push(override);
	base.branchItemIds = ['v'];
	t.false(search('night').usable);
	// Core's cross-package image check also verifies inactive slots of the referenced package.
	t.false(search('').usable);
	t.true(
		authoring.findReuse(authoring.indexProject(project, key), { purpose: 'image', targetPackageId: pkg.id })[0]
			.usable,
	);
	override.exported = true;
	t.true(search('night').usable);
	pkg.branchNames.push('night');
	t.false(search('night').usable);
});

test('transition URL endpoints keep their full identity; embedded text and dependency kinds stay distinct', (t) => {
	const doc = new Document();
	doc.getRoot().setProjectId('demo');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel');
	pkg.addResource(panel);
	pkg.addResource(doc.createSoundResource('tap').setId('wrong'));
	pkg.addResource(doc.createSoundResource('tap[1]').setId('audio'));
	pkg.addResource(doc.createImageResource('photo').setId('picture'));
	const timeline = doc.createTransition('show');
	panel.addTransition(timeline);
	const sound = doc
		.createTransitionItem()
		.setActionType(TransitionActionType.Sound)
		.setStartValue(['ui://Main/tap[1]', '80']);
	timeline.addItem(sound);
	timeline.addItem(
		doc
			.createTransitionItem()
			.setActionType(TransitionActionType.Text)
			.setStartValue(['[img]ui://Main/photo[/img]']),
	);
	const inspect = () =>
		authoring.indexProject(liftDocumentToUamProject(doc), key).resources.find((r) => r.name === 'Panel')!;
	t.deepEqual(
		inspect().dependencies.map((d) => d.resourceId),
		['audio', 'picture'],
	);
	t.deepEqual(inspect().restrictions, []);
	sound.setStartValue(['ui://Main/photo']);
	t.true(inspect().restrictions.includes('invalid_reference'));
});

test('branch-only images cannot be recommended across packages for a new base owner', (t) => {
	const project = fixture();
	const [main, shared] = project.packages;
	const image = shared.resources[1];
	assert(image.kind === 'image');
	image.branch = 'night';
	image.exported = true;
	const index = authoring.indexProject(project, { ...key, branch: 'night' });
	const search = (targetPackageId: string) =>
		authoring
			.findReuse(index, { targetPackageId, purpose: 'image' })
			.find((c) => c.identity.packageId === shared.id)!;
	const candidate = search(main.id);
	t.like(candidate, { identity: { branch: 'night' }, referenceId: 'pic', exported: true });
	const plan = authoring.compileIntent(project, {
		component: 'Main/New',
		create: { size: [100, 100] },
		children: [{ name: 'icon', kind: 'image', resource: `ui://${shared.id}${candidate.referenceId}` }],
	});
	t.deepEqual(plan.operations, []);
	t.is(plan.blockers[0]?.code, 'invalid_resource_reference');
	t.regex(plan.blockers[0].next, /incompatible branch/);
	t.true(search(shared.id).usable);
	t.false(candidate.usable);
	t.true(candidate.restrictions.includes('owner_branch_unverified'));
});

function buttonVariant() {
	const project = fixture();
	const shared = project.packages[1];
	const base = shared.resources[0];
	assert(base.kind === 'component');
	const variant = structuredClone(base);
	variant.id = 'v';
	variant.branch = 'night';
	base.branchItemIds = ['v'];
	shared.resources.push(variant);
	return { project, shared, base };
}

test('a Label base cannot instantiate the Button advertised by its selected variant', (t) => {
	const { project, shared, base } = buttonVariant();
	const find = () =>
		authoring
			.findReuse(authoring.indexProject(project, { ...key, branch: 'night' }), {
				...query,
				required: ['button', 'title'],
				size: [64, 32],
			})
			.find((c) => c.identity.packageId === shared.id)!;
	const compile = (candidate: authoring.Candidate) => {
		const plan = authoring.compileIntent(project, {
			component: 'Main/Panel',
			children: [
				{
					name: 'child',
					kind: 'component',
					resource: `ui://${candidate.identity.packageId}${candidate.referenceId}`,
				},
			],
		});
		t.deepEqual(plan.blockers, []);
		const [attach] = plan.operations;
		assert(attach.kind === 'attachDisplayNode' && attach.node.kind === 'component');
		return attach.node;
	};
	const aligned = find();
	t.true(aligned.usable);
	t.like(compile(aligned), { instanceProperties: { extensionType: 'Button' }, size: { width: 64, height: 32 } });
	base.component.properties.extensionType = 'Label';
	const mismatch = find();
	t.like(mismatch, { referenceId: 'act', identity: { resourceId: 'v' } });
	t.is(compile(mismatch).instanceProperties?.extensionType, 'Label');
	t.false(mismatch.usable);
	t.true(mismatch.restrictions.includes('reference_behavior_mismatch'));
});

test('base reference must also preserve native member, button mode and instance dimensions', (t) => {
	const { project, shared, base } = buttonVariant();
	const find = () =>
		authoring
			.findReuse(authoring.indexProject(project, { ...key, branch: 'night' }), {
				...query,
				required: ['title'],
				buttonMode: ButtonMode.Common,
				size: [64, 32],
			})
			.find((c) => c.identity.packageId === shared.id)!;
	base.component.size.width = 32;
	t.false(find().usable);
	t.true(find().restrictions.includes('reference_size_mismatch'));
	base.component.size.width = 64;
	base.component.properties.buttonMode = ButtonMode.Check;
	t.false(find().usable);
	base.component.properties.buttonMode = ButtonMode.Common;
	base.component.displayList[0].name = 'notTitle';
	t.false(find().usable);
});

function fontProject() {
	const doc = new Document();
	doc.getRoot().setProjectId('demo');
	const action = doc.createComponent('Action').setId('act').setPath('/').setSize(64, 32).setExported(true);
	action.addChild(doc.createGTextField('title').setId('title'));
	doc.createPackage('Shared').setId('shared01').addResource(action);
	doc.createPackage('Main')
		.setId('main0001')
		.addResource(doc.createFontResource('Custom').setId('font').setFileName('Custom.ttf'));
	return liftDocumentToUamProject(doc);
}

test('settings-only references count as shared impact without a fabricated owner or retained settings', (t) => {
	const project = fontProject();
	project.settings.common = { font: 'ui://main0001font' };
	project.settings.customProperties = { token: 'secret' };
	const index = authoring.indexProject(project, key);
	const fonts = { targetPackageId: 'main0001', purpose: 'font' as const };
	const [font] = authoring.findReuse(index, fonts);
	t.like(font, { referenceCount: 1, shared: true, settingsReferenceCount: 1 });
	t.deepEqual(index.resources.find((r) => r.kind === 'font')?.consumers, []);
	t.false(JSON.stringify(index).includes('secret'));
	project.settings.common.font = 'Sans';
	t.like(authoring.findReuse(authoring.indexProject(project, key), fonts)[0], {
		referenceCount: 0,
		shared: false,
		settingsReferenceCount: 0,
	});
});

test('external font links keep saved consumers but cannot alone create a published package cycle', (t) => {
	const project = fontProject();
	const action = project.packages[0].resources[0];
	const font = project.packages[1].resources[0];
	assert(action.kind === 'component' && font.kind === 'font');
	const title = action.component.displayList[0];
	assert(title.kind === 'text');
	font.exported = true;
	title.font = 'ui://main0001font';
	for (const extension of ['ttf', 'TTC', 'otf']) {
		font.fileName = `Custom.${extension}`;
		const index = authoring.indexProject(project, key);
		const [candidate] = authoring.findReuse(index, query);
		t.deepEqual(index.resources.find((r) => r.kind === 'font')?.consumers, [candidate.identity]);
		t.is(candidate.dependencyCount, 1);
		t.true(candidate.usable, JSON.stringify(candidate.restrictions));
	}
	// A second, ordinary URL into the same package still contributes an edge.
	title.text = title.font;
	t.true(authoring.findReuse(authoring.indexProject(project, key), query)[0].restrictions.includes('package_cycle'));
	title.text = '';
	font.fileName = 'Custom.fnt';
	t.true(authoring.findReuse(authoring.indexProject(project, key), query)[0].restrictions.includes('package_cycle'));
});

test('punctuation in explicit font families survives instead of yielding to observed text', (t) => {
	const project = fixture();
	for (const font of ['M+ 1p', 'Noto Sans (CJK)', "O'Brien & Co."]) {
		project.settings.common = { font, textColor: '#123ABC' };
		const index = authoring.indexProject(project, key);
		t.is(index.patterns.fonts[0].value, 'Sans');
		t.is(index.style.font, font);
		t.is(index.style.color, '#123abc');
	}
});

test('unsafe explicit style fields are reported without leaking values or substituting inferred styles', (t) => {
	const project = fixture();
	for (const font of [
		'https://user:secret@example.invalid/font',
		'ui://Main/font?token=secret',
		'Bearer secret',
		'line\nsecret',
	]) {
		project.settings.common = { font, fontSize: -1, textColor: 'secret' };
		const index = authoring.indexProject(project, key);
		t.false(JSON.stringify(index).includes('secret'));
		t.deepEqual(index.style, {});
		t.deepEqual(index.styleRestrictions, ['font', 'fontSize', 'textColor']);
	}
});
