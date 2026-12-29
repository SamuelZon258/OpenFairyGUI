import { authorFixture, edit } from './authoring-host.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { Document, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { liftDocumentToUamProject } from '@openfairygui/core/uam';
import { planPublish, type PublishProfile } from '@openfairygui/functions';
import {
	inspectOutput,
	runPublisher,
	verifyOutput,
	type ExpectedCode,
	type PublisherLease,
} from '@openfairygui/functions/node';
import test, { type ExecutionContext } from 'ava';
import {
	commitChanges,
	CommitInterruptedError,
	CommitOutcomeError,
	pendingCommit,
	planCommit,
	prepareOwnership,
	recover,
	stageAuthoring,
	runAuthoring,
	runSavedPublish,
	type CommitHost,
} from '../src/node.js';

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const xml = 'assets/Bag/Panel.xml';
const binary = 'ui/Bag_fui.bytes';
const code = 'code/Bag/UI_Panel.cs';
const binder = 'code/Bag/BagBinder.cs';

async function snapshot(root: string) {
	const files: Record<string, string> = {};
	async function visit(dir: string) {
		for (const name of (await fs.readdir(path.join(root, dir))).sort()) {
			const key = path.posix.join(dir, name);
			const file = path.join(root, key);
			if ((await fs.lstat(file)).isDirectory()) {
				files[key] = 'directory';
				await visit(key);
			} else files[key] = hash(await fs.readFile(file));
		}
	}
	await visit('');
	return files;
}

