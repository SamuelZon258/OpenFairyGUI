import { mock } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import type { PublishProfile } from '@openfairygui/functions';
import { inspectOutput, verifyOutput, runPublisher, type PublisherLease } from '@openfairygui/functions/node';
import test, { type ExecutionContext } from 'ava';
import { preflightPublish, type PublishPreflightHost } from '../src/node.js';
import { hash, inventory } from '../src/services/authoring-storage.js';

async function fixture(t: ExecutionContext) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-preflight-'));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const doc = new Document();
	doc.getRoot()
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setProjectId('demo')
		.setSettings({ publish: { path: 'out' } });
	const pkg = doc.createPackage('Main').setId('main0001');
	pkg.addResource(doc.createComponent('Panel').setId('panel').setPath('/').setSize(32, 32).setExported(true));
	const projectPath = path.join(root, 'Game.fairy');
	const profilePath = path.join(root, 'openfairygui.json');
	const io = new NodeIO();
	const profile: PublishProfile = {
		publisher: 'native',
		target: 'Unity',
		branch: '',
		requiredPlugins: [],
		preview: 'none',
		outputs: [{ role: 'resource', owner: 'package', template: '{package}_fui.bytes', required: true }],
	};
	let launches = 0;
	const host: PublishPreflightHost & { launch(): void } = {
		projectRoot: root,
		projectPath,
		profilePath,
		permissionId: 'test',
		publisher: 'native',
		target: 'Unity',
		branch: '',
		packages: ['Main'],
		allowFull: false,
		outputRoots: { resource: path.join(root, 'out') },
		plugins: [],
		isolation: { project: true, outputs: true, globalPlugins: true, delayedWrites: true },
		launch() {
			launches++;
		},
	};
	async function save() {
		await io.writeProject(doc, projectPath);
		await fs.writeFile(profilePath, JSON.stringify(profile));
	}
	await save();
	const run = async (changed = ['main0001/panel']) => {
		const result = await preflightPublish(projectPath, changed, host);
		t.is(launches, 0);
		return result;
	};
	return { root, doc, pkg, host, profile, profilePath, save, run };
}

test('selected policy and source are read only; no implicit expansion or authority from project', async (t) => {
	const { root, host, run } = await fixture(t);
	const before = await fs.readdir(root, { recursive: true });
	const result = await run();
	t.deepEqual(result.blockers, []);
	t.deepEqual(result.plan?.publishPackages, ['Main']);
	t.is((await run([])).plan?.scope, 'none');
	t.true((await run(['*'])).blockers.some((b) => b.code === 'full_not_allowed'));
	host.allowFull = true;
	t.is((await run(['*'])).plan?.scope, 'full');
	const unknown = await run(['main0001/deleted']);
	t.deepEqual(unknown.fullProposal, ['Main']);
	t.is(unknown.plan, undefined);
	host.packages = [];
	t.is((await run()).plan, undefined);
	host.packages = ['Main'];
	host.projectPath = path.join(root, 'Other.fairy');
	t.is((await run()).plan, undefined);
	t.deepEqual(await fs.readdir(root, { recursive: true }), before);
});

test('one pass reports missing policy, external paths, ambiguous branch and unapproved plugins without launching', async (t) => {
	const { root, doc, pkg, host, profilePath, save, run } = await fixture(t);
	doc.getRoot().setSettings({ publish: { path: '../outside', codeGeneration: { codePath: 'C:/elsewhere' } } });
	pkg.setPublishBranchPath('../pkg');
	await save();
	await fs.unlink(profilePath);
	host.plugins = [{ name: 'Foreign', publisher: 'official', allowed: false, dependencies: ['Missing'] }];
	host.branch = 'ghost';
	const result = await run();
	t.is(result.plan, undefined);
	for (const code of [
		'profile_missing',
		'path_not_allowed',
		'branch_ambiguous',
		'plugin_not_allowed',
		'plugin_missing',
	])
		t.true(
			result.blockers.some((b) => b.code === code),
			code,
		);
	t.true(result.blockers.filter((b) => b.code === 'path_not_allowed').length >= 3);
	t.false((await fs.readdir(root)).includes('openfairygui.json'));
});

