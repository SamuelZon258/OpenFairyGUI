import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, ProjectType, TransitionActionType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { liftDocumentToUamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import sharp from 'sharp';
import { createTestJta, TEST_PNG } from './test-jta.js';
import { planPublish, type PublishProfile } from '../src/index.js';
import {
	inspectOutput,
	isVerifiedOutput,
	runPublisher,
	verifyOutput,
	type OfficialEvent,
	type PublisherLease,
	type PublishSandbox,
} from '../src/node.js';

function hash(data: string | Uint8Array) {
	return createHash('sha256').update(data).digest('hex');
}

async function fixture(t: ExecutionContext, official = false) {
	const workspace = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-verify-')));
	t.teardown(() => fs.rm(workspace, { recursive: true, force: true }));
	const project = path.join(workspace, 'project');
	await fs.mkdir(project);
	const sandbox: PublishSandbox = {
		projectPath: path.join(project, 'Game.fairy'),
		codeRoot: path.join(project, 'code'),
		resourceRoot: path.join(project, 'ui'),
		logPath: path.join(workspace, 'run.log'),
		digest: '',
	};
	const doc = new Document();
	doc.getRoot()
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setProjectId('example')
		.setSettings({ publish: { path: 'ui', codeGeneration: { codePath: 'code' } } });
	const pkg = doc.createPackage('Bag').setId('bag00001').setGenCode(true);
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(32, 16).setExported(true);
	pkg.addResource(panel);
	panel.addChild(doc.createGTextField('title').setId('txt').setText('Hello').setSize(32, 16));
	panel.addTransition(doc.createTransition('show'));
	panel.addChild(doc.createGImage('icon').setSrc('red').setId('img').setSize(2, 2));
	pkg.addResource(
		doc
			.createImageResource('red')
			.setPath('/')
			.setFileName('red.png')
			.setId('red')
			.setWidth(2)
			.setHeight(2)
			.setExported(true),
	);
	const profile: PublishProfile = {
		publisher: official ? 'official' : 'native',
		target: 'Unity',
		branch: '',
		preview: 'none',
		requiredPlugins: official ? ['generator'] : [],
		outputs: [
			{ role: 'resource', owner: 'package', required: true, template: 'Bag_fui.bytes' },
			{ role: 'atlas', owner: 'package', required: true, template: 'Bag_atlas0.png' },
			{ role: 'code', owner: 'package', required: true, template: 'Bag/UI_Panel.cs' },
			{ role: 'binder', owner: 'package', required: true, template: 'Bag/BagBinder.cs' },
		],
	};
	if (official) profile.outputs.push({ role: 'shared', owner: 'project', required: true, template: 'Screens.cs' });
	const lease: PublisherLease = {
		sandbox,
		baseline: hash('saved'),
		profile,
		changed: ['Bag'],
		packages: ['Bag'],
		allowFull: false,
		timeoutMs: 5000,
		plugins: official ? [{ name: 'generator', allowed: true, publisher: 'official', dependencies: [] }] : [],
		async verify() {
			return true;
		},
		async drain() {
			return true;
		},
		async release() {},
		inspection: {
			async acquire() {
				return { current: () => true, async release() {} };
			},
		},
	};
	const resource = (name: string) => path.join(sandbox.resourceRoot, name);
	const code = (name: string) => path.join(sandbox.codeRoot, name);
	async function publish() {
		const io = new NodeIO();
		await io.writeProject(doc, sandbox.projectPath);
		await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
			.png()
			.toFile(path.join(project, 'assets/Bag/red.png'));
		const files: string[][] = [];
		async function walk(dir: string) {
			for (const name of (await fs.readdir(path.join(project, dir))).sort()) {
				const relative = path.posix.join(dir, name);
				const file = path.join(project, relative);
				if ((await fs.stat(file)).isDirectory()) {
					files.push([relative, 'directory']);
					await walk(relative);
				} else files.push([relative, hash(await fs.readFile(file))]);
			}
		}
		await walk('');
		sandbox.digest = hash(JSON.stringify({ baseline: lease.baseline, files }));
		await fs.mkdir(sandbox.codeRoot);
		await fs.mkdir(sandbox.resourceRoot);
		const saved = await io.readProject(sandbox.projectPath, { hydrateResourceBytes: true });
		const plan = planPublish(liftDocumentToUamProject(saved), lease.changed, profile);
		t.deepEqual(plan.blockers, []);
		const run = await runPublisher(plan, sandbox, {
			async acquire() {
				return lease;
			},
		});
		const inspect = () => inspectOutput(plan, run);
		return { plan, run, inspect, verify: async () => verifyOutput(plan, run, await inspect()) };
	}
	return { lease, doc, sandbox, profile, code, resource, publish };
}

test('native reads actual package, pixels, members and registrations; exact run, candidate and single use', async (t) => {
	const input = await fixture(t);
	const { plan, run, inspect } = await input.publish();
	const facts = await inspect();
	t.deepEqual(facts.failures, []);
	t.is(facts.packages[0].resources.length, 2);
	t.is(facts.atlases[0].width, 2);
	t.is(facts.atlases[0].sprites[0].id, 'red');
	t.true(facts.code.some((file) => file.symbols.some((line) => line.includes('m_title'))));
	const report = verifyOutput(plan, run, facts);
	t.true(report.ok, report.failures.join(','));
	t.deepEqual(report.files.map((file) => file.role).sort(), ['atlas', 'binder', 'code', 'resource']);
	t.is(report.digest, input.sandbox.digest);
	t.true(isVerifiedOutput(report, plan, run.digest));
	t.false(isVerifiedOutput(structuredClone(report), plan, run.digest));
	t.false(isVerifiedOutput(report, plan, hash('other')));
	t.false(verifyOutput(plan, run, facts).ok);
	t.false((await inspect()).failures.length === 0);
});

test('wrong ID, stale text, missing transition, wrong sprite pixels, absent or unrelated atlas and wrong API fail with authentic file hashes', async (t) => {
	for (const fault of ['id', 'text', 'transition', 'pixels', 'missing', 'old', 'URL', 'member', 'binder']) {
		const input = await fixture(t);
		const binary = input.resource('Bag_fui.bytes');
		if (fault === 'old')
			input.profile.outputs.push({ role: 'atlas', template: 'old.png', owner: 'package', required: false });
		input.lease.drain = async () => {
			if (['id', 'text', 'transition'].includes(fault)) {
				const bytes = await fs.readFile(binary);
				const before = fault === 'id' ? 'bag00001' : fault === 'text' ? 'Hello' : 'show';
				const index = bytes.indexOf(before);
				t.true(index >= 0);
				bytes[index]++;
				await fs.writeFile(binary, bytes);
			} else if (fault === 'pixels')
				await sharp({ create: { width: 2, height: 2, channels: 4, background: 'blue' } })
					.png()
					.toFile(input.resource('Bag_atlas0.png'));
			else if (fault === 'missing') await fs.unlink(input.resource('Bag_atlas0.png'));
			else if (fault === 'old') await fs.copyFile(input.resource('Bag_atlas0.png'), input.resource('old.png'));
			else {
				const file = input.code(fault === 'binder' ? 'Bag/BagBinder.cs' : 'Bag/UI_Panel.cs');
				const text = await fs.readFile(file, 'utf8');
				const wrong =
					fault === 'URL'
						? 'ui://bag00001panel'
						: fault === 'member'
							? 'GTextField'
							: 'SetPackageItemExtension';
				t.true(text.includes(wrong));
				await fs.writeFile(file, text.replaceAll(wrong, 'Wrong') + `// ${wrong}`);
			}
			return true;
		};
		const report = await (await input.publish()).verify();
		t.false(report.ok, fault);
		t.deepEqual(report.files, [], fault);
	}
});

const windows = process.platform === 'win32' ? test : test.skip;
// Synthetic records, not a dialect or an editor. No process is started.
const events: OfficialEvent[] = [
	{ type: 'startup-shader', device: 'NullGfxDevice' },
	{ type: 'plugin-loaded', name: 'generator' },
	{ type: 'package-start', package: 'Bag' },
	{ type: 'package-end', package: 'Bag' },
];
async function simulated(t: ExecutionContext, fault: string, records = events) {
	const native = await fixture(t);
	await native.publish();
	const input = await fixture(t, true);
	const { lease, sandbox } = input;
	const api = [
		{
			path: 'Bag/UI_Panel.cs',
			role: 'code' as const,
			package: 'Bag',
			text: 'class Panel { const string URL = "ui://bag00001panel"; GTextField title; }',
			declaration: 'class Panel',
			url: 'ui://bag00001panel',
			members: ['GTextField title'],
		},
		{
			path: 'Bag/BagBinder.cs',
			role: 'binder' as const,
			package: 'Bag',
			text: 'class BagBinder { void Bind(){ Register(Panel.URL); } }',
			declaration: 'class BagBinder',
			registrations: [{ url: 'ui://bag00001panel', statement: 'Register(Panel.URL)' }],
		},
		{
			path: 'Screens.cs',
			role: 'shared' as const,
			text: 'enum Screens { Panel }',
			declaration: 'enum Screens',
			entries: ['Panel'],
		},
	];
	lease.inspection!.expectedCode = (candidate) => {
		t.is(candidate.packages[0].id, 'bag00001');
		return api;
	};
	if (fault !== 'no-adapter')
		lease.inspection!.parseOfficialLog = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
	lease.official = {
		version: '6.1.4',
		executable: await fs.realpath(process.execPath),
		licensed: true,
		spawn() {
			const child = new EventEmitter();
			queueMicrotask(() => child.emit('close', fault === 'unknown' ? 1 : 0, null));
			return child as ChildProcess;
		},
	};
	lease.drain = async () => {
		await fs.writeFile(sandbox.logPath, JSON.stringify(records));
		if (fault === 'collision' || fault === 'unknown') return true;
		await fs.cp(native.sandbox.resourceRoot, sandbox.resourceRoot, { recursive: true });
		await fs.mkdir(input.code('Bag'));
		for (const file of api) {
			if (fault === 'template' && file.role === 'code') continue;
			const wrong =
				(fault === 'template' && file.role === 'binder') || (fault === 'shared' && file.role === 'shared');
			await fs.writeFile(input.code(file.path), wrong ? '// ' + file.text : file.text);
		}
		return true;
	};
	return input;
}
windows('reject four false results', async (t) => {
	let falsePositives = 0;
	for (const fault of ['unknown', 'collision', 'plugin', 'template']) {
		const records =
			fault === 'plugin'
				? events.filter((e) => e.type !== 'plugin-loaded')
				: fault === 'collision'
					? [{ type: 'error' as const }]
					: events;
		const { run, verify } = await (await simulated(t, fault, records)).publish();
		if (run.exitCode === 0) falsePositives++;
		const report = await verify();
		t.false(report.ok, fault);
		t.deepEqual(report.files, [], fault);
	}
	t.is(falsePositives, 3);
});
windows('only verified startup noise, ordered packages and plugin evidence with exact shared API pass', async (t) => {
	for (const [name, records] of Object.entries({
		good: events,
		shared: events,
		late: [...events, events[0]],
		error: [...events, { type: 'error' as const }],
		duplicate: [...events, events[3]],
		wrongOrder: [events[1], events[3], events[2]],
		incomplete: events.slice(0, 3),
	})) {
		const report = await (await (await simulated(t, name, records)).publish()).verify();
		t.is(report.ok, name === 'good', name + ': ' + report.failures.join(','));
		if (!report.ok) t.deepEqual(report.files, []);
	}
});

test('execution, plan, facts, policy, grants, inventory and candidate cannot be substituted or replayed', async (t) => {
	for (const fault of [
		'host',
		'copied-run',
		'copied-facts',
		'swapped-run',
		'grant',
		'deadline',
		'baseline',
		'policy',
		'expired',
		'plan',
		'run',
		'source',
		'file',
		'extra',
		'link',
		'event',
		'timeout',
		'digest',
	]) {
		const input = await fixture(t);
		let current = true;
		if (fault === 'host') delete input.lease.inspection;
		else input.lease.inspection!.acquire = async () => ({ current: () => current, async release() {} });
		const { run, plan, inspect } = await input.publish();
		const file = input.resource('Bag_atlas0.png');
		if (fault === 'source') await fs.appendFile(input.sandbox.projectPath, ' ');
		if (fault === 'file') await fs.appendFile(file, ' ');
		if (fault === 'extra') await fs.writeFile(input.code('extra.cs'), 'extra');
		if (fault === 'link') await fs.link(file, path.join(path.dirname(input.sandbox.logPath), 'other'));
		const facts = await (fault === 'copied-run' ? inspectOutput(plan, structuredClone(run)) : inspect());
		if (fault === 'grant') input.lease.packages = [];
		if (fault === 'deadline') input.lease.timeoutMs *= 2;
		if (fault === 'baseline') input.lease.baseline = hash('changed');
		if (fault === 'policy') input.profile.preview = 'unity';
		if (fault === 'expired') current = false;
		if (fault === 'plan') plan.outputs[0].role = 'atlas';
		if (fault === 'run') run.files.pop();
		if (fault === 'event') run.events = [];
		if (fault === 'timeout') run.timedOut = true;
		if (fault === 'digest') run.digest = hash('other');
		const report = verifyOutput(
			plan,
			fault === 'swapped-run' ? structuredClone(run) : run,
			fault === 'copied-facts' ? structuredClone(facts) : facts,
		);
		t.false(report.ok, fault);
		t.deepEqual(report.files, [], fault);
	}
});

test('full rebuild checks second binary and cross-package resource references; preserve raw CRLF digests', async (t) => {
	for (const fault of ['valid', 'reference', 'missing', 'dependency']) {
		const input = await fixture(t);
		const { doc, profile, lease } = input;
		const other = doc.createPackage('Other').setId('other001');
		other.addResource(
			doc.createComponent('OtherPanel').setId('foreign').setPath('/').setSize(4, 4).setExported(true),
		);
		const panel = doc.getRoot().getPackage('Bag')!.listComponents()[0];
		panel.addChild(
			doc.createGComponent('foreignPanel').setId('obj').setPackageId('other001').setSrc('foreign').setSize(4, 4),
		);
		profile.outputs.forEach((rule) => {
			rule.packages = ['Bag'];
		});
		profile.outputs.push({
			role: 'resource',
			owner: 'package',
			required: true,
			packages: ['Other'],
			template: 'Other_fui.bytes',
		});
		lease.changed = ['*'];
		lease.allowFull = true;
		lease.packages.push('Other');
		const code = input.code('Bag/UI_Panel.cs');
		lease.drain = async () => {
			await fs.writeFile(code, (await fs.readFile(code, 'utf8')).replaceAll('\n', '\r\n'));
			if (fault === 'missing') await fs.unlink(input.resource('Other_fui.bytes'));
			if (fault === 'reference' || fault === 'dependency') {
				const file = input.resource('Bag_fui.bytes');
				const bytes = await fs.readFile(file);
				const index = bytes.indexOf(fault === 'reference' ? 'foreign' : 'Other');
				t.true(index >= 0);
				bytes[index]++;
				await fs.writeFile(file, bytes);
			}
			return true;
		};
		const report = await (await input.publish()).verify();
		t.is(report.ok, fault === 'valid', fault + ': ' + report.failures.join(','));
		if (report.ok) t.is(report.files.find((file) => file.role === 'code')!.digest, hash(await fs.readFile(code)));
		else t.deepEqual(report.files, []);
	}
});

test('merged named branch and bitmap glyph evidence are verified against the saved candidate', async (t) => {
	const input = await fixture(t);
	const { doc, profile } = input;
	doc.getRoot()
		.setBranches(['en'])
		.setSettings({ publish: { branchProcessing: 1, path: 'ui', codeGeneration: { codePath: 'code' } } });
	profile.branch = 'en';
	const pkg = doc.getRoot().getPackage('Bag')!;
	pkg.setBranchNames(['en']);
	const glyph = doc
		.createImageResource('glyph')
		.setId('glyph')
		.setPath('/')
		.setFileName('glyph.png')
		.setWidth(2)
		.setHeight(2);
	glyph.setSourceData(
		doc
			.createBuffer()
			.setURI('/glyph.png')
			.setData(
				await sharp({ create: { width: 2, height: 2, channels: 4, background: 'blue' } })
					.png()
					.toBuffer(),
			),
	);
	pkg.addResource(glyph);
	const font = doc
		.createFontResource('Digits')
		.setId('font')
		.setFileName('Digits.fnt')
		.setPath('/')
		.setBranch('en')
		.setExported(true);
	font.setSourceData(
		doc
			.createBuffer()
			.setURI('/Digits.fnt')
			.setData(
				new TextEncoder().encode(
					'info creator=UIBuilder\ncommon lineHeight=2\nchar id=65 img=glyph xadvance=11\n',
				),
			),
	);
	pkg.addResource(font);
	const { plan, verify } = await input.publish();
	t.deepEqual(plan.atlasInputs, ['bag00001/glyph', 'bag00001/red']);
	const report = await verify();
	t.true(report.ok, report.failures.join(','));
});

windows('official events reject contradictory diagnostic fields, missing log or evidence drift', async (t) => {
	for (const fault of ['diagnostic', 'log', 'stale-log', 'mismatched-log', 'missing-plugins', 'missing-start']) {
		const records = structuredClone(events);
		if (fault === 'diagnostic') Object.assign(records[3], { error: true });
		if (fault === 'missing-plugins') records.splice(1, 1);
		if (fault === 'missing-start') records.splice(2, 1);
		const input = await simulated(t, fault, records);
		if (fault === 'log') {
			const drain = input.lease.drain;
			input.lease.drain = async () => {
				await drain(false);
				await fs.unlink(input.sandbox.logPath);
				return true;
			};
		}
		const { run, verify } = await input.publish();
		if (fault === 'stale-log') await fs.appendFile(input.sandbox.logPath, ' ');
		if (fault === 'mismatched-log') run.log!.path = input.sandbox.projectPath;
		const report = await verify();
		t.false(report.ok, fault);
		t.deepEqual(report.files, []);
	}
});

test('authored alpha tween and loose resource match; changed animation endpoint or loose bytes reject', async (t) => {
	for (const fault of ['valid', 'alpha', 'sound']) {
		const input = await fixture(t);
		const { doc } = input;
		const pkg = doc.getRoot().getPackage('Bag')!;
		pkg.listComponents()[0]
			.listTransitions()[0]
			.addItem(
				doc
					.createTransitionItem()
					.setTargetId('txt')
					.setActionType(TransitionActionType.Alpha)
					.setDuration(12)
					.setTween(true)
					.setStartValue(['0'])
					.setEndValue(['0.75']),
			);
		const sound = doc.createSoundResource('click').setId('tap').setPath('/').setFile('click.wav').setExported(true);
		sound.setSourceData(
			doc
				.createBuffer()
				.setURI('/click.wav')
				.setData(new Uint8Array([1, 2, 3])),
		);
		pkg.addResource(sound);
		input.profile.outputs.push({ role: 'resource', owner: 'package', required: true, template: 'Bag_tap.wav' });
		input.lease.drain = async () => {
			if (fault === 'sound') await fs.appendFile(input.resource('Bag_tap.wav'), 'extra');
			if (fault === 'alpha') {
				const file = input.resource('Bag_fui.bytes');
				const raw = await fs.readFile(file);
				const value = Buffer.alloc(4);
				value.writeFloatBE(0.75);
				const at = raw.indexOf(value);
				t.true(at >= 0);
				raw.writeFloatBE(0.5, at);
				await fs.writeFile(file, raw);
			}
			return true;
		};
		const result = await (await input.publish()).verify();
		t.is(result.ok, fault === 'valid', fault + ': ' + result.failures.join(','));
	}
});

windows(
	'verified official dispatch requires a complete independent contract and log parser before any launch',
	async (t) => {
		const dispatched: string[] = [];
		for (const fault of [
			'no-adapter',
			'contract',
			'incomplete',
			'wrong-url',
			'no-registration',
			'shared-entry',
			'revoked',
		]) {
			const input = await simulated(t, fault);
			const lease = input.lease;
			const inspection = lease.inspection!;
			const expected = inspection.expectedCode!;
			if (fault === 'contract') delete inspection.expectedCode;
			else
				inspection.expectedCode = (...args) => {
					const api = expected(...args);
					if (fault === 'incomplete') api.pop();
					if (fault === 'wrong-url') Object.assign(api[0], { url: 'ui://bag00001unrelated' });
					if (fault === 'no-registration') Object.assign(api[1], { registrations: [] });
					if (fault === 'shared-entry') Object.assign(api[2], { entries: [] });
					if (fault === 'revoked') lease.packages = [];
					return api;
				};
			const spawn = lease.official!.spawn;
			lease.official!.spawn = (...args) => {
				dispatched.push(fault);
				return spawn(...args);
			};
			await t.throwsAsync(input.publish, { message: /inspection|contract/ });
		}
		t.deepEqual(dispatched, []);
	},
);

windows('official resource-only does not require code; execution-only cannot be upgraded to verified', async (t) => {
	for (const requested of [true, false]) {
		const input = await simulated(t, 'good');
		input.profile.outputs = input.profile.outputs.filter((output) => ['resource', 'atlas'].includes(output.role));
		input.doc.getRoot().getPackage('Bag')!.setGenCode(false);
		const { inspection } = input.lease;
		delete inspection!.expectedCode;
		if (!requested) delete input.lease.inspection;
		const drain = input.lease.drain;
		input.lease.drain = async () => {
			await drain(false);
			await fs.rm(input.code('Bag'), { recursive: true });
			await fs.unlink(input.code('Screens.cs'));
			return true;
		};
		const { verify } = await input.publish();
		input.lease.inspection = inspection;
		const report = await verify();
		t.is(report.ok, requested);
		if (!requested) t.deepEqual(report.files, []);
	}
});

test('inspection cannot disappear during authorization and does not run a custom code publisher without expectations', async (t) => {
	const launched: string[] = [];
	for (const fault of ['downgrade', 'contract']) {
		const input = await fixture(t);
		input.profile.requiredPlugins = ['synthetic'];
		input.lease.plugins = [
			{
				name: 'synthetic',
				publisher: 'native',
				allowed: true,
				dependencies: [],
				hooks: {
					onPublishStart() {
						launched.push(fault);
					},
				},
			},
		];
		if (fault === 'downgrade')
			input.lease.verify = async () => {
				delete input.lease.inspection;
				return true;
			};
		await t.throwsAsync(input.publish, { message: /contract|inspection/ });
	}
	t.deepEqual(launched, []);
});

test('native LayaBox verifies the TypeScript API, binary, page and sprites without an official log', async (t) => {
	const input = await fixture(t);
	input.doc.getRoot().setProjectType(ProjectType.LayaBox);
	input.profile.target = 'LayaBox';
	for (const rule of input.profile.outputs)
		rule.template = rule.template.replace('_fui.bytes', '.fui').replace('.cs', '.ts');
	const { plan, run, inspect } = await input.publish();
	const facts = await inspect();
	const report = verifyOutput(plan, run, facts);
	t.true(report.ok, report.failures.join(','));
	t.true(facts.code.some((file) => file.symbols.includes('public m_title:fgui.GTextField;')));
});

test('JTA timeline and repeated texture coverage come from saved bytes, not the binary', async (t) => {
	const input = await fixture(t);
	const { doc } = input;
	const movie = doc
		.createMovieClipResource('Repeat')
		.setPath('/')
		.setFileName('Repeat.jta')
		.setId('loop')
		.setExported(true);
	const bytes = createTestJta([TEST_PNG], [{ textureIndex: 0 }, { textureIndex: 0, delay: 2 }]);
	movie.setSourceData(doc.createBuffer().setURI('/Repeat.jta').setData(bytes));
	doc.getRoot().getPackage('Bag')!.addResource(movie);
	const { plan, run, inspect } = await input.publish();
	const facts = await inspect();
	const report = verifyOutput(plan, run, facts);
	t.true(report.ok, report.failures.join(','));
	t.deepEqual(facts.atlases.flatMap((page) => page.sprites.map((sprite) => sprite.id)).sort(), ['loop_0', 'red']);
});

test('required split alpha sidecar cannot be omitted even for opaque inputs or relabeled as unrelated pixels', async (t) => {
	for (const fault of ['missing', 'unrelated', 'valid']) {
		const input = await fixture(t);
		input.doc.getRoot().setSettings({
			publish: { path: 'ui', codeGeneration: { codePath: 'code' }, atlasSetting: { extractAlpha: true } },
		});
		input.profile.outputs.push({ role: 'atlas', owner: 'package', required: false, template: 'Bag_atlas0!a.png' });
		input.lease.drain = async () => {
			const file = input.resource('Bag_atlas0!a.png');
			if (fault === 'missing') await fs.unlink(file);
			if (fault === 'unrelated') await fs.copyFile(input.resource('Bag_atlas0.png'), file);
			return true;
		};
		const report = await (await input.publish()).verify();
		t.is(report.ok, fault === 'valid', fault + ': ' + report.failures.join(','));
	}
});