const oldBinder = 'Bag/OldBinder.cs';
// An inline test generator with an optional package file only in the unedited job.
function optionalBinder(lease: PublisherLease, unedited: boolean) {
	const url = 'ui://bag00001panel';
	const contract: ExpectedCode[] = [
		{
			path: 'Bag/UI_Panel.cs',
			role: 'code',
			package: 'Bag',
			text: 'class Panel { string URL = "ui://bag00001panel"; }\n',
			declaration: 'class Panel',
			url,
			members: [],
		},
		{
			path: 'Bag/BagBinder.cs',
			role: 'binder',
			package: 'Bag',
			text: 'class BagBinder { void Bind(){ Register(Panel.URL); } }\n',
			declaration: 'class BagBinder',
			registrations: [{ url, statement: 'Register(Panel.URL)' }],
		},
	];
	if (unedited)
		contract.push({
			path: oldBinder,
			role: 'binder',
			package: 'Bag',
			text: 'class OldBinder\n{\n}\n',
			declaration: 'class OldBinder',
			registrations: [],
		});
	lease.inspection!.expectedCode = () => contract;
	lease.plugins = [
		{
			name: 'fixture',
			publisher: 'native',
			allowed: true,
			dependencies: [],
			hooks: {
				async genCode() {
					await fs.mkdir(path.join(lease.sandbox.codeRoot, 'Bag'));
					for (const entry of contract)
						await fs.writeFile(path.join(lease.sandbox.codeRoot, entry.path), entry.text);
				},
			},
		},
	];
}
async function fixture(t: ExecutionContext, legacy = false) {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-journal-')));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const live = path.join(base, 'saved');
	const file = (name: string) => path.join(live, name);
	const fairy = file('Game.fairy');
	const io = new NodeIO();
	const doc = new Document();
	doc.getRoot()
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setProjectId('example')
		.setSettings({ common: {}, adaptation: {}, publish: { path: 'ui', codeGeneration: { codePath: 'code' } } });
	const pkg = doc.createPackage('Bag').setId('bag00001').setGenCode(true);
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(32, 16).setExported(true);
	pkg.addResource(panel);
	panel.addChild(doc.createGTextField('title').setId('txt').setText('Hello').setSize(32, 16));
	await fs.mkdir(live);
	await io.writeProject(doc, fairy);
	const profile: PublishProfile = {
		publisher: 'native',
		target: 'Unity',
		branch: '',
		preview: 'none',
		requiredPlugins: [],
		outputs: [
			{ role: 'resource', owner: 'package', template: 'Bag_fui.bytes', required: true },
			{ role: 'code', owner: 'package', template: 'Bag/{component}.cs', required: true },
			{ role: 'binder', owner: 'package', template: 'Bag/BagBinder.cs', required: true },
		],
	};
	if (legacy) {
		profile.requiredPlugins = ['fixture'];
		profile.outputs[1].template = 'Bag/UI_Panel.cs';
		profile.outputs.push({ role: 'binder', owner: 'package', template: oldBinder, required: false });
	}
	const profilePath = file('openfairygui.json');
	await fs.writeFile(profilePath, JSON.stringify(profile));
	let exclusive = true;
	const host: CommitHost = {
		author: { allowedProjectRoots: [live], permissionId: 'test', privateRoot: path.join(base, 'drafts') },
		publish: {
			projectPath: fairy,
			projectRoot: live,
			profilePath,
			permissionId: 'test',
			publisher: 'native',
			target: 'Unity',
			branch: '',
			plugins: [],
			allowFull: false,
			packages: ['Bag'],
			outputRoots: { resource: file('ui'), code: file('code') },
			isolation: { project: true, outputs: true, globalPlugins: true, delayedWrites: true },
		},
		profileDigest: hash(JSON.stringify(profile)),
		toolchainId: 'pinned-native',
		journalRoot: path.join(base, 'journal'),
		async acquireExclusive() {
			return { current: () => exclusive, async release() {} };
		},
	};
	if (legacy) host.publish.plugins = [{ name: 'fixture', publisher: 'native', allowed: true, dependencies: [] }];
	await fs.mkdir(host.journalRoot, { mode: 0o700 });
	async function stage(name: string) {
		const draft = await stageAuthoring(
			fairy,
			{
				mode: 'draft',
				component: 'Bag/Panel',
				patch: [{ kind: 'insert', target: 'title', child: { kind: 'text', name } }],
			},
			host.author,
		);
		assert('id' in draft, JSON.stringify(draft));
		return draft;
	}
	const draft = await stage('count');
	async function publish(source: string, baseline = draft.baseline, toolchainId = host.toolchainId) {
		const job = await fs.mkdtemp(path.join(base, 'job-'));
		const dir = path.join(job, 'project');
		await fs.mkdir(dir);
		for (const entry of ['Game.fairy', 'settings', 'assets'])
			await fs.cp(path.join(source, entry), path.join(dir, entry), { recursive: true });
		const files = Object.entries(await snapshot(dir));
		const sandbox = {
			projectPath: path.join(dir, 'Game.fairy'),
			codeRoot: path.join(dir, 'code'),
			resourceRoot: path.join(dir, 'ui'),
			logPath: path.join(job, 'run.log'),
			digest: hash(JSON.stringify({ baseline, files })),
		};
		await fs.mkdir(sandbox.codeRoot);
		await fs.mkdir(sandbox.resourceRoot);
		const lease: PublisherLease = {
			sandbox,
			baseline,
			toolchainId,
			profile,
			changed: ['Bag'],
			packages: ['Bag'],
			allowFull: false,
			plugins: [],
			timeoutMs: 8000,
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
		if (legacy) optionalBinder(lease, source === live);
		const plan = planPublish(
			liftDocumentToUamProject(await io.readProject(sandbox.projectPath)),
			lease.changed,
			profile,
		);
		t.deepEqual(plan.blockers, []);
		const run = await runPublisher(plan, sandbox, {
			async acquire() {
				return lease;
			},
		});
		const verified = verifyOutput(plan, run, await inspectOutput(plan, run));
		t.true(verified.ok, verified.failures.join(','));
		return { plan, verified, dir, lease };
	}
	const baseline = await publish(live);
	const candidate = await publish(path.dirname(draft.projectPath));
	t.is(candidate.verified.digest, draft.digest);
	await fs.mkdir(file('code/Bag'), { recursive: true });
	await fs.mkdir(file('ui'));
	for (const name of [binary, code, binder]) await fs.copyFile(path.join(baseline.dir, name), file(name));
	const read = (name: string) => fs.readFile(file(name), 'utf8');
	await fs.writeFile(file(code), (await read(code)).replace(/\r?\n/g, '\r\n'));
	const protectedNames = [
		'ui/Bag.meta',
		'ui/Other.bytes',
		'code/Bag/Game.asmdef',
		'code/Bag/Behavior.cs',
		'code/Bag/Theme.mat',
	];
	for (const name of protectedNames) await fs.writeFile(file(name), 'preserve');
	const protectedFiles = () => Promise.all(protectedNames.map(read));
	async function plan() {
		return planCommit(draft, candidate.verified, await prepareOwnership(draft, candidate, host, baseline));
	}
	return {
		live,
		host,
		file,
		read,
		plan,
		draft,
		baseline,
		candidate,
		protectedFiles,
		stage,
		publish,
		exclusive(value: boolean) {
			exclusive = value;
		},
	};
}

test.serial(
	'adopt baseline only: conflicts include even a manual file matching the candidate; preserve CRLF and extensions',
	async (t) => {
		const f = await fixture(t);
		const { live, host, file, read, plan } = f;
		const protectedBefore = await f.protectedFiles();
		const original = await read(code);
		await fs.copyFile(path.join(f.candidate.dir, code), file(code));
		await fs.writeFile(file(binary), 'manual');
		const before = await snapshot(live);
		const blocked = await plan();
		t.deepEqual(blocked.blockers.map((b) => b.target).sort(), ['code/Bag/UI_Panel.cs', 'resource/Bag_fui.bytes']);
		await t.throwsAsync(commitChanges(blocked, host));
		t.deepEqual(await snapshot(live), before);
		await fs.writeFile(file(code), original);
		await fs.copyFile(path.join(f.baseline.dir, binary), file(binary));
		const changes = await plan();
		t.deepEqual(changes.blockers, []);
		await commitChanges(changes, host);
		t.true((await read(code)).includes('m_count'));
		t.false(/(^|[^\r])\n/.test(await read(code)));
		const protectedAfter = await f.protectedFiles();
		t.deepEqual(protectedAfter, protectedBefore);
	},
);

async function interrupt(t: ExecutionContext, f: Awaited<ReturnType<typeof fixture>>, crash = true) {
	const changes = await f.plan();
	const rename = fs.rename;
	const hook = mock.method(fs, 'rename', async (from: string, to: string) => {
		if (!crash && to === f.file(code)) throw new Error('injected IO failure');
		await rename(from, to);
		if (crash && to === f.file(binary)) f.exclusive(false);
	});
	try {
		return await t.throwsAsync(commitChanges(changes, f.host));
	} finally {
		hook.mock.restore();
	}
}

test.serial(
	'interrupted commit: restart after resource rename before code, pending blocks competitors, rollback restores exact tree',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const other = await f.plan();
		const error = await interrupt(t, f);
		assert(error && 'id' in error && typeof error.id === 'string');
		const half = await snapshot(f.live);
		t.not(half[binary], before[binary]);
		t.is(half[code], before[code]);
		f.exclusive(true);
		const fresh = { ...f.host };
		t.is(await pendingCommit(fresh), error.id);
		await t.throwsAsync(commitChanges(other, f.host), { message: /Recovery required/ });
		await recover(error.id, 'rollback', fresh);
		await recover(error.id, 'rollback', fresh);
		t.is(await pendingCommit(fresh), undefined);
		t.deepEqual(await snapshot(f.live), before);
	},
);