test('policy cannot redirect host paths or select an ungranted publisher; official has no fallback', async (t) => {
	const { profile, host, profilePath, save, run } = await fixture(t);
	profile.publisher = 'official';
	profile.requiredPlugins = ['Bridge'];
	await save();
	const result = await run();
	t.is(result.plan, undefined);
	for (const code of ['publisher_not_allowed', 'plugin_missing', 'editor_unavailable', 'license_required'])
		t.true(
			result.blockers.some((b) => b.code === code),
			code,
		);
	host.publisher = 'official';
	host.official = { version: '6.1.4', executable: path.join(host.projectRoot, 'absent.exe'), licensed: true };
	t.true((await run()).blockers.some((b) => b.code === 'editor_unavailable'));
	await fs.writeFile(profilePath, JSON.stringify({ ...profile, executable: 'bad' }));
	t.true((await run()).blockers.some((b) => b.code === 'profile_invalid'));
});

test('explicit matching plugin dependency closure, package grants and isolation are required', async (t) => {
	const { profile, host, save, run } = await fixture(t);
	profile.requiredPlugins = ['Code'];
	host.plugins = [{ name: 'Code', publisher: 'native', allowed: true, dependencies: ['Types'] }];
	await save();
	t.is((await run()).plan, undefined);
	host.plugins.push({ name: 'Types', publisher: 'native', allowed: true, dependencies: [] });
	t.deepEqual((await run()).blockers, []);
	host.plugins[1].publisher = 'official';
	t.is((await run()).plan, undefined);
	host.plugins[1].publisher = 'native';
	host.isolation.delayedWrites = false;
	t.true((await run()).blockers.some((b) => b.code === 'isolation_required'));
});

test('link traversal (even inside the grant), stale paths, conflicting roots and occupied directories block', async (t) => {
	const { host, root, pkg, profile, save, run } = await fixture(t);
	const real = path.join(root, 'real');
	await fs.mkdir(real);
	const out = host.outputRoots.resource;
	await fs.symlink(real, out, 'junction');
	t.is((await run()).plan, undefined);
	await fs.unlink(out);
	await fs.writeFile(out, 'file');
	t.is((await run()).plan, undefined);
	await fs.unlink(out);
	await fs.mkdir(out);
	await fs.symlink(real, path.join(out, 'linked'), 'junction');
	profile.outputs[0].template = 'linked/{package}_fui.bytes';
	await save();
	t.true((await run()).blockers.some((b) => b.code === 'path_not_allowed'));
	profile.outputs[0].template = '{package}_fui.bytes';
	pkg.setPublishPath('elsewhere');
	await save();
	t.is((await run()).plan, undefined);
	pkg.setPublishPath('out');
	await save();
	host.outputRoots.code = out;
	t.is((await run()).plan, undefined);
	t.deepEqual(await fs.readdir(real), []);
});

test('profile must be selected explicitly; linked files, output overlap with sources and missing authority block', async (t) => {
	const { host, root, profilePath, run } = await fixture(t);
	host.profilePath = '';
	t.is((await run()).plan, undefined);
	host.profilePath = profilePath;
	const resource = host.outputRoots.resource;
	host.outputRoots.resource = path.join(root, 'assets', 'Main');
	t.is((await run()).plan, undefined);
	host.outputRoots.resource = resource;
	host.permissionId = '';
	t.is((await run()).plan, undefined);
	host.permissionId = 'test';
	await fs.link(profilePath, path.join(root, 'profile-link'));
	t.is((await run()).plan, undefined);
});

test('host checks required code outputs and rejects undeclared or mismatched code paths', async (t) => {
	const { host, doc, pkg, root, profile, save, run } = await fixture(t);
	pkg.setGenCode(true);
	profile.outputs.push({ role: 'binder', owner: 'package', template: 'Main/MainBinder.cs', required: true });
	await save();
	t.is((await run()).plan, undefined);
	host.outputRoots.code = path.join(root, 'generated');
	doc.getRoot().setSettings({ publish: { path: 'out', codeGeneration: { codePath: 'generated' } } });
	await save();
	t.deepEqual((await run()).blockers, []);
	pkg.setCodePath('other');
	await save();
	t.is((await run()).plan, undefined);
	t.false((await fs.readdir(root)).includes('generated'));
});

