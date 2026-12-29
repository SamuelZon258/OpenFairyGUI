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
	async function prepare() {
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
		return plan;
	}
	async function publish() {
		const plan = await prepare();
		const run = await runPublisher(plan, sandbox, {
			async acquire() {
				return lease;
			},
		});
		const inspect = () => inspectOutput(plan, run);
		return { plan, run, inspect, verify: async () => verifyOutput(plan, run, await inspect()) };
	}
	return { lease, doc, sandbox, profile, code, resource, publish, prepare };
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
				((fault === 'template' || fault === 'binder-only') && file.role === 'binder') ||
				(fault === 'shared' && file.role === 'shared');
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

function addMovie(doc: Document) {
	const movie = doc
		.createMovieClipResource('Repeat')
		.setPath('/')
		.setFileName('Repeat.jta')
		.setId('loop')
		.setExported(true);
	const bytes = createTestJta([TEST_PNG], [{ textureIndex: 0 }, { textureIndex: 0, delay: 2 }]);
	movie.setSourceData(doc.createBuffer().setURI('/Repeat.jta').setData(bytes));
	doc.getRoot().getPackage('Bag')!.addResource(movie);
}

test('JTA timeline and repeated texture coverage come from saved bytes, not the binary', async (t) => {
	const input = await fixture(t);
	addMovie(input.doc);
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

// Mutate only this synthetic uncompressed Bag fixture, before T2 captures the actual hashes.
function mutateBag(input: Awaited<ReturnType<typeof fixture>>, change: (bytes: Buffer) => Buffer) {
	input.lease.drain = async () => {
		const file = input.resource('Bag_fui.bytes');
		await fs.writeFile(file, change(await fs.readFile(file)));
		return true;
	};
}

function uniqueBytes(t: ExecutionContext, bytes: Buffer, pattern: Buffer) {
	const index = bytes.indexOf(pattern);
	t.true(index >= 0);
	t.is(bytes.lastIndexOf(pattern), index);
	return index;
}

// Fixed uncompressed header, UTF-8 package ID and name, reserved bytes, then six uint32 block offsets.
const bagTable = 9 + 2 + 'bag00001'.length + 2 + 'Bag'.length + 20;
const bagSlot = (index: number) => bagTable + 2 + index * 4;

for (const mode of ['duplicate-name', 'unique-name', 'duplicate-index']) {
	test(`T3 P1-1: native member lookup ${mode}`, async (t) => {
		const input = await fixture(t);
		const panel = input.doc.getRoot().getPackage('Bag')!.listComponents()[0];
		input.doc.getRoot().setSettings({
			publish: {
				path: 'ui',
				codeGeneration: { codePath: 'code', getMemberByName: mode !== 'duplicate-index' },
			},
		});
		if (mode !== 'unique-name') panel.listChildren()[1].setName('title');
		// Transition and child accesses use different runtime lookup tables.
		panel.listTransitions()[0].setName('title');
		if (mode === 'duplicate-name') {
			await t.throwsAsync(input.publish, { message: /ambiguous.*child/i });
			t.deepEqual(await fs.readdir(input.sandbox.resourceRoot), []);
			t.deepEqual(await fs.readdir(input.sandbox.codeRoot), []);
			return;
		}
		const result = await (await input.publish()).verify();
		t.true(result.ok, result.failures.join(','));
		const source = await fs.readFile(input.code('Bag/UI_Panel.cs'), 'utf8');
		t.true(source.includes(mode === 'duplicate-index' ? 'GetChildAt(1)' : 'GetChild("icon")'));
	});
}

for (const fault of ['valid', 'invalid-target', 'orphan-sprite']) {
	test(`T3 P1-2: strict binary references ${fault}`, async (t) => {
		const input = await fixture(t);
		const panel = input.doc.getRoot().getPackage('Bag')!.listComponents()[0];
		panel
			.listTransitions()[0]
			.addItem(
				input.doc
					.createTransitionItem()
					.setActionType(TransitionActionType.Alpha)
					.setTime(12)
					.setTween(true)
					.setDuration(12)
					.setStartValue(['0'])
					.setEndValue(['1']),
			);
		if (fault === 'invalid-target')
			mutateBag(input, (bytes) => {
				// Self-target (-1) follows the action code and float32 start time (12 frames at 24 fps).
				const signature = Buffer.from([TransitionActionType.Alpha, 0x3f, 0, 0, 0, 0xff, 0xff]);
				bytes.writeInt16BE(123, uniqueBytes(t, bytes, signature) + 5);
				return bytes;
			});
		if (fault === 'orphan-sprite')
			mutateBag(input, (bytes) => {
				const sprites = bagTable + bytes.readUInt32BE(bagSlot(2));
				const strings = bagTable + bytes.readUInt32BE(bagSlot(4));
				t.is(bytes.readUInt16BE(sprites), 1);
				const extra = Buffer.from(bytes.subarray(sprites + 2, strings));
				t.is(extra.length, 2 + extra.readUInt16BE(0));
				extra.writeUInt16BE(0xfffe, 4); // null atlas reference, leaving the valid mapping intact
				bytes.writeUInt16BE(2, sprites);
				bytes.writeUInt32BE(strings - bagTable + extra.length, bagSlot(4));
				return Buffer.concat([bytes.subarray(0, strings), extra, bytes.subarray(strings)]);
			});
		const { verify } = await input.publish();
		const file = input.resource('Bag_fui.bytes');
		const io = new NodeIO();
		const ordinary = (await io.readBinary(file)).getRoot().listPackages()[0];
		t.is(ordinary.listComponents()[0].listTransitions()[0].listItems()[0].getTargetId(), '');
		t.is(ordinary.listAtlases()[0].listSprites().length, 1);
		const result = await verify();
		t.is(result.ok, fault === 'valid', result.failures.join(','));
		if (fault !== 'valid') {
			t.deepEqual(result.files, []);
			await t.throwsAsync(io.readBinary(file, { strictReferences: true }), {
				code: 'binary_format_error',
				message: fault === 'invalid-target' ? /transition target/i : /sprite.*atlas/i,
			});
		}
	});
}

test('T3 P1-3: changed movie smoothing fails even when every frame matches', async (t) => {
	const input = await fixture(t);
	addMovie(input.doc);
	mutateBag(input, (bytes) => {
		const dimensions = Buffer.alloc(8);
		dimensions.writeInt32BE(32);
		dimensions.writeInt32BE(24, 4);
		const smoothing = uniqueBytes(t, bytes, dimensions) + 8;
		bytes[smoothing] ^= 1;
		return bytes;
	});
	const result = await (await input.publish()).verify();
	t.false(result.ok);
	t.deepEqual(result.files, []);
});

for (const [kind, fault] of [
	['spine', 'valid'],
	['spine', 'width'],
	['spine', 'anchorX'],
	['dragonBones', 'valid'],
	['dragonBones', 'height'],
	['dragonBones', 'anchorY'],
]) {
	test(`T3 P1-3: ${kind} ${fault} with non-exact float32 anchors`, async (t) => {
		const input = await fixture(t);
		const { doc } = input;
		const skeleton = kind === 'spine' ? doc.createSpineResource('Hero') : doc.createDragonBonesResource('Hero');
		const file = kind === 'spine' ? 'Hero.skel' : 'Hero.json';
		skeleton
			.setId('hero')
			.setPath('/')
			.setExported(true)
			.setFile(file)
			.setWidth(123)
			.setHeight(87)
			.setAnchor(0.1, 0.7);
		skeleton.setSourceData(
			doc
				.createBuffer()
				.setURI('/' + file)
				.setData(new Uint8Array([1, 2, 3])),
		);
		doc.getRoot().getPackage('Bag')!.addResource(skeleton);
		input.profile.outputs.push({
			role: 'resource',
			owner: 'package',
			required: true,
			template: kind === 'spine' ? file + '.bytes' : file,
		});
		if (fault !== 'valid')
			mutateBag(input, (bytes) => {
				const fields = Buffer.alloc(16);
				fields.writeInt32BE(123);
				fields.writeInt32BE(87, 4);
				fields.writeFloatBE(0.1, 8);
				fields.writeFloatBE(0.7, 12);
				const offset =
					uniqueBytes(t, bytes, fields) + 4 * ['width', 'height', 'anchorX', 'anchorY'].indexOf(fault);
				bytes[offset + 3] ^= 1;
				return bytes;
			});
		const result = await (await input.publish()).verify();
		t.is(result.ok, fault === 'valid', result.failures.join(','));
		if (!result.ok) t.deepEqual(result.files, []);
	});
}

for (const fault of ['valid', 'absent', 'pixels', 'scale', 'width', 'orphan', 'duplicate']) {
	test(`T3 P1-3: pixel hit-test mask ${fault}`, async (t) => {
		const input = await fixture(t);
		input.doc.getRoot().getPackage('Bag')!.listComponents()[0].setHitTest('img');
		if (fault !== 'valid')
			mutateBag(input, (bytes) => {
				const hit = bagTable + bytes.readUInt32BE(bagSlot(3));
				t.is(bytes.readUInt16BE(hit), 1);
				t.is(bytes.readUInt32BE(hit + 2), 16);
				t.is(bytes[hit + 21], 1); // one opaque bit for the 2x2 source
				if (fault === 'absent') bytes.writeUInt32BE(0, bagSlot(3));
				if (fault === 'pixels') bytes[hit + 21] = 0;
				if (fault === 'scale') bytes[hit + 16] = 1;
				if (fault === 'width') bytes.writeInt32BE(2, hit + 12);
				if (fault === 'orphan') bytes.writeUInt16BE(0xfffe, hit + 6);
				if (fault === 'duplicate') {
					const extra = bytes.subarray(hit + 2, hit + 22);
					bytes.writeUInt16BE(2, hit);
					bytes.writeUInt32BE(bytes.readUInt32BE(bagSlot(4)) + extra.length, bagSlot(4));
					return Buffer.concat([bytes.subarray(0, hit + 22), extra, bytes.subarray(hit + 22)]);
				}
				return bytes;
			});
		const result = await (await input.publish()).verify();
		t.is(result.ok, fault === 'valid', result.failures.join(','));
		if (!result.ok) t.deepEqual(result.files, []);
	});
}

test('T3 P1-3: a valid mask from a different candidate is not an expected hit test', async (t) => {
	const donor = await fixture(t);
	donor.doc.getRoot().getPackage('Bag')!.listComponents()[0].setHitTest('img');
	await donor.publish();
	const data = await fs.readFile(donor.resource('Bag_fui.bytes'));
	const mask = data.subarray(bagTable + data.readUInt32BE(bagSlot(3)), bagTable + data.readUInt32BE(bagSlot(4)));
	const input = await fixture(t);
	mutateBag(input, (bytes) => {
		const strings = bagTable + bytes.readUInt32BE(bagSlot(4));
		t.is(bytes.readUInt32BE(bagSlot(3)), 0);
		bytes.writeUInt32BE(strings - bagTable, bagSlot(3));
		bytes.writeUInt32BE(strings - bagTable + mask.length, bagSlot(4));
		return Buffer.concat([bytes.subarray(0, strings), mask, bytes.subarray(strings)]);
	});
	const { verify } = await input.publish();
	const decoded = await new NodeIO().readBinary(input.resource('Bag_fui.bytes'), { strictReferences: true });
	t.truthy(decoded.getRoot().listPackages()[0].listImageResources()[0].getPixelHitTestData());
	const report = await verify();
	t.false(report.ok);
	t.deepEqual(report.files, []);
});

for (const index of [-2, 1, 123])
	test(`final strict display group ${index}`, async (t) => {
		const input = await fixture(t);
		(
			input.doc.getRoot().getPackage('Bag')!.listComponents()[0].listChildren()[0] as ReturnType<
				Document['createGTextField']
			>
		).setRotation(12.5);
		mutateBag(input, (bytes) => {
			const rotation = Buffer.alloc(4);
			rotation.writeFloatBE(12.5);
			const offset = uniqueBytes(t, bytes, rotation) + 4 + 5 + 2 + 2;
			t.is(bytes.readInt16BE(offset), -1);
			bytes.writeInt16BE(index, offset);
			return bytes;
		});
		const { verify } = await input.publish();
		const file = input.resource('Bag_fui.bytes');
		const io = new NodeIO();
		await io.readBinary(file);
		const report = await verify();
		t.false(report.ok);
		t.deepEqual(report.files, []);
		await t.throwsAsync(io.readBinary(file, { strictReferences: true }), {
			code: 'binary_format_error',
			message: /group/i,
		});
	});

test('final strict display group retains a valid group target', async (t) => {
	const input = await fixture(t);
	const panel = input.doc.getRoot().getPackage('Bag')!.listComponents()[0];
	panel.addChild(input.doc.createGGroup('group').setAdvanced(true).setId('layout'));
	(panel.listChildren()[0] as ReturnType<Document['createGTextField']>).setGroup('layout');
	const report = await (await input.publish()).verify();
	t.true(report.ok, report.failures.join(','));
});
test('final intentional clear: only flagged text, loader URLs and item arrays are empty', async (t) => {
	const input = await fixture(t);
	const { doc } = input;
	const pkg = doc.getRoot().getPackage('Bag')!;
	const panel = pkg.listComponents()[0];
	panel.addChild(doc.createGTextField('scratch').setId('tmp').setText('scratch text').setAutoClearText(true));
	panel.addChild(doc.createGLoader('loader').setId('ld').setUrl('ui://bag00001red').setClearOnPublish(true));
	panel.addChild(
		doc
			.createGList('list')
			.setId('ls')
			.setAutoClearItems(true)
			.setListItems([
				{
					title: 'entry',
					url: 'ui://bag00001panel',
					icon: null,
					name: null,
					selectedTitle: null,
					selectedIcon: null,
					level: 0,
					isFolder: null,
				},
			]),
	);
	pkg.addResource(
		doc.createComponent('Choice').setId('choice').setPath('/').setSize(4, 4).setExtensionType('ComboBox'),
	);
	panel.addChild(
		doc
			.createGComponent('combo')
			.setId('cb')
			.setSrc('choice')
			.setInstanceExtType('ComboBox')
			.setInstanceAutoClearItems(true)
			.setInstanceComboItems([{ title: 'entry', value: 'one', icon: null }]),
	);
	pkg.setGenCode(false);
	input.profile.outputs = input.profile.outputs.slice(0, 2);
	const { verify } = await input.publish();
	const output = await new NodeIO().readBinary(input.resource('Bag_fui.bytes'));
	const nodes = output
		.getRoot()
		.getPackage('Bag')!
		.listComponents()
		.find((c) => c.getId() === 'panel')!
		.listChildren();
	t.is((nodes[0] as ReturnType<Document['createGTextField']>).getText(), 'Hello');
	t.is((nodes[2] as ReturnType<Document['createGTextField']>).getText(), '');
	t.is((nodes[3] as ReturnType<Document['createGLoader']>).getUrl(), '');
	t.deepEqual((nodes[4] as ReturnType<Document['createGList']>).getListItems(), []);
	t.deepEqual((nodes[5] as ReturnType<Document['createGComponent']>).getInstanceComboItems(), []);
	const report = await verify();
	t.true(report.ok, report.failures.join(','));
});

test('final display alpha rejects the adjacent float32 with an authentic inventory', async (t) => {
	const input = await fixture(t);
	(
		input.doc.getRoot().getPackage('Bag')!.listComponents()[0].listChildren()[0] as ReturnType<
			Document['createGTextField']
		>
	).setAlpha(0.3);
	mutateBag(input, (bytes) => {
		const alpha = Buffer.alloc(4);
		alpha.writeFloatBE(0.3);
		bytes[uniqueBytes(t, bytes, alpha) + 3] ^= 1;
		return bytes;
	});
	const report = await (await input.publish()).verify();
	t.false(report.ok);
	t.deepEqual(report.files, []);
});

for (const scope of ['single', 'multiple', 'dangling', 'load-only dangling'])
	test(`final merged runtime IDs: local, foreign image and foreign base / ${scope}`, async (t) => {
		const input = await fixture(t);
		const { doc, profile, lease } = input;
		doc.getRoot()
			.setBranches(['en'])
			.setSettings({ publish: { path: 'ui', branchProcessing: 1 } });
		profile.branch = 'en';
		const bag = doc.getRoot().getPackage('Bag')!.setGenCode(false).setBranchNames(['en']);
		const other = doc.createPackage('Other').setId('other001').setBranchNames(['en']);
		const panel = bag.listComponents()[0];
		for (const branch of ['', 'en']) {
			bag.addResource(
				doc
					.createComponent('Local')
					.setId(branch ? 'localEN' : 'local')
					.setPath('/')
					.setBranch(branch)
					.setSize(4, 4)
					.setExported(true),
			);
			other.addResource(
				doc
					.createComponent('Card')
					.setId(branch ? 'cardEN' : 'card')
					.setPath('/')
					.setBranch(branch)
					.setSize(4, 4)
					.setExported(true),
			);
			const image = doc
				.createImageResource('Pic')
				.setId(branch ? 'picEN' : 'pic')
				.setFileName('Pic.png')
				.setPath('/')
				.setBranch(branch)
				.setWidth(2)
				.setHeight(2)
				.setExported(true);
			image.setSourceData(
				doc
					.createBuffer()
					.setURI('/Pic.png')
					.setData(
						await sharp({
							create: { width: 2, height: 2, channels: 4, background: branch ? 'green' : 'blue' },
						})
							.png()
							.toBuffer(),
					),
			);
			other.addResource(image);
		}
		panel.addChild(doc.createGComponent('localRef').setId('a').setSrc('localEN').setSize(4, 4));
		panel.addChild(
			doc.createGComponent('cardRef').setId('b').setSrc('card').setPackageId('other001').setSize(4, 4),
		);
		panel.addChild(doc.createGImage('imageRef').setId('c').setSrc('picEN').setPackageId('other001').setSize(2, 2));
		panel.addChild(doc.createGLoader('loader').setId('d').setUrl('ui://bag00001localEN'));
		profile.outputs = [
			{ role: 'resource', owner: 'package', template: '{package}_fui.bytes', required: true },
			{ role: 'atlas', owner: 'package', template: '{package}_atlas0.png', required: true },
		];
		const single = scope === 'single' || scope === 'load-only dangling';
		lease.changed = single ? ['bag00001/panel'] : ['*'];
		lease.allowFull = !single;
		if (lease.allowFull) lease.packages.push('Other');
		if (scope.endsWith('dangling'))
			mutateBag(input, (bytes) => {
				bytes[uniqueBytes(t, bytes, Buffer.from('pic'))]++;
				return bytes;
			});
		const { plan, verify } = await input.publish();
		t.deepEqual(plan.loadPackages, ['Bag', 'Other']);
		t.deepEqual(plan.publishPackages, single ? ['Bag'] : ['Bag', 'Other']);
		const report = await verify();
		t.is(report.ok, !scope.endsWith('dangling'), report.failures.join(','));
		if (report.ok) {
			const decoded = await new NodeIO().readBinary(input.resource('Bag_fui.bytes'));
			const children = decoded
				.getRoot()
				.getPackage('Bag')!
				.listComponents()
				.find((c) => c.getId() === 'panel')!
				.listChildren();
			t.deepEqual(
				children.slice(2, 5).map((n) => (n as ReturnType<Document['createGComponent']>).getSrc()),
				['local', 'card', 'pic'],
			);
			t.is((children[5] as ReturnType<Document['createGLoader']>).getUrl(), 'ui://bag00001local');
		} else {
			t.deepEqual(report.files, []);
			t.true(report.failures.includes('unresolved_reference'));
		}
	});

test('final bundled runtime IDs: canonical empty slots and retained nonempty index', async (t) => {
	const input = await fixture(t);
	const { doc, profile } = input;
	doc.getRoot().setBranches(['fr', 'en']);
	const pkg = doc.getRoot().getPackage('Bag')!.setGenCode(false).setBranchNames(['fr', 'en']);
	pkg.addResource(
		doc.createComponent('Panel').setPath('/').setBranch('en').setId('variant').setSize(5, 5).setExported(true),
	);
	profile.outputs = profile.outputs.slice(0, 2);
	const { verify } = await input.publish();
	const decoded = await new NodeIO().readBinary(input.resource('Bag_fui.bytes'));
	const bag = decoded.getRoot().getPackage('Bag')!;
	t.deepEqual(bag.getResourceById('red')!.getBranchItemIds(), []);
	t.deepEqual(bag.getResourceById('panel')!.getBranchItemIds(), ['', 'variant']);
	const report = await verify();
	t.true(report.ok, report.failures.join(','));
});

const smokeScript = new URL('../../../scripts/consumer/official-smoke.mjs', import.meta.url).href;
for (const fault of ['denied', 'revoked', 'replaced'])
	windows(`final offline smoke guard / ${fault}`, async (t) => {
		const { officialSmoke } = await import(smokeScript);
		const input = await simulated(t, 'good');
		const { lease, sandbox } = input;
		const plan = await input.prepare();
		let authorized = fault !== 'denied',
			acquired = 0,
			spawns = 0,
			checks = 0;
		const host = {
			authorized() {
				t.is(this, host);
				checks++;
				return authorized;
			},
			async acquire() {
				acquired++;
				return lease;
			},
		};
		lease.verify = async () => {
			if (fault === 'replaced') host.authorized = () => true;
			else authorized = false;
			return true;
		};
		const spawn = lease.official!.spawn;
		lease.official!.spawn = (...args) => {
			spawns++;
			return spawn(...args);
		};
		const grant = {
			authorized: true,
			privateEvidenceOutsideProject: true,
			suites: ['public'],
			protectedDigest: () => hash('test'),
			archive: () => true,
			prepare: () => ({ host, plan, sandbox }),
		};
		const failure = await t.throwsAsync(officialSmoke(['--profile', 'synthetic'], { authorize: () => grant }));
		t.is(spawns, 0);
		t.true(checks > 0);
		t.is(acquired, fault === 'denied' ? 0 : 1);
		t.regex(failure.message, /workflow authorization unavailable/);
	});

windows(
	'final offline smoke evidence: generic errors and shared-only mismatches cannot identify the faults',
	async (t) => {
		const { checkTrial } = await import(smokeScript);
		for (const fault of ['shared', 'template', 'binder-only', 'generic', 'unknown']) {
			const missing = fault === 'generic' || fault === 'unknown';
			const records = missing
				? [{ type: 'error' as const, ...(fault === 'unknown' ? { reason: 'unknown-package' as const } : {}) }]
				: events;
			const input = await simulated(t, missing ? 'unknown' : fault, records);
			const { plan, run, inspect } = await input.publish();
			const facts = await inspect();
			const report = verifyOutput(plan, run, facts);
			t.false(report.ok);
			t.deepEqual(report.files, []);
			const check = () => checkTrial(missing ? 'unknown-package' : 'missing-template', plan, run, facts, report);
			if (fault === 'shared' || fault === 'generic') t.throws(check);
			else t.notThrows(check);
			if (fault === 'unknown')
				t.throws(() => checkTrial('unknown-package', plan, { ...run, files: [{}] }, facts, report));
			if (!missing) t.true(report.failures.includes('code_contract'));
			if (fault === 'binder-only') t.true(report.failures.includes('code_contract:binder:Bag/BagBinder.cs'));
		}
	},
);

for (const mode of ['editor selection', 'specific home', 'color filter', 'changed filter', 'changed action'])
	test(`final runtime projection: ${mode}`, async (t) => {
		const input = await fixture(t);
		const { doc } = input;
		const panel = doc.getRoot().getPackage('Bag')!.listComponents()[0];
		const controller = doc.createController('tabs').setAlias('editor name').setExported(true);
		controller.addPage(doc.createControllerPage('First').setId('one').setRemark('editor note'));
		controller.addPage(doc.createControllerPage('Second').setId('two'));
		if (mode === 'editor selection') controller.setSelectedIndex(1);
		if (mode === 'specific home') controller.setHomePageType('specific').setHomePage('two');
		if (mode.endsWith('filter')) panel.listChildren()[0].setFilter('color').setFilterData('0.3,0,0,0');
		controller.addAction(
			doc
				.createControllerAction('start')
				.setFromPage(['one'])
				.setToPage(['two'])
				.setTransitionName('show')
				.setDelay(0.7),
		);
		panel.addController(controller);
		if (mode.startsWith('changed'))
			mutateBag(input, (bytes) => {
				const value = Buffer.alloc(4);
				value.writeFloatBE(mode === 'changed action' ? 0.7 : 0.3);
				bytes[uniqueBytes(t, bytes, value) + 3] ^= 1;
				return bytes;
			});
		const { verify } = await input.publish();
		const decoded = await new NodeIO().readBinary(input.resource('Bag_fui.bytes'));
		const runtime = decoded.getRoot().getPackage('Bag')!.listComponents()[0].listControllers()[0];
		t.is(runtime.getSelectedIndex(), mode === 'specific home' ? 1 : 0);
		const report = await verify();
		t.is(report.ok, !mode.startsWith('changed'), report.failures.join(','));
	});