test.serial('interrupted commit: resume and idempotent undo/redo, never overwrite intervening edits', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const error = await interrupt(t, f);
	assert(error && 'id' in error && typeof error.id === 'string');
	const id = error.id;
	const host = { ...f.host };
	f.exclusive(true);
	await recover(id, 'resume', host);
	await recover(id, 'resume', host);
	const after = await snapshot(f.live);
	t.not(before[code], after[code]);
	t.not(before[xml], after[xml]);
	await recover(id, 'undo', host);
	await recover(id, 'undo', host);
	t.deepEqual(await snapshot(f.live), before);
	await recover(id, 'redo', host);
	await recover(id, 'redo', host);
	t.deepEqual(await snapshot(f.live), after);
	await fs.writeFile(f.file(binary), 'later');
	const edited = await snapshot(f.live);
	const conflict = await t.throwsAsync(recover(id, 'resume', host), { instanceOf: CommitInterruptedError });
	t.deepEqual(conflict.unrecovered, [binary]);
	await t.throwsAsync(recover(id, 'undo', host));
	t.deepEqual(await snapshot(f.live), edited);
});

test.serial('I/O failure rolls back in reverse; no exclusive lease means zero writes', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const changes = await f.plan();
	f.exclusive(false);
	await t.throwsAsync(commitChanges(changes, f.host));
	t.deepEqual(await snapshot(f.live), before);
	t.deepEqual(await fs.readdir(f.host.journalRoot), []);
	f.exclusive(true);
	await interrupt(t, f, false);
	t.deepEqual(await snapshot(f.live), before);
});

test.serial(
	'source, candidate, raw baseline, output and authority drift fail closed before any promotion',
	async (t) => {
		const f = await fixture(t);
		const { host, candidate, baseline, draft } = f;
		const changes = await f.plan();
		await t.throwsAsync(prepareOwnership(structuredClone(draft), candidate, host, baseline));
		await t.throwsAsync(
			prepareOwnership(
				draft,
				structuredClone({ plan: candidate.plan, verified: candidate.verified }),
				host,
				baseline,
			),
		);
		await t.throwsAsync(prepareOwnership(draft, candidate, host, candidate));
		await t.throwsAsync(
			prepareOwnership(draft, candidate, host, await f.publish(f.live, draft.baseline, 'different')),
		);
		await t.throwsAsync(commitChanges(structuredClone(changes), host));
		for (const file of [
			f.file(xml),
			host.publish.profilePath,
			f.file(code),
			path.join(path.dirname(draft.projectPath), xml),
			path.join(candidate.dir, binary),
			path.join(baseline.dir, code),
		]) {
			const bytes = await fs.readFile(file);
			await fs.appendFile(file, ' ');
			const before = await snapshot(f.live);
			await t.throwsAsync(commitChanges(changes, host));
			t.deepEqual(await snapshot(f.live), before);
			await fs.writeFile(file, bytes);
		}
		const before = await snapshot(f.live);
		host.publish.packages = [];
		await t.throwsAsync(commitChanges(changes, host));
		host.publish.packages = ['Bag'];
		candidate.lease.toolchainId = 'revoked';
		await t.throwsAsync(commitChanges(changes, host));
		t.deepEqual(await snapshot(f.live), before);
	},
);