test('missing publisher does not hide independent branch, plugin or output failures', async (t) => {
	const { profile, profilePath, run } = await fixture(t);
	await fs.writeFile(
		profilePath,
		JSON.stringify({
			...profile,
			publisher: undefined,
			branch: 'ghost',
			requiredPlugins: ['Absent'],
			outputs: [{ ...profile.outputs[0], template: '../escape' }],
		}),
	);
	const result = await run();
	t.is(result.plan, undefined);
	for (const target of ['publisher', 'outputs[0]', 'branch', 'Absent'])
		t.true(
			result.blockers.some((b) => b.target === target),
			target,
		);
});

test('ambiguous JSON cannot overwrite the official choice or a required output through duplicate keys', async (t) => {
	const { profile, profilePath, run } = await fixture(t);
	const text = JSON.stringify(profile);
	for (const raw of [
		text.replace('{', '{"publisher":"official",'),
		text.replace('"required":true', '"requ\\u0069red":false,"required":true'),
	]) {
		await fs.writeFile(profilePath, raw);
		t.true((await run()).blockers.some((b) => b.code === 'profile_invalid'));
	}
});

test('official evidence is host-only and no editor is probed or launched', async (t) => {
	const { root, profile, host, save, run } = await fixture(t);
	profile.publisher = host.publisher = 'official';
	await save();
	const executable = path.join(root, 'synthetic.exe');
	await fs.writeFile(executable, 'not a program');
	host.official = { executable, version: '6.1.4', licensed: true };
	const result = await run();
	if (process.platform === 'win32') {
		t.deepEqual(result.blockers, []);
		t.is(result.plan?.profile.publisher, 'official');
	} else t.true(result.blockers.some((b) => b.code === 'editor_unavailable'));
	host.official.version = 'unverified';
	t.is((await run()).plan, undefined);
});

test('P1-6: exact saved target evidence is required before accepting Unity; both Laya spellings work', async (t) => {
	const { host, profile, profilePath, run } = await fixture(t);
	const xml = await fs.readFile(host.projectPath, 'utf8');
	t.true(xml.includes('type="Unity"'));
	for (const attr of ['type="UnknownTarget"', '', 'type=" Unity "', 'type="0"']) {
		await fs.writeFile(host.projectPath, xml.replace('type="Unity"', attr));
		const result = await run();
		t.true(
			result.blockers.some((b) => b.code === 'target_mismatch'),
			attr,
		);
		t.is(result.plan, undefined);
	}
	profile.target = host.target = 'LayaBox';
	profile.outputs[0].template = '{package}.fui';
	await fs.writeFile(profilePath, JSON.stringify(profile));
	for (const spelling of ['Layabox', 'LayaBox']) {
		await fs.writeFile(host.projectPath, xml.replace('type="Unity"', `type="${spelling}"`));
		t.deepEqual((await run()).blockers, []);
	}
});

test('P1-7: saved codeGeneration must be a typed object even with matching outputs and roots', async (t) => {
	const { root, pkg, profile, host, save, run } = await fixture(t);
	pkg.setGenCode(true).setCodePath('code');
	host.outputRoots.code = path.join(root, 'code');
	profile.outputs.push({ role: 'binder', owner: 'package', template: 'Main/MainBinder.cs', required: true });
	await save();
	t.deepEqual((await run()).blockers, []);
	const file = path.join(root, 'settings', 'Publish.json');
	for (const codeGeneration of [{ allowGenCode: 'false' }, null, [], true, { ignoreNoname: 1 }]) {
		await fs.writeFile(file, JSON.stringify({ path: 'out', codeGeneration }));
		const result = await run();
		t.true(result.blockers.some((b) => b.code === 'invalid_project_settings'));
		t.is(result.plan, undefined);
	}
	await fs.writeFile(file, JSON.stringify({ path: 'out', codeGeneration: { allowGenCode: false } }));
	t.true((await run()).blockers.some((b) => b.code === 'codegen_disabled'));
});

