import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import test, { type ExecutionContext } from 'ava';
import { createNodeBackendFileSystem, type BackendFileSystem } from '../src/node.js';
import { ProjectWriteTransactionError } from '../src/runtime/contracts.js';

type Replacement = Parameters<NonNullable<BackendFileSystem['replaceComponentFile']>>[0];

async function fixture(t: ExecutionContext) {
	const adapter = createNodeBackendFileSystem();
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'component-write-')));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const projectRoot = path.join(base, 'Project');
	const fairy = path.join(projectRoot, 'Project.fairy');
	const pkg = path.join(projectRoot, 'assets', 'Main');
	const descriptor = path.join(pkg, 'package.xml');
	const folder = path.join(pkg, 'UI');
	const targetPath = path.join(folder, 'B.XML');
	const other = path.join(folder, 'A.xml');
	await fs.mkdir(folder, { recursive: true });
	await fs.writeFile(other, '<component name="A"/>');
	const guards = [
		{ path: fairy, bytes: Buffer.from('<project/>') },
		{ path: descriptor, bytes: Buffer.from('<package name="Main"/>') },
		{ path: targetPath, bytes: Buffer.from('<component name="B"/>') },
	];
	for (const entry of guards) await fs.writeFile(entry.path, entry.bytes);
	const lockPath = adapter.getSessionLockPath!(projectRoot);
	const lock = await adapter.acquireSessionLock(lockPath);
	t.teardown(() => lock.release());
	const bytes = Buffer.from('<component name="Saved B"/>');
	const input = { projectRoot, targetPath, lock, guards, bytes };
	const write = (overrides: Partial<Replacement> = {}) => adapter.replaceComponentFile!({ ...input, ...overrides });
	return { ...input, adapter, write, base, fairy, pkg, descriptor, folder, other, lockPath };
}

async function unchanged(t: ExecutionContext, attempt: Promise<unknown>) {
	const failure = await t.throwsAsync(attempt);
	t.true(ProjectWriteTransactionError.is(failure));
	t.like(failure, { diskMayBePartiallyUpdated: false, recoveryPaths: [] });
}

async function identity(name: string) {
	const { dev, ino, mode, mtimeNs } = await fs.lstat(name, { bigint: true });
	return { dev, ino, mode, mtimeNs, bytes: await fs.readFile(name) };
}

test.serial(
	'replaceComponentFile swaps only the exact imported file, preserves permissions and snapshots input',
	async (t) => {
		const f = await fixture(t);
		if (process.platform !== 'win32') await fs.chmod(f.targetPath, 0o640);
		const before = await identity(f.targetPath);
		const others = [f.fairy, f.descriptor, f.other];
		const untouched = await Promise.all(others.map(identity));
		const expected = Buffer.from(f.bytes);
		const attempt = f.write();
		f.bytes.fill(0);
		f.guards[0].bytes.fill(0);
		f.guards[1].path = f.other;
		f.guards.length = 0;
		await attempt;
		const after = await identity(f.targetPath);
		t.deepEqual(after.bytes, expected);
		t.not(after.ino, before.ino);
		t.is(after.mode, before.mode);
		t.deepEqual(await Promise.all(others.map(identity)), untouched);
		t.deepEqual((await fs.readdir(f.folder)).sort(), ['A.xml', 'B.XML']);
	},
);

test.serial(
	'replaceComponentFile rejects missing, duplicate, unowned or stale guards, including additional guards',
	async (t) => {
		const f = await fixture(t);
		const before = await identity(f.targetPath);
		for (const guard of f.guards) {
			await unchanged(t, f.write({ guards: f.guards.filter((entry) => entry !== guard) }));
			await unchanged(t, f.write({ guards: [...f.guards, guard] }));
			const stale = Buffer.from(guard.bytes);
			stale[0] ^= 1;
			await unchanged(
				t,
				f.write({ guards: f.guards.map((entry) => (entry === guard ? { ...entry, bytes: stale } : entry)) }),
			);
		}
		const extra = { path: f.other, bytes: Buffer.from('different') };
		await unchanged(t, f.write({ guards: [...f.guards, extra] }));
		const wrong = path.join(f.projectRoot, 'assets', 'Other', 'package.xml');
		await fs.mkdir(path.dirname(wrong));
		await fs.copyFile(f.descriptor, wrong);
		await unchanged(
			t,
			f.write({ guards: f.guards.map((g) => (g.path === f.descriptor ? { ...g, path: wrong } : g)) }),
		);
		t.deepEqual(await identity(f.targetPath), before);
	},
);