test.serial('pending conflict, backup corruption or stale recovery grant never permit blind replay', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const error = await interrupt(t, f);
	assert(error && 'id' in error && typeof error.id === 'string');
	const { id } = error;
	f.exclusive(true);
	const dir = path.join(f.host.journalRoot, id);
	const backup = path.join(dir, before[binary]);
	const original = await fs.readFile(backup);
	const half = await snapshot(f.live);
	await fs.appendFile(backup, 'corrupt');
	const corrupt = await t.throwsAsync(recover(id, 'resume', f.host));
	assert(corrupt && 'unrecovered' in corrupt);
	t.deepEqual(corrupt.unrecovered, [xml, binary]);
	t.deepEqual(await snapshot(f.live), half);
	await fs.writeFile(backup, original);
	await t.throwsAsync(recover(id, 'rollback', { ...f.host, toolchainId: 'expired' }));
	await t.throwsAsync(recover('../' + id, 'resume', f.host));
	const saved = await fs.readFile(f.file(binary));
	await fs.writeFile(f.file(binary), 'someone else');
	const manual = await snapshot(f.live);
	for (const action of ['resume', 'rollback'] as const) {
		const conflict = await t.throwsAsync(recover(id, action, f.host));
		assert(conflict && 'unrecovered' in conflict);
		t.deepEqual(conflict.unrecovered, [xml, binary]);
		t.deepEqual(await snapshot(f.live), manual);
	}
	t.deepEqual(await fs.readFile(backup), original);
	await fs.writeFile(f.file(binary), saved);
	await recover(id, 'rollback', f.host);
	await t.throwsAsync(recover(id, 'resume', f.host));
	t.deepEqual(await snapshot(f.live), before);
});

test.serial(
	'new directories and outputs: undo removes only journaled creations; intervening files block before mutation',
	async (t) => {
		const f = await fixture(t);
		for (const name of ['ui', 'code']) await fs.rename(f.file(name), f.file('other-' + name));
		const before = await snapshot(f.live);
		const changes = await f.plan();
		t.is(changes.changes.filter((c) => c.kind === 'create').length, 3);
		const id = await commitChanges(changes, f.host);
		const after = await snapshot(f.live);
		const extension = f.file('code/Bag/User.cs');
		await fs.writeFile(extension, 'personal');
		const modified = await snapshot(f.live);
		await t.throwsAsync(recover(id, 'undo', f.host));
		t.deepEqual(await snapshot(f.live), modified);
		await fs.unlink(extension);
		await recover(id, 'undo', f.host);
		t.deepEqual(await snapshot(f.live), before);
		await recover(id, 'redo', f.host);
		t.deepEqual(await snapshot(f.live), after);
	},
);

test.serial(
	'owned revisions: no readoption after manual EOL changes; delete only exact obsolete package output',
	async (t) => {
		const f = await fixture(t);
		const protectedBefore = await f.protectedFiles();
		const { host } = f;
		const first = await commitChanges(await f.plan(), host);
		const io = new NodeIO();
		const saved = await io.readProject(host.publish.projectPath);
		const settings = saved.getRoot().getSettings();
		assert(settings.publish?.codeGeneration);
		settings.publish.codeGeneration.classNamePrefix = 'New_';
		saved.getRoot().setSettings(settings);
		await io.writeProject(saved, host.publish.projectPath);
		const second = await f.stage('badge');
		const candidate = await f.publish(path.dirname(second.projectPath), second.baseline);
		host.obsolete = [
			{ root: 'code', path: 'Bag/UI_Panel.cs', role: 'code', package: 'Bag' },
			{ root: 'code', path: 'Bag/Behavior.cs', role: 'code', package: 'Bag' },
			{ root: 'resource', path: 'Other.bytes', role: 'resource', package: 'Other' },
		];
		const plan = async () =>
			planCommit(second, candidate.verified, await prepareOwnership(second, candidate, host));
		const original = await f.read(code);
		await fs.writeFile(f.file(code), original.replaceAll('\r\n', '\n'));
		t.is((await plan()).blockers[0]?.target, code);
		await fs.writeFile(f.file(code), original);
		const before = await snapshot(f.live);
		const changes = await plan();
		t.deepEqual(
			changes.changes.filter((c) => c.kind === 'delete').map((c) => c.path),
			['Bag/UI_Panel.cs'],
		);
		const id = await commitChanges(changes, host);
		const after = await snapshot(f.live);
		t.false(code in after);
		t.true('code/Bag/New_Panel.cs' in after);
		t.deepEqual(await f.protectedFiles(), protectedBefore);
		await t.throwsAsync(recover(first, 'undo', host));
		await recover(id, 'undo', host);
		t.deepEqual(await snapshot(f.live), before);
		t.deepEqual((await plan()).blockers, []);
		await recover(id, 'redo', host);
		t.deepEqual(await snapshot(f.live), after);
	},
);

