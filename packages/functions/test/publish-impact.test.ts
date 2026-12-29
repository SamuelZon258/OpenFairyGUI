import { Document, liftDocumentToUamProject, ProjectType } from '@openfairygui/core';
import test from 'ava';
import { planPublish, type PublishProfile } from '../src/index.js';

function fixture() {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('demo').setVersion('3.0');
	const shared = doc.createPackage('Shared').setId('shared01');
	shared.addResource(
		doc.createImageResource('icon').setFileName('icon.png').setId('icon').setPath('/').setExported(true),
	);
	shared.addResource(doc.createComponent('Item').setPath('/').setId('item').setExported(true));
	const main = doc.createPackage('Main').setId('main0001');
	const button = doc
		.createComponent('Button')
		.setPath('/')
		.setId('button')
		.setExtensionType('Button')
		.setExported(true);
	button.addChild(doc.createGImage('icon').setId('n0').setSrc('icon').setPackageId('shared01'));
	button.addChild(doc.createGTextField('title').setId('n1'));
	main.addResource(button);
	const shop = doc.createPackage('Shop').setId('shop0001');
	const panel = doc.createComponent('Panel').setPath('/').setId('panel').setExported(true);
	panel.addChild(doc.createGComponent('buy').setId('n0').setSrc('button').setPackageId('main0001'));
	shop.addResource(panel);
	const profile: PublishProfile = {
		publisher: 'native',
		target: 'Unity',
		branch: '',
		requiredPlugins: ['Enums'],
		preview: 'none',
		outputs: [
			{ role: 'resource', owner: 'package', template: '{publishName}_fui.bytes', required: true },
			{
				role: 'atlas',
				owner: 'package',
				template: '{publishName}_atlas0.png',
				required: true,
				packages: ['Shared'],
			},
			{ role: 'shared', owner: 'project', template: 'Enums.cs', required: true },
		],
	};
	return { project: liftDocumentToUamProject(doc), profile };
}

test('dependency is not a rebuild', (t) => {
	const { project, profile } = fixture();
	const before = structuredClone({ project, profile });
	const plan = planPublish(project, ['main0001/button'], profile);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(plan.loadPackages, ['Main', 'Shared']);
	t.deepEqual(plan.publishPackages, ['Main']);
	t.deepEqual(plan.sharedOutputs, ['Enums.cs']);
	t.deepEqual(plan.atlasInputs, []);
	t.deepEqual({ project, profile }, before);
	const transitive = planPublish(project, ['shop0001/panel'], profile);
	t.deepEqual(transitive.loadPackages, ['Main', 'Shared', 'Shop']);
	t.deepEqual(transitive.publishPackages, ['Shop']);
});

test('reverse binding closure uses exact resource identities; atlas and shared outputs are package and project scoped', (t) => {
	const { project, profile } = fixture();
	const plan = planPublish(project, ['type:main0001/button', 'main0001/button'], profile);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(plan.publishPackages, ['Main', 'Shop']);
	t.deepEqual(plan.sharedOutputs, ['Enums.cs']);
	t.deepEqual(planPublish(project, ['type:shared01/item'], profile).publishPackages, ['Shared']);
	const image = planPublish(project, ['shared01/icon'], profile);
	t.deepEqual(image.blockers, []);
	t.deepEqual(image.publishPackages, ['Shared']);
	t.deepEqual(image.atlasInputs, ['shared01/icon']);
	t.deepEqual(
		image.outputs.filter((o) => o.role === 'atlas').map((o) => o.path),
		['Shared_atlas0.png'],
	);
	t.deepEqual(planPublish(project, ['Shared'], profile).publishPackages, ['Main', 'Shared', 'Shop']);
	t.true(
		planPublish(project, ['type:main0001/button'], { ...profile, packages: ['Main'] }).blockers.some(
			(b) => b.code === 'package_not_allowed',
		),
	);
});

test('no-op, explicit full request and unknown proposal never share executable scope', (t) => {
	const { project, profile } = fixture();
	t.like(planPublish(project, [], profile), {
		scope: 'none',
		publishPackages: [],
		loadPackages: [],
		sharedOutputs: [],
		outputs: [],
		blockers: [],
	});
	t.like(planPublish(project, ['*'], profile), {
		scope: 'full',
		publishPackages: ['Main', 'Shared', 'Shop'],
		blockers: [],
	});
	for (const changed of [
		['main0001/deleted'],
		['*', 'Main'],
		['*', '*'],
		[''],
		['type:Main'],
		['main0001/button', 'Unknown'],
	]) {
		const plan = planPublish(project, changed, profile);
		t.like(plan, { scope: 'unknown', publishPackages: [], fullProposal: ['Main', 'Shared', 'Shop'] });
		t.true(plan.blockers.some((b) => b.code === 'scope_unknown'));
	}
	project.packages[0].name = 'Main';
	t.is(planPublish(project, ['Main'], profile).scope, 'unknown');
});