for (const pass of ['initial', 'pre-install']) {
	test.serial(
		`replaceComponentFile rejects distinct guards for one physical file during ${pass} checks`,
		async (t) => {
			const f = await fixture(t);
			const before = await identity(f.targetPath);
			await fs.copyFile(f.targetPath, f.other);
			const guards = [...f.guards, { path: f.other, bytes: before.bytes }];
			// Simulate a same-device mount alias: names stay distinct, but both stats and opened handles agree.
			let staged = false;
			const alias = (file: Parameters<typeof fs.open>[0]) =>
				file === f.other && (pass === 'initial' || staged) ? f.targetPath : file;
			const { lstat, open } = fs;
			const stats = mock.method(fs, 'lstat', (...[file, options]: Parameters<typeof lstat>) =>
				lstat(alias(file), options),
			);
			const handles = mock.method(fs, 'open', (...[file, flags, mode]: Parameters<typeof open>) => {
				if (flags === 'wx' && path.dirname(String(file)) === f.folder) staged = true;
				return open(alias(file), flags, mode);
			});
			try {
				const error = await t.throwsAsync(f.write({ guards }), {
					message: 'Duplicate component save file identity.',
				});
				t.like(error, { diskMayBePartiallyUpdated: false, recoveryPaths: [] });
			} finally {
				handles.mock.restore();
				stats.mock.restore();
			}
			t.is(staged, pass === 'pre-install');
			t.deepEqual(await identity(f.targetPath), before);
			t.deepEqual((await fs.readdir(f.folder)).sort(), ['A.xml', 'B.XML']);
		},
	);
}

test.serial('replaceComponentFile confines the target and every guard to canonical project paths', async (t) => {
	const f = await fixture(t);
	const outside = path.join(f.base, 'Project-other', 'assets', 'Main', 'B.XML');
	for (const targetPath of [
		outside,
		path.join(f.projectRoot, 'assets_zh', 'Main', 'B.XML'),
		path.join(f.folder, 'B.txt'),
	]) {
		await fs.mkdir(path.dirname(targetPath), { recursive: true });
		await fs.copyFile(f.targetPath, targetPath);
		const before = await identity(targetPath);
		const guards = [...f.guards, { path: targetPath, bytes: before.bytes }];
		await unchanged(t, f.write({ targetPath, guards }));
		t.deepEqual(await identity(targetPath), before);
	}
	await unchanged(t, f.write({ guards: [...f.guards, { path: outside, bytes: await fs.readFile(outside) }] }));
	await unchanged(t, f.write({ targetPath: f.descriptor }));
	for (const alias of [`${f.folder}${path.sep}..${path.sep}UI${path.sep}B.XML`, path.join(f.folder, 'B.xml')]) {
		await unchanged(
			t,
			f.write({
				targetPath: alias,
				guards: f.guards.map((entry) => (entry.path === f.targetPath ? { ...entry, path: alias } : entry)),
			}),
		);
	}
	t.deepEqual(await fs.readFile(f.targetPath), f.guards[2].bytes);
});

test.serial('replaceComponentFile refuses linked guards, directory targets and junction ancestors', async (t) => {
	const f = await fixture(t);
	for (const guard of f.guards) {
		const alias = path.join(f.base, 'hardlink');
		await fs.link(guard.path, alias);
		await unchanged(t, f.write());
		t.deepEqual(await fs.readFile(alias), guard.bytes);
		await fs.unlink(alias);
	}
	await fs.unlink(f.targetPath);
	await fs.mkdir(f.targetPath);
	await unchanged(t, f.write());
	await fs.rmdir(f.targetPath);
	await fs.writeFile(f.targetPath, f.guards[2].bytes);
	const physical = path.join(f.pkg, 'Physical');
	await fs.rename(f.folder, physical);
	await fs.symlink(physical, f.folder, 'junction');
	await unchanged(t, f.write());
	t.deepEqual(await fs.readFile(f.targetPath), f.guards[2].bytes);
});

test.serial('replaceComponentFile requires the original live Node lock for this project', async (t) => {
	const f = await fixture(t);
	const other = await fixture(t);
	await unchanged(t, f.write({ lock: other.lock }));
	await unchanged(t, f.write({ lock: { ...f.lock } }));
	const owned = await fs.readFile(f.lockPath);
	for (const change of [{ token: 'successor' }, { processIdentity: 'other-owner' }]) {
		await fs.writeFile(f.lockPath, JSON.stringify({ ...JSON.parse(owned.toString()), ...change }));
		try {
			await unchanged(t, f.write());
		} finally {
			await fs.writeFile(f.lockPath, owned);
		}
	}
	await f.lock.release();
	await fs.writeFile(f.lockPath, owned);
	await unchanged(t, f.write());
	t.deepEqual(await fs.readFile(f.targetPath), f.guards[2].bytes);
});

/** Inject faults after the exclusive stage has been written, before readback and install. */
function onStageClosed(folder: string, action: (stage: string) => Promise<void>) {
	const open = fs.open;
	const hook = mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
		const handle = await open(...args);
		const stage = String(args[0]);
		if (path.dirname(stage) === folder && args[1] === 'wx') {
			const close = handle.close.bind(handle);
			handle.close = async () => {
				await close();
				await action(stage);
			};
		}
		return handle;
	});
	return () => hook.mock.restore();
}