test.serial('exact names and link-free output ancestors, no unverified fallback', async (t) => {
	const f = await fixture(t);
	const { host, candidate, draft, baseline } = f;
	await t.throwsAsync(prepareOwnership(draft, candidate, host));
	const noTool = await f.publish(f.live, draft.baseline, '');
	await t.throwsAsync(prepareOwnership(draft, candidate, host, noTool));
	const changes = await f.plan();
	const old = f.file('old');
	await fs.rename(f.file('code/Bag'), old);
	await fs.symlink(old, f.file('code/Bag'), process.platform === 'win32' ? 'junction' : 'dir');
	await t.throwsAsync(commitChanges(changes, host));
	await fs.unlink(f.file('code/Bag'));
	await fs.rename(old, f.file('code/bag'));
	await t.throwsAsync(commitChanges(changes, host));
	await fs.rename(f.file('code/bag'), old);
	await fs.rename(old, f.file('code/Bag'));
	await fs.link(f.file(code), f.file('other-link'));
	await t.throwsAsync(commitChanges(changes, host));
	await fs.unlink(f.file('other-link'));
	const before = await snapshot(f.live);
	const ownership = await prepareOwnership(draft, candidate, host, baseline);
	t.throws(() => planCommit(draft, candidate.verified, structuredClone(ownership)));
	changes.changes.length = 0;
	await t.throwsAsync(commitChanges(changes, host));
	t.deepEqual(await snapshot(f.live), before);
});

test.serial('missing plan authority never acquires a write lease; incomplete grants cannot start', async (t) => {
	const f = await fixture(t);
	const changes = await f.plan();
	const acquire = f.host.acquireExclusive;
	let calls = 0;
	f.host.acquireExclusive = (...args) => {
		calls++;
		return acquire(...args);
	};
	await t.throwsAsync(commitChanges(structuredClone(changes), f.host));
	t.is(calls, 0);
	f.host.publish.packages = [];
	await t.throwsAsync(commitChanges(changes, f.host));
	t.is(calls, 0);
});

test.serial('raw output readback after staging catches late draft and publication drift', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const changes = await f.plan();
	const write = fs.writeFile;
	const candidateFile = path.join(f.candidate.dir, code);
	const hook = mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
		await write(...args);
		if (path.basename(String(args[0])) === 'transaction.json') await fs.appendFile(candidateFile, 'drift');
	});
	try {
		await t.throwsAsync(commitChanges(changes, f.host));
	} finally {
		hook.mock.restore();
	}
	t.deepEqual(await snapshot(f.live), before);
});

test.serial('each mutation has prior intent; interrupted reverse recovery may only finish rollback', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const changes = await f.plan();
	const rename = fs.rename;
	const steps: string[] = [];
	const hook = mock.method(fs, 'rename', async (from: string, to: string) => {
		if (!to.startsWith(f.live + path.sep)) return rename(from, to);
		const {
			state: { pending },
		} = JSON.parse(await fs.readFile(path.join(f.host.journalRoot, 'state.json'), 'utf8'));
		t.true(pending.inFlight);
		const tx = JSON.parse(
			await fs.readFile(path.join(f.host.journalRoot, pending.ref.id, 'transaction.json'), 'utf8'),
		);
		const step = tx.steps[pending.reverting ? pending.count - 1 : pending.count];
		t.is(to, f.file(step.target));
		t.is(hash(await fs.readFile(from)), pending.reverting ? step.before : step.after);
		steps.push(step.target);
		if (to === f.file(code)) throw new Error('injected');
		await rename(from, to);
		if (pending.reverting) f.exclusive(false);
	});
	const fault = await t.throwsAsync(commitChanges(changes, f.host)).finally(() => hook.mock.restore());
	assert(fault && 'id' in fault && typeof fault.id === 'string');
	t.deepEqual(steps, [xml, binary, code, binary]);
	f.exclusive(true);
	const half = await snapshot(f.live);
	t.not(before[xml], half[xml]);
	t.is(before[binary], half[binary]);
	await t.throwsAsync(recover(fault.id, 'resume', f.host));
	t.deepEqual(await snapshot(f.live), half);
	await recover(fault.id, 'rollback', f.host);
	t.deepEqual(await snapshot(f.live), before);
});

test.serial(
	'concurrent plans serialize; original journal and inputs remain required across undo and redo',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const a = await f.plan(),
			b = await f.plan();
		const results = await Promise.allSettled([commitChanges(a, f.host), commitChanges(b, f.host)]);
		t.deepEqual(
			results.map((item) => item.status),
			['fulfilled', 'rejected'],
		);
		const [first] = results;
		assert(first.status === 'fulfilled');
		await recover(first.value, 'undo', f.host);
		t.deepEqual(await snapshot(f.live), before);
		await t.throwsAsync(commitChanges(b, f.host));
		const extra = f.file('assets/Bag/unowned.bin');
		await fs.writeFile(extra, 'external');
		const edited = await snapshot(f.live);
		await t.throwsAsync(recover(first.value, 'redo', f.host));
		t.deepEqual(await snapshot(f.live), edited);
		await fs.unlink(extra);
		await recover(first.value, 'redo', f.host);
		t.true((await f.read(code)).includes('m_count'));
	},
);