test('required roles, exact safe templates, collision and code generation checks fail closed', (t) => {
	const { project, profile } = fixture();
	for (const template of [
		'../outside',
		'C:\\temp',
		'//host/a',
		'{unknown}',
		'dir/**',
		'CON.txt',
		'bad.',
		'dir/{component}',
	]) {
		const invalid = structuredClone(profile);
		invalid.outputs[0].template = template;
		t.true(planPublish(project, ['Main'], invalid).blockers.length > 0, template);
	}
	const conflict = structuredClone(profile);
	conflict.outputs.push({ ...profile.outputs[2], template: 'enums.CS' });
	t.true(planPublish(project, ['Main'], conflict).blockers.some((b) => b.code === 'output_collision'));
	for (const role of ['resource', 'atlas']) {
		const plan = planPublish(project, ['shared01/icon'], {
			...profile,
			outputs: profile.outputs.filter((o) => o.role !== role),
		});
		t.true(plan.blockers.some((b) => b.code === 'output_required'));
	}
	profile.outputs.push({ role: 'code', owner: 'package', template: '{package}/{component}.cs', required: true });
	t.true(planPublish(project, ['main0001/button'], profile).blockers.some((b) => b.code === 'codegen_disabled'));
});

test('native code and binder declarations resolve real generated class names; plugin rules cannot assume that mapping', (t) => {
	const { project, profile } = fixture();
	project.packages[1].publish!.genCode = true;
	project.packages[1].publish!.codePath = 'code';
	profile.requiredPlugins = [];
	profile.outputs = [
		profile.outputs[0],
		{ role: 'code', owner: 'package', template: '{package}/{component}.cs', required: true },
		{ role: 'binder', owner: 'package', template: '{package}/{package}Binder.cs', required: true },
	];
	const plan = planPublish(project, ['main0001/button'], profile);
	t.deepEqual(plan.blockers, []);
	t.deepEqual(plan.outputs.map((o) => o.path).sort(), ['Main/MainBinder.cs', 'Main/UI_Button.cs', 'Main_fui.bytes']);
	profile.requiredPlugins = ['custom'];
	t.true(planPublish(project, ['main0001/button'], profile).blockers.length > 0);
	project.settings.publish = { codeGeneration: { allowGenCode: false } };
	t.true(planPublish(project, ['main0001/button'], profile).blockers.some((b) => b.code === 'codegen_disabled'));
});

test('target and branch must match the project and publisher capabilities', (t) => {
	const { project, profile } = fixture();
	project.branches = ['night'];
	project.settings.publish = { branchProcessing: 1 };
	profile.branch = 'night';
	t.deepEqual(planPublish(project, ['main0001/button'], profile).blockers, []);
	profile.publisher = 'official';
	t.true(planPublish(project, ['Main'], profile).blockers.some((b) => b.code === 'branch_unverified'));
	profile.publisher = 'native';
	project.branches.push('night');
	profile.target = 'LayaBox';
	const codes = planPublish(project, ['Main'], profile).blockers.map((b) => b.code);
	t.true(codes.includes('branch_ambiguous'));
	t.true(codes.includes('target_mismatch'));
});

test('active branch inputs map back to base consumers, including bundled branches', (t) => {
	const { project, profile } = fixture();
	const shared = project.packages[0];
	project.branches = ['night'];
	shared.branchNames = ['night'];
	const icon = shared.resources[0];
	shared.resources.push({ ...structuredClone(icon), id: 'night', branch: 'night' });
	icon.branchItemIds = ['night'];
	const bundled = planPublish(project, ['type:shared01/night'], profile);
	t.deepEqual(bundled.blockers, []);
	t.deepEqual(bundled.atlasInputs, ['shared01/icon', 'shared01/night']);
	t.deepEqual(bundled.publishPackages, ['Main', 'Shared', 'Shop']);
	project.settings.publish = { branchProcessing: 1 };
	t.is(planPublish(project, ['shared01/night'], profile).scope, 'unknown');
	profile.branch = 'night';
	const merged = planPublish(project, ['type:shared01/night'], profile);
	t.deepEqual(merged.blockers, []);
	t.deepEqual(merged.atlasInputs, ['shared01/night']);
	t.deepEqual(merged.publishPackages, ['Main', 'Shared', 'Shop']);
});