test.serial(
	'replaceComponentFile rechecks all guards, lock, identity and staged bytes immediately before install',
	async (t) => {
		const f = await fixture(t);
		for (const file of [f.targetPath, f.descriptor, f.fairy, f.lockPath]) {
			const before = await fs.readFile(file);
			const drift = Buffer.from(before);
			drift[1] ^= 1;
			const restore = onStageClosed(f.folder, () => fs.writeFile(file, drift));
			await unchanged(t, f.write().finally(restore));
			t.deepEqual(await fs.readFile(file), drift);
			await fs.writeFile(file, before);
		}
		const replace = onStageClosed(f.folder, async () => {
			await fs.rename(f.targetPath, path.join(f.base, 'moved'));
			await fs.writeFile(f.targetPath, f.guards[2].bytes);
		});
		await unchanged(t, f.write().finally(replace));
		const corrupt = onStageClosed(f.folder, (stage) => fs.writeFile(stage, 'corrupt'));
		await unchanged(t, f.write().finally(corrupt));
		t.deepEqual((await fs.readdir(f.folder)).sort(), ['A.xml', 'B.XML']);
		t.deepEqual(await fs.readFile(f.targetPath), f.guards[2].bytes);
	},
);

test.serial(
	'replaceComponentFile never removes a colliding stage, cleans its own failed stage and allows retry',
	async (t) => {
		const f = await fixture(t);
		const before = await identity(f.targetPath);
		const open = fs.open;
		let collision = '';
		const hook = mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			if (args[1] === 'wx' && path.dirname(String(args[0])) === f.folder) {
				collision = String(args[0]);
				await fs.writeFile(collision, 'foreign');
			}
			return open(...args);
		});
		await unchanged(
			t,
			f.write().finally(() => hook.mock.restore()),
		);
		t.is(await fs.readFile(collision, 'utf8'), 'foreign');
		await fs.unlink(collision);
		const restore = onStageClosed(f.folder, async () => {
			throw new Error('injected staging failure');
		});
		await unchanged(t, f.write().finally(restore));
		const fail = mock.method(fs, 'rename', async () => {
			throw new Error('injected install failure');
		});
		await unchanged(
			t,
			f.write().finally(() => fail.mock.restore()),
		);
		t.deepEqual(await identity(f.targetPath), before);
		t.deepEqual((await fs.readdir(f.folder)).sort(), ['A.xml', 'B.XML']);
		await f.write();
		t.deepEqual(await fs.readFile(f.targetPath), f.bytes);
	},
);

test.serial('replaceComponentFile holds lock coordination through installation and serializes release', async (t) => {
	const f = await fixture(t);
	let release: Promise<void> | undefined;
	const restore = onStageClosed(f.folder, async () => {
		const entries = await fs.readdir(`${f.lockPath}.coordination`);
		t.true(entries.some((entry) => entry.startsWith('.ticket-')));
		release = f.lock.release();
	});
	await f.write().finally(restore);
	await release;
	t.deepEqual(await fs.readFile(f.targetPath), f.bytes);
	await t.throwsAsync(fs.stat(f.lockPath), { code: 'ENOENT' });
});

test.serial('replaceComponentFile does not remove a substituted stage when precommit validation fails', async (t) => {
	const f = await fixture(t);
	let foreign = '';
	const restore = onStageClosed(f.folder, async (stage) => {
		foreign = stage;
		await fs.rename(stage, path.join(f.base, 'moved-stage'));
		await fs.writeFile(stage, f.bytes);
	});
	const error = await t.throwsAsync(f.write().finally(restore));
	t.like(error, { diskMayBePartiallyUpdated: false, recoveryPaths: [foreign] });
	t.deepEqual(await fs.readFile(foreign), f.bytes);
	t.deepEqual(await fs.readFile(f.targetPath), f.guards[2].bytes);
});

test.serial('replaceComponentFile distinguishes a confirmed install from an uncertain rename outcome', async (t) => {
	const f = await fixture(t);
	const rename = fs.rename;
	const installed = mock.method(fs, 'rename', async (from: string, to: string) => {
		await rename(from, to);
		throw new Error('lost acknowledgement');
	});
	await f.write().finally(() => installed.mock.restore());
	t.deepEqual(await fs.readFile(f.targetPath), f.bytes);
	const next = await fixture(t);
	const uncertain = mock.method(fs, 'rename', async (from: string, to: string) => {
		await rename(from, to);
		await fs.writeFile(to, 'external change');
		throw new Error('lost acknowledgement');
	});
	const error = await t.throwsAsync(next.write().finally(() => uncertain.mock.restore()));
	t.true(ProjectWriteTransactionError.is(error));
	t.like(error, { diskMayBePartiallyUpdated: true });
	if (ProjectWriteTransactionError.is(error)) t.true(error.recoveryPaths.includes(next.targetPath));
	t.is(await fs.readFile(next.targetPath, 'utf8'), 'external change');
});