test.serial('device mismatch rejects before staging; corrupt staged bytes never reach a live target', async (t) => {
	const f = await fixture(t);
	const changes = await f.plan();
	const before = await snapshot(f.live);
	const stat = fs.stat;
	let inspected = false;
	const otherDevice = mock.method(fs, 'stat', async (name: string, options: { bigint: true }) => {
		const info = await stat(name, options);
		if (name === f.host.journalRoot && options?.bigint) {
			inspected = true;
			info.dev += 1n;
		}
		return info;
	});
	try {
		await t.throwsAsync(commitChanges(changes, f.host));
	} finally {
		otherDevice.mock.restore();
	}
	t.true(inspected);
	t.deepEqual(await fs.readdir(f.host.journalRoot), []);
	const sum = changes.changes.find((item) => item.root === 'resource')!.after;
	const write = fs.writeFile;
	let altered = false;
	const corruption = mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
		await write(...args);
		if (path.basename(String(args[0])) === sum) {
			altered = true;
			await fs.appendFile(String(args[0]), 'corrupt');
		}
	});
	try {
		await t.throwsAsync(commitChanges(changes, f.host), { message: /stale backup/ });
	} finally {
		corruption.mock.restore();
	}
	t.true(altered);
	t.deepEqual(await snapshot(f.live), before);
	t.is(await pendingCommit(f.host), undefined);
});

test.serial(
	'restart refuses a changed retained draft for forward commit but still permits exact rollback',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const fault = await interrupt(t, f);
		assert(fault && 'id' in fault && typeof fault.id === 'string');
		f.exclusive(true);
		const half = await snapshot(f.live);
		await fs.appendFile(path.join(path.dirname(f.draft.projectPath), xml), 'drift');
		await t.throwsAsync(recover(fault.id, 'resume', f.host));
		t.deepEqual(await snapshot(f.live), half);
		await recover(fault.id, 'rollback', f.host);
		t.deepEqual(await snapshot(f.live), before);
	},
);

function failRelease(host: CommitHost) {
	const acquire = host.acquireExclusive;
	const failure = new Error('injected release');
	host.acquireExclusive = async (...args) => ({
		...(await acquire(...args)),
		async release() {
			throw failure;
		},
	});
	return failure;
}

for (const fault of ['terminal sync', 'release', 'terminal sync and release', 'unreadable terminal'] as const) {
	test.serial(`T4 P1-1: ${fault} cannot hide the installed commit or imply success`, async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const changes = await f.plan();
		const acquire = f.host.acquireExclusive;
		const release = fault.includes('release') ? failRelease(f.host) : undefined;
		const syncFailure = new Error('injected terminal directory sync');
		const head = path.join(f.host.journalRoot, 'state.json');
		const hidden = head + '.hidden';
		const rename = fs.rename;
		let id = '';
		const hook = mock.method(fs, 'rename', async (from: string, to: string) => {
			await rename(from, to);
			if (to !== head) return;
			const { state } = JSON.parse(await fs.readFile(head, 'utf8'));
			if (!state.last || state.pending) return;
			id = state.last.ref.id;
			if (fault === 'unreadable terminal') await rename(head, hidden);
			// Windows cannot sync directories. Inject the sync failure just after the real terminal rename.
			if (fault !== 'release') throw syncFailure;
		});
		const failure = await t.throwsAsync(commitChanges(changes, f.host)).finally(() => hook.mock.restore());
		f.host.acquireExclusive = acquire;
		assert(id && failure instanceof CommitOutcomeError);
		t.is(failure.id, id);
		t.is(failure.outcome, fault === 'unreadable terminal' ? 'unknown' : 'committed');
		if (fault === 'unreadable terminal') {
			await t.throwsAsync(pendingCommit(f.host));
			await rename(hidden, head);
		} else {
			t.is(failure.cause, fault === 'release' ? release : syncFailure);
			if (release) {
				t.is(failure.releaseError, release);
			}
		}
		t.is(await pendingCommit(f.host), undefined);
		t.true((await f.read(code)).includes('m_count'));
		await recover(id, 'undo', f.host);
		t.deepEqual(await snapshot(f.live), before);
	});
}

test.serial('T4 P1-1: release failure preserves interruption, primary error and unresolved paths', async (t) => {
	const f = await fixture(t);
	const release = failRelease(f.host);
	const failure = await interrupt(t, f);
	assert(failure instanceof CommitInterruptedError);
	t.is(await pendingCommit(f.host), failure.id);
	t.deepEqual(failure.unrecovered, [xml, binary]);
	t.is(failure.releaseError, release);
	assert(failure.cause instanceof Error);
	t.regex(failure.cause.message, /Exclusive commit authorization lost/);
});

