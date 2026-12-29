import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { Document, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { liftDocumentToUamProject } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import { planPublish, publish, type PublishProfile } from '../src/index.js';
import { runPublisher, type PublisherHost, type PublisherLease, type PublishSandbox } from '../src/node.js';

function hash(data: Uint8Array | string) {
	return createHash('sha256').update(data).digest('hex');
}

// Independent P2 Draft framing: sorted depth-first, including directories and raw file digests.
async function draftDigest(root: string, baseline: string) {
	const files: string[][] = [];
	async function visit(folder: string) {
		for (const name of (await fs.readdir(path.join(root, folder))).sort()) {
			const relative = path.posix.join(folder, name);
			const file = path.join(root, relative);
			if ((await fs.stat(file)).isDirectory()) {
				files.push([relative, 'directory']);
				await visit(relative);
			} else files.push([relative, hash(await fs.readFile(file))]);
		}
	}
	await visit('');
	return hash(JSON.stringify({ baseline, files }));
}

async function fixture(t: ExecutionContext, publisher: PublishProfile['publisher'] = 'native', full = false) {
	const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui publisher-')));
	t.teardown(() => fs.rm(temp, { recursive: true, force: true }));
	const source = path.join(temp, 'source');
	await fs.mkdir(source);
	const project = path.join(temp, 'private', 'project');
	const doc = new Document();
	doc.getRoot()
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setProjectId('example')
		.setSettings({ publish: { path: 'build/ui', codeGeneration: { codePath: 'build/code' } } });
	for (const name of ['Bag', 'Other', 'GameSetting']) {
		const pkg = doc.createPackage(name).setId(name.padEnd(8, '0').slice(0, 8));
		const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(16, 16).setExported(true);
		pkg.addResource(panel);
	}
	const io = new NodeIO();
	const profile: PublishProfile = {
		publisher,
		target: 'Unity',
		branch: '',
		preview: 'none',
		requiredPlugins: [],
		outputs: [{ role: 'resource', owner: 'package', required: true, template: '{package}_fui.bytes' }],
	};
	const baseline = hash('saved baseline');
	const sandbox: PublishSandbox = {
		projectPath: path.join(project, 'Game.fairy'),
		resourceRoot: path.join(project, 'build/ui'),
		codeRoot: path.join(project, 'build/code'),
		logPath: path.join(temp, 'private', 'publish.log'),
		digest: '',
	};
	const changed = full ? ['*'] : ['GameSetting', 'Bag'];
	const calls = { hooks: 0, official: 0, drains: [] as boolean[], releases: 0 };
	let child: ChildProcess | undefined;
	let script = `const args=process.argv.slice(1); require('node:fs').writeFileSync(args[args.indexOf('-logFile')+1],JSON.stringify(args),{flag:'wx'})`;
	// A test double for a private host. Never dispatch an editor or load a project module.
	const lease: PublisherLease = {
		profile,
		baseline,
		sandbox,
		changed,
		packages: ['Bag', 'GameSetting', 'Other'],
		allowFull: full,
		plugins: [],
		timeoutMs: 5000,
		async verify() {
			return true;
		},
		async drain(cancel) {
			calls.drains.push(cancel);
			if (child && child.exitCode === null && child.signalCode === null) {
				const done = new Promise((resolve) => child!.once('close', resolve));
				child.kill('SIGKILL');
				await done;
			}
			return true;
		},
		async release() {
			calls.releases++;
		},
	};
	if (publisher === 'official')
		lease.official = {
			executable: await fs.realpath(process.execPath),
			version: '6.1.4',
			licensed: true,
			spawn(executable, args, options) {
				t.is(executable, lease.official!.executable);
				t.is(options.shell, false);
				t.is(options.cwd, project);
				calls.official++;
				child = spawn(executable, ['-e', script, '--', ...args], { ...options, env: {}, stdio: 'ignore' });
				return child;
			},
		};
	const host: PublisherHost = {
		async acquire() {
			return lease;
		},
	};
	async function prepare() {
		await io.writeProject(doc, path.join(source, 'Game.fairy'));
		await fs.cp(source, project, { recursive: true });
		sandbox.digest = await draftDigest(source, baseline);
		await fs.mkdir(sandbox.resourceRoot, { recursive: true });
		await fs.mkdir(sandbox.codeRoot, { recursive: true });
		const saved = await io.readProject(sandbox.projectPath);
		const plan = planPublish(liftDocumentToUamProject(saved), changed, profile);
		t.deepEqual(plan.blockers, []);
		return { plan, run: () => runPublisher(plan, structuredClone(sandbox), host) };
	}
	return {
		prepare,
		doc,
		source,
		project,
		lease,
		sandbox,
		host,
		calls,
		profile,
		hang() {
			script = 'setInterval(()=>{},5000)';
		},
	};
}

const windows = process.platform === 'win32' ? test : test.skip;
windows('official uses explicit packages', async (t) => {
	for (const full of [false, true]) {
		const { prepare, calls, sandbox } = await fixture(t, 'official', full);
		const { run } = await prepare();
		const result = await run();
		const raw = await fs.readFile(sandbox.logPath, 'utf8');
		const args: string[] = JSON.parse(raw);
		t.deepEqual(args.slice(0, 2), ['-batchmode', '-nographics']);
		t.deepEqual(args.slice(2, 6), ['-p', sandbox.projectPath, '-logFile', sandbox.logPath]);
		if (full) t.is(args.length, 6);
		else t.deepEqual(args.slice(6), ['-b', 'Bag,GameSetting']);
		t.deepEqual(result, {
			publisher: 'official',
			digest: sandbox.digest,
			exitCode: 0,
			timedOut: false,
			files: [],
			events: [],
			log: { path: sandbox.logPath, digest: hash(raw) },
		});
		t.deepEqual(calls, { hooks: 0, official: 1, drains: [false], releases: 1 });
	}
});

windows('official timeout cancels and drains only the current job; never falls back', async (t) => {
	const { prepare, lease, hang, calls, sandbox } = await fixture(t, 'official');
	hang();
	lease.timeoutMs = 80;
	await t.throwsAsync((await prepare()).run, { message: /timed out/ });
	t.deepEqual(calls, { hooks: 0, official: 1, drains: [true], releases: 1 });
	t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
});

test.serial('missing installation, license, wrong version or official branch cannot fall back', async (t) => {
	const native = mock.method(Document.prototype, 'transform');
	t.teardown(() => native.mock.restore());
	for (const failure of ['missing', 'license', 'version', 'branch', 'plugin', 'path']) {
		const { prepare, lease, calls, sandbox } = await fixture(t, 'official');
		const { plan, run } = await prepare();
		if (failure === 'missing')
			lease.official!.executable = path.join(path.dirname(path.dirname(sandbox.logPath)), 'missing.exe');
		if (failure === 'license') lease.official!.licensed = false;
		if (failure === 'version') lease.official!.version = 'unknown';
		if (failure === 'branch') plan.profile.branch = lease.profile.branch = 'dev';
		if (failure === 'plugin') plan.profile.requiredPlugins = lease.profile.requiredPlugins = ['missing'];
		if (failure === 'path') sandbox.logPath = path.join(sandbox.resourceRoot, 'unsafe.log');
		await t.throwsAsync(run);
		t.is(calls.official, 0);
		t.is(native.mock.callCount(), 0);
		t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
	}
});

test('native publishes only selected binaries and generated code in the copy, bound to the P2 digest', async (t) => {
	const { prepare, doc, profile, source, sandbox, calls } = await fixture(t);
	doc.getRoot().getPackage('Bag')!.setGenCode(true);
	profile.outputs.push({
		role: 'binder',
		owner: 'package',
		required: true,
		template: 'Bag/BagBinder.cs',
		packages: ['Bag'],
	});
	const { run } = await prepare();
	const result = await run();
	t.is(result.publisher, 'native');
	t.is(result.digest, sandbox.digest);
	t.is(result.exitCode, 0);
	t.false(result.timedOut);
	t.deepEqual(result.events, [
		{ package: 'Bag', type: 'binary-written' },
		{ package: 'GameSetting', type: 'binary-written' },
	]);
	t.deepEqual(result.files.map((f) => `${f.root}/${f.path}`).sort(), [
		'code/Bag/BagBinder.cs',
		'resource/Bag_fui.bytes',
		'resource/GameSetting_fui.bytes',
	]);
	for (const file of result.files) {
		const output = path.join(file.root === 'code' ? sandbox.codeRoot : sandbox.resourceRoot, file.path);
		t.is(file.digest, hash(await fs.readFile(output)));
		if (file.root === 'resource')
			t.is(
				(await new NodeIO().readBinary(output)).getRoot().listPackages()[0].getName(),
				file.path.split('_')[0],
			);
	}
	t.is(await draftDigest(source, hash('saved baseline')), sandbox.digest);
	t.deepEqual(calls.drains, [false]);
	t.is(calls.releases, 1);
});

test('advisory data, unavailable containment, changed grants and forged plans are not launch authority', async (t) => {
	for (const mode of [
		'advisory',
		'inactive',
		'revoked',
		'swapped',
		'wrong-changes',
		'unknown',
		'blocked',
		'none',
		'empty',
		'scope',
		'full',
		'grant',
		'outputs',
		'profile',
		'digest',
		'candidate',
		'path',
	]) {
		const { prepare, lease, host, calls, sandbox } = await fixture(t, 'native', mode === 'full');
		const { plan, run } = await prepare();
		switch (mode) {
			case 'advisory':
				Object.assign(host, { acquire: undefined, isolation: { project: true, outputs: true } });
				break;
			case 'inactive':
				lease.verify = async () => false;
				break;
			case 'revoked': {
				let checks = 0;
				lease.verify = async () => ++checks === 1;
				break;
			}
			case 'swapped': {
				let checks = 0;
				lease.verify = async () => {
					if (++checks === 2) await fs.appendFile(sandbox.projectPath, ' ');
					return true;
				};
				break;
			}
			case 'wrong-changes':
				lease.changed = ['Bag'];
				break;
			case 'blocked':
				plan.blockers.push({ code: 'blocked', target: 'input', next: 'stop', candidates: [] });
				break;
			case 'none':
			case 'unknown':
				plan.scope = mode;
				break;
			case 'empty':
				plan.publishPackages = [];
				break;
			case 'scope':
				plan.scope = 'full';
				lease.allowFull = true;
				break;
			case 'full':
				lease.allowFull = false;
				break;
			case 'grant':
				lease.packages = ['Bag'];
				break;
			case 'outputs':
				plan.outputs.pop();
				break;
			case 'profile':
				plan.profile.publisher = 'official';
				break;
			case 'digest':
				sandbox.digest = hash('forged');
				break;
			case 'candidate':
				await fs.appendFile(sandbox.projectPath, ' ');
				break;
			case 'path':
				lease.sandbox = {
					...sandbox,
					projectPath: path.join(path.dirname(sandbox.logPath), 'different.fairy'),
				};
				break;
		}
		await t.throwsAsync(run, undefined, mode);
		t.deepEqual(await fs.readdir(sandbox.resourceRoot), [], mode);
		t.is(calls.official, 0);
	}
});

test('refuses pre-existing outputs or logs, shared paths, links and escaping settings before dispatch', async (t) => {
	for (const mode of [
		'dirty',
		'log',
		'shared',
		'traversal',
		'link',
		'hardlink',
		'plugins',
		'global',
		'package',
		'code',
		'branch',
	]) {
		const { prepare, doc, sandbox, project, source } = await fixture(t);
		const pkg = doc.getRoot().getPackage('Other')!;
		if (mode === 'package') pkg.setPublishPath('ungranted');
		if (mode === 'code') pkg.setCodePath('ungranted');
		if (mode === 'branch') pkg.setPublishBranchPath('ungranted');
		if (mode === 'global') doc.getRoot().setSettings({ publish: { path: '../outside' } });
		const { run } = await prepare();
		if (mode === 'dirty') await fs.mkdir(path.join(sandbox.resourceRoot, 'empty'));
		if (mode === 'log') await fs.writeFile(sandbox.logPath, 'prior');
		if (mode === 'shared') sandbox.codeRoot = sandbox.resourceRoot;
		if (mode === 'traversal') sandbox.resourceRoot = project + path.sep + '..' + path.sep + 'outside';
		if (mode === 'plugins') await fs.mkdir(path.join(project, 'plugins'));
		if (mode === 'link') {
			await fs.rm(sandbox.codeRoot, { recursive: true });
			await fs.symlink(source, sandbox.codeRoot, 'junction');
		}
		if (mode === 'hardlink') {
			await fs.unlink(sandbox.projectPath);
			await fs.link(path.join(source, 'Game.fairy'), sandbox.projectPath);
		}
		await t.throwsAsync(run, undefined, mode);
		t.is(await draftDigest(source, hash('saved baseline')), sandbox.digest);
	}
});

test('only approved native hooks run; missing or extra modules, wrong protocol and hook failures abort', async (t) => {
	for (const mode of [
		'ok',
		'missing',
		'extra',
		'wrong',
		'warn',
		'dependency',
		'drift',
		'side-effect',
		'undeclared',
		'undrained',
		'timeout',
	]) {
		const { prepare, profile, lease, calls, project, sandbox } = await fixture(t);
		profile.requiredPlugins = ['probe'];
		lease.plugins = [
			{
				name: 'probe',
				allowed: true,
				publisher: 'native',
				dependencies: [],
				hooks: {
					async onPublishStart() {
						calls.hooks++;
						if (mode === 'warn') throw new Error('hook failure');
						if (mode === 'drift') await fs.appendFile(sandbox.projectPath, ' ');
						if (mode === 'side-effect') await fs.writeFile(path.join(project, 'unexpected'), '');
						if (mode === 'undeclared') await fs.writeFile(path.join(sandbox.codeRoot, 'unexpected.cs'), '');
						if (mode === 'timeout') await new Promise((resolve) => setTimeout(resolve, 400));
					},
				},
			},
		];
		if (mode === 'missing') delete lease.plugins[0].hooks;
		if (mode === 'extra') lease.plugins.push({ ...lease.plugins[0], name: 'extra' });
		if (mode === 'wrong') lease.plugins[0].publisher = 'official';
		if (mode === 'dependency') lease.plugins[0].dependencies.push('missing');
		if (mode === 'undrained') lease.drain = async () => false;
		if (mode === 'timeout') lease.timeoutMs = 250;
		const { run } = await prepare();
		if (mode === 'ok') t.is((await run()).files.length, 2);
		else await t.throwsAsync(run, undefined, mode);
		t.is(calls.hooks, ['missing', 'extra', 'wrong', 'dependency'].includes(mode) ? 0 : 1, mode);
		if (mode === 'timeout') {
			t.deepEqual(calls.drains, [true]);
			t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
		}
		t.is(calls.releases, 1);
	}
});

windows('official license revocation during lease verification prevents dispatch', async (t) => {
	const { prepare, lease, calls } = await fixture(t, 'official');
	const { run } = await prepare();
	lease.verify = async () => {
		lease.official!.licensed = false;
		return true;
	};
	await t.throwsAsync(run);
	t.is(calls.official, 0);
});

test('native binary events are not derived from log messages and cannot be replayed', async (t) => {
	const { prepare, lease, profile, calls } = await fixture(t);
	profile.requiredPlugins = ['probe'];
	lease.plugins = [
		{
			name: 'probe',
			publisher: 'native',
			allowed: true,
			dependencies: ['helper'],
			hooks: {
				onPublishStart(doc) {
					doc.getLogger().info('publish: Written Other_fui.bytes');
				},
				onPublishEnd(_doc, options) {
					t.deepEqual(Object.getOwnPropertySymbols(options), []);
				},
			},
		},
		{ name: 'helper', publisher: 'native', allowed: true, dependencies: [] },
	];
	const { run } = await prepare();
	t.deepEqual(
		(await run()).events.map((event) => event.package),
		['Bag', 'GameSetting'],
	);
	await t.throwsAsync(run, { message: /fresh isolation lease/ });
	t.is(calls.releases, 1);
});

test('native start hooks cannot narrow a selection or replace a configured output', async (t) => {
	for (const mode of ['scope', 'code']) {
		const { prepare, lease, profile, sandbox } = await fixture(t);
		profile.requiredPlugins = ['probe'];
		lease.plugins = [
			{
				name: 'probe',
				publisher: 'native',
				allowed: true,
				dependencies: [],
				hooks: {
					onPublishStart(doc, options) {
						if (mode === 'scope') options.packages = ['Bag'];
						else doc.getRoot().getPackage('Bag')!.setCodePath('ungranted');
					},
				},
			},
		];
		const { run } = await prepare();
		await t.throwsAsync(run, undefined, mode);
		t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
	}
});

test('internal native observer sees completed binary writes only, not failed or layout-only transforms', async (t) => {
	const { onPackageWritten } = await import('../src/publish/options.js');
	const document = new Document();
	document.createPackage('Bag').setId('bag00001');
	const events: string[] = [];
	const options = {
		output: 'out',
		[onPackageWritten]: (name: string) => events.push(name),
		fs: {
			join: path.join,
			async mkdir() {},
			async writeFileRaw() {
				throw new Error('write failed');
			},
		},
	};
	await t.throwsAsync(document.transform(publish(options)), { message: /write failed/ });
	await document.transform(publish({ ...options, output: undefined, fs: undefined }));
	t.deepEqual(events, []);
	await document.transform(
		publish({
			...options,
			fs: {
				...options.fs,
				async writeFileRaw() {
					events.push('write');
				},
			},
		}),
	);
	t.deepEqual(events, ['write', 'Bag']);
});

for (const hook of ['genCode', 'onPublishEnd'] as const) {
	test(`T2 P1-1: cancellation during ${hook} stops following hooks and staging promotion`, async (t) => {
		const { prepare, profile, lease, sandbox, calls } = await fixture(t);
		const invoked: string[] = [];
		let resume: () => void;
		const cancelled = new Promise<void>((resolve) => {
			resume = resolve;
		});
		lease.timeoutMs = 400;
		lease.drain = async (cancel) => {
			calls.drains.push(cancel);
			resume();
			return true;
		};
		profile.requiredPlugins = ['first', 'second'];
		lease.plugins = profile.requiredPlugins.map((name) => ({
			name,
			publisher: 'native',
			allowed: true,
			dependencies: [],
			hooks: {
				async [hook]() {
					invoked.push(name);
					if (name === 'first') await cancelled;
				},
			},
		}));
		const { run } = await prepare();
		await t.throwsAsync(run, { message: /timed out/ });
		t.deepEqual({ invoked, outputs: await fs.readdir(sandbox.resourceRoot) }, { invoked: ['first'], outputs: [] });
		t.deepEqual((await fs.readdir(path.dirname(sandbox.resourceRoot))).sort(), ['code', 'ui']);
		t.deepEqual(calls.drains, [true]);
		t.is(calls.releases, 1);
	});
}

test('T2 P1-1: staging cancellation restores the previous directory and removes only its own scratch', async (t) => {
	const { publishNode, beforePromotion } = await import('../src/adapters/node/publish.js');
	for (const stage of ['new', 'before-backup', 'after-backup']) {
		const { doc, sandbox } = await fixture(t);
		const output = sandbox.resourceRoot;
		const parent = path.dirname(output);
		await fs.mkdir(parent, { recursive: true });
		if (stage !== 'new') {
			await fs.mkdir(output);
			await fs.writeFile(path.join(output, 'original'), 'preserve');
		}
		let checks = 0;
		const options = {
			document: doc,
			output,
			plugins: [],
			[beforePromotion]() {
				if (++checks === (stage === 'after-backup' ? 2 : 1)) throw new Error('cancelled');
			},
		};
		await t.throwsAsync(publishNode(options), { message: /cancelled/ });
		t.deepEqual(await fs.readdir(parent), stage === 'new' ? [] : ['ui']);
		if (stage !== 'new') {
			t.deepEqual(await fs.readdir(output), ['original']);
			t.is(await fs.readFile(path.join(output, 'original'), 'utf8'), 'preserve');
		}
	}
});

test.serial(
	'T2 P1-2: resource-only publication rejects a mandatory genCode-only plugin when generation is disabled',
	async (t) => {
		const native = mock.method(Document.prototype, 'transform');
		t.teardown(() => native.mock.restore());
		for (const mode of ['enabled', 'mixed', 'disabled']) {
			const { doc, prepare, lease, profile, sandbox } = await fixture(t);
			doc.getRoot().setSettings({
				publish: { path: 'build/ui', codeGeneration: { allowGenCode: mode === 'enabled' } },
			});
			const invoked: string[] = [];
			profile.requiredPlugins = ['required'];
			lease.plugins = [
				{
					name: 'required',
					publisher: 'native',
					allowed: true,
					dependencies: [],
					hooks: {
						genCode() {
							invoked.push('code');
						},
						onPublishEnd:
							mode === 'mixed'
								? () => {
										invoked.push('end');
									}
								: undefined,
					},
				},
			];
			const { run } = await prepare();
			native.mock.resetCalls();
			if (mode === 'disabled') {
				await t.throwsAsync(run, { message: /executable native hook/ });
				t.is(native.mock.callCount(), 0);
				t.deepEqual(await fs.readdir(sandbox.resourceRoot), []);
				t.deepEqual(invoked, []);
			} else {
				t.is((await run()).files.length, 2);
				t.deepEqual(invoked, [mode === 'enabled' ? 'code' : 'end']);
			}
		}
	},
);