test('P1-3: preflight reads only required contained bitmap font files and honors branch-specific glyphs', async (t) => {
	const { root, pkg, doc, profile, save, run, host } = await fixture(t);
	doc.getRoot().setBranches(['en']);
	pkg.setBranchNames(['en']);
	for (const branch of ['', 'en']) {
		pkg.addResource(
			doc
				.createFontResource('Digits')
				.setId(branch ? 'fonten01' : 'font0001')
				.setFileName('Digits.fnt')
				.setPath('/')
				.setBranch(branch)
				.setExported(true),
		);
		pkg.addResource(
			doc
				.createImageResource('glyph')
				.setId(branch ? 'glyphen1' : 'glyph001')
				.setFileName('glyph.png')
				.setPath('/')
				.setBranch(branch)
				.setWidth(2)
				.setHeight(2),
		);
	}
	pkg.addResource(doc.createFontResource('Unused').setId('unused').setPath('/').setFileName('Unused.fnt'));
	await save();
	const base = path.join(root, 'assets/Main/Digits.fnt');
	const en = path.join(root, 'assets_en/Main/Digits.fnt');
	await fs.writeFile(base, 'char id=65 img=glyph001');
	await fs.writeFile(en, 'char id=66 img=glyphen1');
	t.true((await run()).blockers.some((b) => b.code === 'output_required'));
	profile.outputs.push({ role: 'atlas', owner: 'package', template: 'Main_atlas0.png', required: true });
	await save();
	const bundled = await run();
	t.deepEqual(bundled.blockers, []);
	t.deepEqual(bundled.plan?.atlasInputs, ['main0001/glyph001', 'main0001/glyphen1']);
	doc.getRoot().setSettings({ publish: { path: 'out', branchProcessing: 1 } });
	profile.branch = host.branch = 'en';
	await save();
	const merged = await run();
	t.deepEqual(merged.blockers, []);
	t.deepEqual(merged.plan?.atlasInputs, ['main0001/glyphen1']);
	await fs.unlink(en);
	t.is((await run()).plan, undefined);
	await fs.link(base, en);
	t.is((await run()).plan, undefined);
});

test('P1-3: inactive exported font needs contained branch evidence even for the default branch', async (t) => {
	const { root, doc, pkg, profile, save, run } = await fixture(t);
	doc.getRoot()
		.setBranches(['en'])
		.setSettings({ publish: { path: 'out', branchProcessing: 1 } });
	pkg.setBranchNames(['en']);
	pkg.addResource(
		doc
			.createFontResource('Digits')
			.setId('fonten01')
			.setFileName('Digits.fnt')
			.setPath('/')
			.setBranch('en')
			.setExported(true),
	);
	pkg.addResource(doc.createImageResource('glyph').setId('glyph001').setFileName('glyph.png').setPath('/'));
	await save();
	const missing = await run();
	t.true(missing.blockers.some((b) => b.code === 'font_source_required' && b.target === 'main0001/fonten01'));
	t.is(missing.plan, undefined);
	const source = path.join(root, 'assets_en/Main/Digits.fnt');
	await fs.writeFile(source, 'char id=65 img=glyph001');
	const binaryOnly = await run();
	t.true(binaryOnly.blockers.some((b) => b.code === 'output_required' && b.target === 'Main/atlas'));
	t.is(binaryOnly.plan, undefined);
	profile.outputs.push({ role: 'atlas', owner: 'package', template: 'Main_atlas0.png', required: true });
	await save();
	const complete = await run();
	t.deepEqual(complete.blockers, []);
	t.deepEqual(complete.plan?.atlasInputs, ['main0001/glyph001']);
	await fs.link(source, path.join(root, 'Alias.fnt'));
	t.is((await run()).plan, undefined);
});