test.serial(
	'T4 P1-1: confirmed reversal keeps the original IO error alongside rollback sync and release errors',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const changes = await f.plan();
		const release = failRelease(f.host);
		const writeError = new Error('code write failed');
		const syncError = new Error('rollback sync failed');
		const head = path.join(f.host.journalRoot, 'state.json');
		const rename = fs.rename;
		const hook = mock.method(fs, 'rename', async (from: string, to: string) => {
			if (to === f.file(code)) throw writeError;
			await rename(from, to);
			if (to === head && JSON.parse(await fs.readFile(head, 'utf8')).state.last?.action === 'rollback')
				throw syncError;
		});
		const failure = await t.throwsAsync(commitChanges(changes, f.host)).finally(() => hook.mock.restore());
		assert(failure instanceof CommitOutcomeError);
		t.is(failure.outcome, 'rolledBack');
		t.is(failure.cause, writeError);
		assert(failure.recoveryError instanceof CommitOutcomeError);
		t.is(failure.recoveryError.cause, syncError);
		t.is(failure.releaseError, release);
		t.deepEqual(await snapshot(f.live), before);
		t.is(await pendingCommit(f.host), undefined);
	},
);

test.serial('T4 P1-1: release after successful undo reports undone, not a failed undo', async (t) => {
	const f = await fixture(t);
	const before = await snapshot(f.live);
	const id = await commitChanges(await f.plan(), f.host);
	const release = failRelease(f.host);
	const failure = await t.throwsAsync(recover(id, 'undo', f.host));
	assert(failure instanceof CommitOutcomeError);
	t.is(failure.id, id);
	t.is(failure.outcome, 'undone');
	t.is(failure.cause, release);
	t.deepEqual(await snapshot(f.live), before);
});

test.serial(
	'T4 P1-2: intact bootstrap temporary head survives restart; only an exclusive commit installs it',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		const changes = await f.plan();
		const head = path.join(f.host.journalRoot, 'state.json');
		const rename = fs.rename;
		const hook = mock.method(fs, 'rename', async (from: string, to: string) => {
			if (to === head) throw new Error('interrupted bootstrap');
			await rename(from, to);
		});
		await t
			.throwsAsync(commitChanges(changes, f.host), { message: 'interrupted bootstrap' })
			.finally(() => hook.mock.restore());
		const files = await fs.readdir(f.host.journalRoot);
		t.is(files.length, 1);
		t.regex(files[0], /\.tmp$/);
		t.is(await pendingCommit({ ...f.host }), undefined);
		const fresh = await f.plan();
		f.exclusive(false);
		await t.throwsAsync(commitChanges(fresh, f.host));
		t.deepEqual(await fs.readdir(f.host.journalRoot), files);
		t.deepEqual(await snapshot(f.live), before);
		f.exclusive(true);
		const id = await commitChanges(fresh, f.host);
		t.false((await fs.readdir(f.host.journalRoot)).includes(files[0]));
		await recover(id, 'undo', f.host);
		t.deepEqual(await snapshot(f.live), before);
	},
);

test.serial('T4 P1-2: established history without its head and malformed bootstrap cannot initialize', async (t) => {
	const f = await fixture(t);
	const changes = await f.plan();
	const dir = f.host.journalRoot;
	const tmp = path.join(dir, '11111111-1111-4111-8111-111111111111.tmp');
	await fs.writeFile(tmp, '{}');
	await t.throwsAsync(pendingCommit(f.host));
	await t.throwsAsync(commitChanges(changes, f.host));
	await fs.unlink(tmp);
	const id = await commitChanges(changes, f.host);
	const before = await snapshot(f.live);
	await fs.rename(path.join(dir, 'state.json'), tmp);
	await t.throwsAsync(pendingCommit(f.host));
	await t.throwsAsync(recover(id, 'undo', f.host));
	t.deepEqual(await snapshot(f.live), before);
});

test.serial(
	'T4 P1-3: fresh grant key ordering permits rollback; reordered arrays or changed values do not',
	async (t) => {
		const f = await fixture(t);
		const before = await snapshot(f.live);
		f.host.publish.packages.push('Other');
		const failure = await interrupt(t, f);
		assert(failure instanceof CommitInterruptedError);
		f.exclusive(true);
		const { branch, ...p } = f.host.publish;
		const fresh = {
			...f.host,
			publish: {
				branch,
				...p,
				outputRoots: { code: p.outputRoots.code, resource: p.outputRoots.resource },
				isolation: { outputs: true, project: true, delayedWrites: true, globalPlugins: true },
			},
		};
		const half = await snapshot(f.live);
		for (const change of [{ packages: ['Other', 'Bag'] }, { permissionId: 'replaced' }, { allowFull: true }]) {
			await t.throwsAsync(
				recover(failure.id, 'rollback', { ...fresh, publish: { ...fresh.publish, ...change } }),
			);
			t.deepEqual(await snapshot(f.live), half);
		}
		await recover(failure.id, 'rollback', fresh);
		t.deepEqual(await snapshot(f.live), before);
	},
);