test('single-package plan cannot claim a different package binary, even through case aliases', (t) => {
	const { project, profile } = fixture();
	project.packages[0].publish!.name = 'mAIN';
	t.true(planPublish(project, ['main0001/button'], profile).blockers.some((b) => b.code === 'output_collision'));
});

test('dangling named references and inaccessible source identities cannot silently drop a dependency', (t) => {
	const { project, profile } = fixture();
	const item = project.packages[0].resources[1];
	if (item.kind !== 'component') throw new Error('Missing item');
	item.component.properties.showSound = 'ui://Unknown/missing';
	t.is(planPublish(project, ['main0001/button'], profile).scope, 'unknown');
	item.component.properties.showSound = '';
	project.packages[1].resources[0].exported = false;
	t.is(planPublish(project, ['shop0001/panel'], profile).scope, 'unknown');
});

test('inactive branch overrides cannot add consumers to an active-only rebuild', (t) => {
	const { project, profile } = fixture();
	project.settings.publish = { branchProcessing: 1 };
	project.branches = ['night'];
	const shop = project.packages[2];
	shop.branchNames = ['night'];
	const panel = shop.resources[0];
	if (panel.kind !== 'component') throw new Error('Missing panel');
	shop.resources.push({ ...structuredClone(panel), id: 'night', branch: 'night' });
	panel.branchItemIds = ['night'];
	panel.component.displayList = [];
	const base = planPublish(project, ['type:main0001/button'], profile);
	t.deepEqual(base.blockers, []);
	t.deepEqual(base.publishPackages, ['Main']);
	profile.branch = 'night';
	t.deepEqual(planPublish(project, ['type:main0001/button'], profile).publishPackages, ['Main', 'Shop']);
});

function nativeFixture() {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('demo').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const profile: PublishProfile = {
		publisher: 'native',
		target: 'Unity',
		branch: '',
		preview: 'none',
		requiredPlugins: [],
		outputs: [],
	};
	function declare(...paths: string[]) {
		for (const template of paths)
			profile.outputs.push({ role: 'resource', owner: 'package', template, required: true });
	}
	declare('{publishName}_fui.bytes');
	const run = () => planPublish(liftDocumentToUamProject(doc), ['Main'], profile);
	return { doc, pkg, profile, declare, run };
}

test('P1-7: malformed typed publish snapshots fail before switches or generated destinations are used', (t) => {
	const { doc, pkg, profile, run } = nativeFixture();
	pkg.setGenCode(true);
	profile.outputs.push({ role: 'binder', owner: 'package', template: 'Main/MainBinder.cs', required: true });
	t.deepEqual(run().blockers, []);
	for (const publish of [
		{ codeGeneration: { allowGenCode: 'false' } },
		{ codeGeneration: [] },
		{ codeGeneration: null },
		{ atlasSetting: { paging: 1 } },
		'false',
	]) {
		doc.getRoot().setSettings({ publish } as never);
		t.true(run().blockers.some((b) => b.code === 'invalid_project_settings'));
	}
	doc.getRoot().setSettings({});
	const project = liftDocumentToUamProject(doc);
	project.packages[0].publish!.genCode = 'false' as never;
	t.true(planPublish(project, ['Main'], profile).blockers.some((b) => b.code === 'invalid_package_settings'));
});

test('P1-1: foreign targets must be published, with base and active IDs valid after merge', (t) => {
	const { project, profile } = fixture();
	const [shared, main] = project.packages;
	project.branches = ['night'];
	project.settings.publish = { branchProcessing: 1 };
	shared.branchNames = ['night'];
	const icon = shared.resources[0];
	shared.resources.push({ ...structuredClone(icon), id: 'night', branch: 'night' });
	icon.branchItemIds = ['night'];
	const button = main.resources[0];
	if (button.kind !== 'component') throw new Error('Missing button');
	const image = button.component.displayList[0];
	if (image.kind !== 'image') throw new Error('Missing icon');
	const run = () => planPublish(project, ['main0001/button'], profile);
	image.resource.resourceId = 'night';
	t.is(run().scope, 'unknown');
	profile.branch = 'night';
	t.deepEqual(run().blockers, []);
	image.resource.resourceId = 'icon';
	t.deepEqual(run().blockers, []);
	shared.resources[2].exported = false;
	t.is(run().scope, 'unknown');
});