test('P1-5: exact native loose files participate in host path checks', async (t) => {
	const { doc, pkg, profile, host, run, save } = await fixture(t);
	pkg.addResource(doc.createSoundResource('tap').setId('tap').setPath('/').setFile('sound.mp3').setExported(true));
	await save();
	t.true((await run()).blockers.some((b) => b.code === 'output_unverified'));
	profile.outputs.push({ role: 'resource', owner: 'package', template: 'Main_tap.mp3', required: true });
	await save();
	t.deepEqual((await run()).blockers, []);
	await fs.mkdir(path.join(host.outputRoots.resource, 'Main_tap.mp3'), { recursive: true });
	t.true((await run()).blockers.some((b) => b.code === 'path_not_allowed'));
});

test.serial('P1-3: font evidence never opens unauthorized packages, hardlinks or traversal paths', async (t) => {
	const { root, doc, pkg, profile, host, save, run } = await fixture(t);
	pkg.addResource(
		doc.createFontResource('Digits').setId('font').setPath('/').setFileName('Digits.fnt').setExported(true),
	);
	pkg.addResource(doc.createImageResource('glyph').setId('glyph').setPath('/').setFileName('glyph.png'));
	profile.outputs.push({ role: 'atlas', owner: 'package', template: 'Main_atlas0.png', required: true });
	await save();
	const descriptor = path.join(root, 'assets/Main/package.xml');
	const xml = await fs.readFile(descriptor, 'utf8');
	const file = path.join(root, 'assets/Main/Digits.fnt');
	await fs.writeFile(file, 'char id=65 img=glyph');
	const probe = mock.method(fs, 'open');
	const opened = () =>
		probe.mock.calls.map((call) => call.arguments[0]).filter((name) => String(name).endsWith('.fnt'));
	try {
		host.packages = [];
		t.is((await run()).plan, undefined);
		t.deepEqual(opened(), []);
		host.packages = ['Main'];
		t.deepEqual((await run()).blockers, []);
		t.deepEqual(opened(), [file]);
		probe.mock.resetCalls();
		await fs.link(file, path.join(root, 'Alias.fnt'));
		t.is((await run()).plan, undefined);
		t.deepEqual(opened(), []);
		await fs.writeFile(descriptor, xml.replace('Digits.fnt', '../../Alias.fnt'));
		t.is((await run()).plan, undefined);
		t.deepEqual(opened(), []);
	} finally {
		probe.mock.restore();
	}
});