test.serial('T4 P1-4: mixed EOL baseline-only obsolete code conflicts before adoption or deletion', async (t) => {
	const f = await fixture(t, true);
	const name = 'code/' + oldBinder;
	f.host.obsolete = [{ root: 'code', path: oldBinder, package: 'Bag', role: 'binder' }];
	const original = await fs.readFile(path.join(f.baseline.dir, name), 'utf8');
	await fs.writeFile(f.file(name), original.replace('\n', '\r\n'));
	const before = await snapshot(f.live);
	const blocked = await f.plan();
	t.deepEqual(
		blocked.blockers.map(({ code, target }) => ({ code, target })),
		[{ code: 'output_conflict', target: name }],
	);
	t.false(blocked.changes.some((file) => file.path === oldBinder));
	await t.throwsAsync(commitChanges(blocked, f.host));
	t.deepEqual(await snapshot(f.live), before);
	t.deepEqual(await fs.readdir(f.host.journalRoot), []);
	await fs.writeFile(f.file(name), original.replaceAll('\n', '\r\n'));
	const uniform = await f.plan();
	t.deepEqual(uniform.blockers, []);
	t.true(uniform.changes.some((c) => c.path === oldBinder && c.kind === 'delete'));
});

test.serial(
	'final ownership: shared output advances with A+B, A-only and B-only; unselected edits survive',
	async (t) => {
		const { root, host, commit, calls } = await authorFixture(t, 'native', 'none', (doc, profile) => {
			doc.getRoot().getPackage('Bag')!.setGenCode(false);
			const panel = doc.createComponent('Panel').setPath('/').setSize(32, 16).setId('panel').setExported(true);
			doc.createPackage('Shop').setId('shop0001').addResource(panel);
			panel.addChild(doc.createGTextField('title').setId('txt').setText('Open').setSize(32, 16));
			profile.requiredPlugins = ['fixture'];
			profile.outputs = [
				{ role: 'resource', owner: 'package', template: '{package}_fui.bytes', required: true },
				{ role: 'shared', owner: 'project', template: 'Shared.cs', required: true },
			];
		});
		commit.publish.packages.push('Shop');
		const workflow = host.workflow!;
		workflow.selection = ['Bag', 'Shop'];
		const job = workflow.job!;
		workflow.job = async (input) => {
			const copy = await job(input);
			const lease = await copy.host.acquire();
			lease.plugins = [
				{
					...lease.plugins[0],
					hooks: {
						async onPublishEnd(doc) {
							const labels = doc
								.getRoot()
								.listPackages()
								.map((pkg) =>
									(
										pkg.listComponents()[0].listChildren()[0] as ReturnType<
											Document['createGTextField']
										>
									).getText(),
								);
							await fs.writeFile(
								path.join(copy.sandbox.codeRoot, 'Shared.cs'),
								`enum Shared { ${labels.join(', ')} }\n`,
							);
						},
					},
				},
			];
			lease.inspection!.expectedCode = (candidate) => {
				const entries = candidate.packages.map((pkg) => {
					const panel = pkg.resources[0];
					assert(panel.kind === 'component');
					const label = panel.component.displayList[0];
					assert(label.kind === 'text');
					return label.text;
				});
				return [
					{
						path: 'Shared.cs',
						role: 'shared',
						text: `enum Shared { ${entries.join(', ')} }\n`,
						declaration: 'enum Shared',
						entries,
					},
				];
			};
			return copy;
		};
		const shared = path.join(root, 'code/Shared.cs');
		const shop = path.join(root, 'ui/Shop_fui.bytes');
		const first = await runSavedPublish(root, host);
		t.is(first.status, 'committed', JSON.stringify(first));
		const original = await fs.readFile(shop);
		await fs.writeFile(shop, 'manual');
		const a = await runAuthoring(root, edit, host);
		t.is(a.status, 'committed', JSON.stringify(a));
		t.is(await fs.readFile(shop, 'utf8'), 'manual');
		const second = await fs.readFile(shared, 'utf8');
		t.is(second, 'enum Shared { Reward, Open }\n');
		const request = {
			component: 'Shop/Panel',
			patch: [{ kind: 'set' as const, target: 'title', props: { text: 'Closed' } }],
		};
		await fs.writeFile(shared, 'human');
		const manual = await snapshot(root);
		const rejected = await runAuthoring(root, request, host);
		t.is(rejected.status, 'blocked');
		t.deepEqual(rejected.blockers.map((b) => b.target).sort(), ['code/Shared.cs', 'resource/Shop_fui.bytes']);
		t.deepEqual(await snapshot(root), manual);
		await fs.writeFile(shared, second);
		await fs.writeFile(shop, original);
		const before = await snapshot(root);
		const b = await runAuthoring(root, request, host);
		assert(b.commitId, JSON.stringify(b));
		t.is(b.status, 'committed');
		t.is(await fs.readFile(shared, 'utf8'), 'enum Shared { Reward, Closed }\n');
		const after = await snapshot(root);
		t.is(after[binary], before[binary]);
		t.not(after['ui/Shop_fui.bytes'], before['ui/Shop_fui.bytes']);
		t.deepEqual(calls, [['Bag', 'Shop'], ['bag00001/panel'], ['shop0001/panel']]);
		await recover(b.commitId, 'undo', commit);
		t.deepEqual(await snapshot(root), before);
		await recover(b.commitId, 'redo', commit);
		t.deepEqual(await snapshot(root), after);
	},
);
