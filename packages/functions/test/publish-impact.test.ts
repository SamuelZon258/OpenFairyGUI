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