test('P1-2: filtered rules cannot erase unselected native binary or generated destinations', (t) => {
	const { project, profile } = fixture();
	const shared = project.packages[0];
	profile.outputs[0].packages = ['Main'];
	shared.publish!.name = 'mAIN';
	const run = () => planPublish(project, ['main0001/button'], profile);
	t.true(run().blockers.some((b) => b.code === 'output_collision'));
	shared.publish!.name = 'Shared';
	profile.requiredPlugins = [];
	profile.outputs = [profile.outputs[0]];
	shared.publish!.genCode = true;
	const clean = run();
	t.deepEqual(clean.blockers, []);
	t.deepEqual(
		clean.outputs.map((o) => o.path),
		['Main_fui.bytes'],
	);
	project.packages[1].publish!.genCode = true;
	profile.outputs.push(
		{ role: 'code', owner: 'package', packages: ['Main'], template: 'Main/UI_Button.cs', required: true },
		{ role: 'binder', owner: 'package', packages: ['Main'], template: 'Main/MainBinder.cs', required: true },
		{ role: 'code', owner: 'package', packages: ['Main'], template: 'Shared/SharedBinder.cs', required: true },
	);
	t.true(run().blockers.some((b) => b.code === 'output_collision'));
});

const atlasRule = { role: 'atlas', owner: 'package', template: '{publishName}_atlas0.png', required: true } as const;

test('P1-3: bitmap glyph evidence is required before bundled and merged atlas selection', (t) => {
	const { doc, pkg, profile, run } = nativeFixture();
	doc.getRoot().setBranches(['en']);
	pkg.setBranchNames(['en']);
	for (const branch of ['', 'en']) {
		const glyph = branch ? 'glyphen1' : 'glyph001';
		const font = doc
			.createFontResource('Digits')
			.setId(branch ? 'fonten01' : 'font0001')
			.setFileName('Digits.fnt')
			.setPath('/')
			.setBranch(branch)
			.setExported(true);
		pkg.addResource(font);
		pkg.addResource(
			doc.createImageResource('glyph').setId(glyph).setFileName('glyph.png').setPath('/').setBranch(branch),
		);
		const bytes = new TextEncoder().encode(
			`info creator=UIBuilder\ncommon lineHeight=2\nchar id=65 img=${glyph} xadvance=11\n`,
		);
		font.setSourceData(doc.createBuffer().setURI('/Digits.fnt').setData(bytes));
	}
	t.deepEqual(run().atlasInputs, ['main0001/glyph001', 'main0001/glyphen1']);
	t.true(run().blockers.some((b) => b.code === 'output_required'));
	profile.outputs.push(atlasRule);
	t.deepEqual(run().blockers, []);
	doc.getRoot().setSettings({ publish: { branchProcessing: 1 } });
	profile.branch = 'en';
	t.deepEqual(run().blockers, []);
	t.deepEqual(run().atlasInputs, ['main0001/glyphen1']);
});

test('P1-3: inactive exported font retains its main glyph before branch filtering', (t) => {
	const { doc, pkg, profile, run } = nativeFixture();
	doc.getRoot()
		.setBranches(['en'])
		.setSettings({ publish: { branchProcessing: 1 } });
	pkg.setBranchNames(['en']);
	const font = doc
		.createFontResource('Digits')
		.setId('fonten01')
		.setFileName('Digits.fnt')
		.setPath('/')
		.setBranch('en')
		.setExported(true);
	pkg.addResource(font);
	pkg.addResource(doc.createImageResource('glyph').setId('glyph001').setFileName('glyph.png').setPath('/'));
	const bytes = new TextEncoder().encode('char id=65 img=glyph001');
	font.setSourceData(doc.createBuffer().setURI('/Digits.fnt').setData(bytes));
	const binaryOnly = run();
	t.deepEqual(binaryOnly.atlasInputs, ['main0001/glyph001']);
	t.true(binaryOnly.blockers.some((b) => b.code === 'output_required' && b.target === 'Main/atlas'));
	profile.outputs.push(atlasRule);
	t.deepEqual(run().blockers, []);
	font.setExported(false);
	t.deepEqual(run().atlasInputs, []);
});