for (const scenario of ['Publish.json', 'publish.json', 'named BMFont override']) {
	const named = scenario === 'named BMFont override';
	const spelling = named ? 'Publish.json' : scenario;
	const noncanonical = spelling === 'publish.json';
	const handoff = noncanonical && process.platform !== 'win32' ? test.skip : test;
	handoff(`T2 P1-3: preflightPublish to runPublisher with branch variant and ${scenario}`, async (t) => {
		const { root, doc, pkg, host, profile, run, save } = await fixture(t);
		doc.getRoot()
			.setBranches(['en'])
			.setSettings({ publish: { path: 'out', branchProcessing: 1 } });
		pkg.setBranchNames(['en']);
		pkg.addResource(
			doc
				.createComponent('Panel')
				.setId('panelen')
				.setBranch('en')
				.setPath('/')
				.setSize(64, 64)
				.setExported(true),
		);
		if (named) {
			profile.branch = host.branch = 'en';
			profile.outputs.push({ role: 'atlas', owner: 'package', template: 'Main_atlas0.png', required: true });
			for (const branch of ['', 'en']) {
				const glyph = branch ? 'glyphen1' : 'glyph001';
				const image = doc
					.createImageResource('glyph')
					.setFileName('glyph.png')
					.setId(glyph)
					.setPath('/')
					.setBranch(branch)
					.setWidth(1)
					.setHeight(1);
				image.setSourceData(
					doc
						.createBuffer()
						.setURI('/glyph.png')
						.setData(
							Buffer.from(
								'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
								'base64',
							),
						),
				);
				const font = doc
					.createFontResource('Digits')
					.setId(branch ? 'fonten01' : 'font0001')
					.setFileName('Digits.fnt')
					.setPath('/')
					.setBranch(branch)
					.setExported(true);
				font.setSourceData(
					doc
						.createBuffer()
						.setURI('/Digits.fnt')
						.setData(
							new TextEncoder().encode(
								`info creator=UIBuilder\ncommon lineHeight=2\nchar id=${branch ? 66 : 65} img=${glyph} xadvance=11\n`,
							),
						),
				);
				pkg.addResource(image).addResource(font);
			}
		}
		await save();
		if (noncanonical)
			await fs.rename(path.join(root, 'settings/Publish.json'), path.join(root, 'settings', spelling));
		t.true((await fs.readdir(path.join(root, 'settings'))).includes(spelling));
		const io = new NodeIO();
		const saved = await io.readProject(host.projectPath);
		t.is(saved.getRoot().getSettings().publish?.branchProcessing, 1);
		t.deepEqual(saved.getRoot().getPackage('Main')!.listBranchNames(), ['en']);
		if (named) t.is((await run(['main0001/panel'])).plan, undefined);
		const changed = [named ? 'main0001/panelen' : 'main0001/panel'];
		const preflight = await run(changed);
		t.deepEqual(preflight.blockers, []);
		t.is(preflight.plan?.scope, 'selection');
		const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-handoff-')));
		t.teardown(() => fs.rm(workspace, { recursive: true, force: true }));
		const project = path.join(workspace, 'project');
		const files = await inventory(root, 'Game.fairy', project);
		t.true(files.has(`settings/${spelling}`));
		const baseline = hash('saved baseline');
		const sandbox = {
			projectPath: path.join(project, 'Game.fairy'),
			resourceRoot: path.join(project, 'out'),
			codeRoot: path.join(project, 'code'),
			logPath: path.join(workspace, 'publish.log'),
			digest: hash(JSON.stringify({ baseline, files: [...files] })),
		};
		await fs.mkdir(sandbox.resourceRoot);
		await fs.mkdir(sandbox.codeRoot);
		const lease: PublisherLease = {
			sandbox,
			baseline,
			changed,
			profile,
			packages: host.packages,
			allowFull: false,
			plugins: [],
			timeoutMs: 5000,
			verify: async () => true,
			drain: async () => true,
			release: async () => {},
		};
		if (named)
			lease.inspection = {
				async acquire() {
					return { current: () => true, async release() {} };
				},
			};
		const dispatch = () => runPublisher(preflight.plan!, sandbox, { acquire: async () => lease });
		if (noncanonical) {
			await t.throwsAsync(dispatch, { message: /invalid candidate/ });
			t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
		} else {
			const result = await dispatch();
			t.deepEqual(
				result.files.map((file) => file.path),
				named ? ['Main_atlas0.png', 'Main_fui.bytes'] : ['Main_fui.bytes'],
			);
			const binary = await io.readBinary(path.join(sandbox.resourceRoot, 'Main_fui.bytes'));
			const main = binary.getRoot().getPackage('Main')!;
			if (named) {
				const plan = preflight.plan!;
				t.deepEqual(plan.atlasInputs, ['main0001/glyphen1']);
				t.deepEqual(plan.resources, [
					{ packageId: 'main0001', sourceId: 'fonten01', id: 'font0001' },
					{ packageId: 'main0001', sourceId: 'glyphen1', id: 'glyph001' },
					{ packageId: 'main0001', sourceId: 'panelen', id: 'panel' },
				]);
				t.is(main.listComponents()[0].getWidth(), 64);
				const font = main.getResourceById('font0001');
				if (font?.propertyType !== 'FontResource') throw new Error('font missing');
				t.is(font.listGlyphs()[0].getCharId(), 66);
				t.is(font.listGlyphs()[0].getImg(), 'glyph001');
				const report = verifyOutput(plan, result, await inspectOutput(plan, result));
				t.true(report.ok, report.failures.join(','));
			}
			t.deepEqual(main.listBranchNames(), []);
			t.deepEqual(
				main.listComponents().map((component) => component.getId()),
				['panel'],
			);
		}
		t.deepEqual(await inventory(root, 'Game.fairy'), files);
	});
}