test('P1-3: absent, corrupt or dangling bitmap font evidence blocks; unused and engine fonts do not', (t) => {
	const { doc, pkg, run } = nativeFixture();
	const font = doc.createFontResource('Digits').setId('digits').setPath('/').setFileName('Digits.fnt');
	pkg.addResource(font);
	t.deepEqual(run().blockers, []);
	font.setExported(true);
	t.true(run().blockers.some((b) => b.code === 'font_source_required'));
	for (const text of ['garbage', 'char id=65 img=unknown']) {
		font.setSourceData(doc.createBuffer().setURI('/Digits.fnt').setData(new TextEncoder().encode(text)));
		t.true(run().blockers.length > 0);
	}
	font.setFileName('Digits.ttf');
	t.deepEqual(run().blockers, []);
});

for (const kind of ['spine', 'dragonBones'])
	test(`P1-4: ${kind} textures are loose resources, not atlas inputs`, (t) => {
		const { doc, pkg, profile, declare, run } = nativeFixture();
		const skeleton = kind === 'spine' ? doc.createSpineResource('Hero') : doc.createDragonBonesResource('Hero');
		pkg.addResource(
			skeleton.setId('hero').setPath('/').setFile('Hero.skel').setExported(true).setRequireIds(['skin']),
		);
		pkg.addResource(doc.createImageResource('Skin').setId('skin').setFileName('Skin.png').setPath('/'));
		declare(kind === 'spine' ? 'Hero.skel.bytes' : 'Hero.skel', 'Skin.png');
		t.deepEqual(run().atlasInputs, []);
		t.deepEqual(run().blockers, []);
		pkg.addResource(
			doc.createImageResource('Icon').setId('icon').setFileName('Icon.png').setPath('/').setExported(true),
		);
		t.deepEqual(run().atlasInputs, ['main0001/icon']);
		t.true(run().blockers.some((b) => b.code === 'output_required'));
		profile.outputs.push(atlasRule);
		t.deepEqual(run().blockers, []);
	});

test('P1-5: native loose resources require exact declarations and distinct producer destinations', (t) => {
	const { doc, pkg, declare, run } = nativeFixture();
	const misc = doc.createMiscResource('data').setPath('/').setId('fui').setFile('data.bytes').setExported(true);
	pkg.addResource(misc);
	t.true(run().blockers.some((b) => b.code === 'output_collision'));
	misc.setId('data').setFile('Hero.atlas');
	pkg.addResource(doc.createSoundResource('tap').setId('tap').setPath('/').setFile('clip.mp3').setExported(true));
	pkg.addResource(doc.createSwfResource('intro').setId('anim').setPath('/').setFile('intro.swf').setExported(true));
	t.true(run().blockers.some((b) => b.code === 'output_unverified'));
	declare('Main_data.atlas.txt', 'Main_anim.swf', 'Main_tap.mp3');
	t.deepEqual(run().blockers, []);
	t.is(run().outputs.length, 4);
});

test('P1-5: unselected loose outputs are reserved even without applicable rules', (t) => {
	const { doc, pkg, profile, declare, run } = nativeFixture();
	pkg.addResource(doc.createComponent('Panel').setPath('/').setId('panel').setExported(true));
	doc.createPackage('Other')
		.setId('other001')
		.addResource(doc.createSoundResource('tap').setId('tap').setPath('/').setFile('clip.mp3').setExported(true));
	declare('Other_tap.mp3');
	for (const rule of profile.outputs) rule.packages = ['Main'];
	t.true(run().blockers.some((b) => b.code === 'output_collision'));
});

test('final merged foreign component: variant source is not an emitted destination', (t) => {
	const { project, profile } = fixture();
	const [, main, shop] = project.packages;
	project.branches = ['en'];
	project.settings.publish = { branchProcessing: 1 };
	profile.branch = 'en';
	main.branchNames = ['en'];
	const base = main.resources[0];
	base.branchItemIds = ['variant'];
	main.resources.push({ ...structuredClone(base), branch: 'en', branchItemIds: [], id: 'variant' });
	const panel = shop.resources[0];
	if (panel.kind !== 'component') throw new Error('panel');
	const child = panel.component.displayList[0];
	if (child.kind !== 'component') throw new Error('instance');
	for (const changed of [['shop0001/panel'], ['*']]) {
		child.resource.resourceId = 'button';
		t.deepEqual(planPublish(project, changed, profile).blockers, []);
		child.resource.resourceId = 'variant';
		t.is(planPublish(project, changed, profile).scope, 'unknown');
	}
});

for (const excluded of [false, true])
	test(`final bundled branch slot must be emitted / excluded=${excluded}`, (t) => {
		const { project, profile } = fixture();
		const [shared] = project.packages;
		project.branches = ['en'];
		shared.branchNames = ['en'];
		const base = shared.resources[1];
		shared.resources.push({ ...structuredClone(base), branch: 'en', id: 'variant', exported: excluded });
		base.branchItemIds = ['variant'];
		if (excluded) shared.publish!.excludedResourceIds = ['variant'];
		t.is(planPublish(project, ['Shared'], profile).scope, 'unknown');
	});

test('final effective IDs: deterministic, no shadowed source, no unhydrated private glyph in load-only package', (t) => {
	const { project, profile } = fixture();
	const [shared] = project.packages;
	project.branches = ['en'];
	project.settings.publish = { branchProcessing: 1 };
	profile.branch = 'en';
	shared.branchNames = ['en'];
	shared.resources.push({ ...structuredClone(shared.resources[0]), id: 'variant', branch: 'en' });
	const doc = new Document();
	const fonts = doc.createPackage('Fonts').setId('fonts001');
	fonts.addResource(
		doc.createFontResource('Digits').setId('digits').setExported(true).setPath('/').setFileName('Digits.fnt'),
	);
	fonts.addResource(doc.createImageResource('Glyph').setId('glyph').setPath('/').setFileName('Glyph.png'));
	const [font, glyph] = liftDocumentToUamProject(doc).packages[0].resources;
	shared.resources.push(font, glyph);
	const plan = () => planPublish(project, ['main0001/button'], profile);
	t.deepEqual(plan().blockers, []);
	const expected = [
		{ packageId: 'main0001', sourceId: 'button', id: 'button' },
		{ packageId: 'shared01', sourceId: 'digits', id: 'digits' },
		{ packageId: 'shared01', sourceId: 'item', id: 'item' },
		{ packageId: 'shared01', sourceId: 'variant', id: 'icon' },
	];
	t.deepEqual(plan().resources, expected);
	if (font.kind !== 'font') throw new Error('font');
	font.sourceBytes = new TextEncoder().encode('char id=65 img=glyph');
	shared.resources.reverse();
	project.packages.reverse();
	t.deepEqual(plan().resources, expected);
});

for (const target of [ProjectType.Unity, ProjectType.CocosCreator, ProjectType.LayaBox])
	test(`final generated identifiers: ${ProjectType[target]}`, (t) => {
		const { project, profile } = fixture();
		const unity = target === ProjectType.Unity;
		project.projectType = target;
		profile.target = ProjectType[target];
		const pkg = project.packages[1];
		pkg.publish!.genCode = true;
		pkg.publish!.codePath = 'code';
		profile.requiredPlugins = [];
		const ext = unity ? 'cs' : 'ts';
		profile.outputs = [
			profile.outputs[0],
			{ role: 'code', owner: 'package', template: `Main/{component}.${ext}`, required: true },
			{ role: 'binder', owner: 'package', template: `Main/MainBinder.${ext}`, required: true },
		];
		const button = pkg.resources[0];
		if (button.kind !== 'component') throw new Error('button');
		const member = button.component.displayList[1];
		const invalid = () =>
			planPublish(project, ['Main'], profile).blockers.some((b) => b.code === 'codegen_identifier');
		project.settings.publish = {
			codeGeneration: { packageName: unity ? 'Demo.UI' : 'not-used!', memberNamePrefix: '' },
		};
		t.false(invalid());
		for (const field of unity
			? ['URL', 'CreateInstance', 'ConstructFromXML', 'class', 'UI_Button', 'UIPackage']
			: ['constructor', 'onConstruct', 'createInstance']) {
			member.name = field;
			t.true(invalid(), field);
		}
		if (unity) {
			project.settings.publish.codeGeneration = { memberNamePrefix: '__' };
			for (const name of ['arglist', 'makeref', 'reftype', 'refvalue']) {
				member.name = name;
				t.true(invalid(), name);
			}
			member.name = 'ordinary';
			t.false(invalid());
		}
		member.name = 'title';
		project.settings.publish.codeGeneration = { memberNamePrefix: 'bad-' };
		t.true(invalid());
		profile.requiredPlugins = ['custom'];
		profile.outputs[1].template = `Main/Custom.${ext}`;
		t.false(invalid());
	});
