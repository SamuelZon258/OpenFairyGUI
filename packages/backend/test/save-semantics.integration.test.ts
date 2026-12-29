import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'ava';
import { NodeIO } from '@openfairygui/core/node';
import { captureProjectSources, readProjectAsUam, type UamTransactionOperation } from '@openfairygui/core/uam';
import { createNodeBackendFileSystem, createNodeBackendRuntime } from '../src/node.js';
import type { BackendContext } from '../src/services/context.js';
import { createBackendRuntime, createFailingFileSystem, createTempBackendProject } from './helpers.js';

test.serial('Node saves leave unrelated trees and links untouched and never copy or rename the root', async (t) => {
	const fixture = await createTempBackendProject();
	t.teardown(() => fixture.cleanup());
	await fs.mkdir(path.join(fixture.rootDir, 'Library'));
	await fs.writeFile(path.join(fixture.rootDir, 'Library', 'untouched'), 'user data');
	await fs.symlink(path.join(fixture.rootDir, 'Library'), path.join(fixture.rootDir, 'external-cache'), 'junction');
	const runtime = createBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	t.true(opened.ok);
	if (!opened.ok) return;
	t.teardown(() => runtime.closeSession({ sessionId: opened.data.sessionId }));
	await runtime.applyTransaction({
		sessionId: opened.data.sessionId,
		expectedRevision: 0,
		operations: [
			{ kind: 'renameResource', selector: { packageId: 'pkg001', resourceId: 'cmp001' }, newName: 'Saved' },
		],
	});
	const copy = fs.cp;
	const rename = fs.rename;
	fs.cp = (async (source, target, options) => {
		t.not(String(source), fixture.rootDir);
		t.false(String(source).includes('Library'));
		return copy(source, target, options);
	}) as typeof fs.cp;
	fs.rename = async (source, target) => {
		t.not(String(source), fixture.rootDir);
		t.not(String(target), fixture.rootDir);
		return rename(source, target);
	};
	try {
		t.true((await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 })).ok);
	} finally {
		fs.cp = copy;
		fs.rename = rename;
	}
	t.is(await fs.readFile(path.join(fixture.rootDir, 'Library', 'untouched'), 'utf8'), 'user data');
	t.true((await fs.lstat(path.join(fixture.rootDir, 'external-cache'))).isSymbolicLink());
	t.regex(await fs.readFile(path.join(fixture.rootDir, 'assets', 'Main', 'Saved.xml'), 'utf8'), /component/);
});

test.serial(
	'a later managed-entry commit failure restores earlier entries and preserves unrelated files',
	async (t) => {
		const fixture = await createTempBackendProject();
		t.teardown(() => fixture.cleanup());
		await fs.writeFile(path.join(fixture.rootDir, 'notes.txt'), 'keep');
		const before = await fs.readFile(fixture.fairyPath, 'utf8');
		const component = path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml');
		const beforeComponent = await fs.readFile(component, 'utf8');
		const base = createNodeBackendFileSystem();
		const rename = fs.rename;
		let installed = 0;
		fs.rename = async (source, target) => {
			if (
				String(source).includes('.save-') &&
				!String(source).includes('.save-backup-') &&
				path.dirname(String(target)) === fixture.rootDir
			) {
				if (++installed === 2) throw new Error('second entry failed');
			}
			return rename(source, target);
		};
		try {
			const error = await t.throwsAsync(
				base.runProjectWriteTransaction!(fixture.rootDir, async (staged) => {
					await staged.writeFile(fixture.fairyPath, 'new project');
					await staged.writeFile(component, 'new component');
				}),
			);
			t.like(error, { diskMayBePartiallyUpdated: false });
		} finally {
			fs.rename = rename;
		}
		t.is(await fs.readFile(fixture.fairyPath, 'utf8'), before);
		t.is(await fs.readFile(component, 'utf8'), beforeComponent);
		t.is(await fs.readFile(path.join(fixture.rootDir, 'notes.txt'), 'utf8'), 'keep');
	},
);

test('saveSession succeeds and warns when the host keeps a previous project copy', async (t) => {
	const fixture = await createTempBackendProject();
	t.teardown(() => fixture.cleanup());
	const base = createNodeBackendFileSystem();
	const retained = path.join(path.dirname(fixture.rootDir), 'retained-backup');
	const runtime = createBackendRuntime({
		fileSystem: {
			...base,
			async runProjectWriteTransaction(projectRoot, write) {
				await base.runProjectWriteTransaction!(projectRoot, write);
				return { retainedBackupPaths: [retained] };
			},
		},
	});
	const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
	t.true(opened.ok);
	if (!opened.ok) return;
	const sessionId = opened.data.sessionId;
	t.true(
		(
			await runtime.applyTransaction({
				sessionId,
				expectedRevision: 0,
				operations: [
					{
						kind: 'renameResource',
						selector: { packageId: 'pkg001', resourceId: 'cmp001' },
						newName: 'Retained',
					},
				],
			})
		).ok,
	);
	const saved = await runtime.saveSession({ sessionId, expectedRevision: 1 });
	t.true(saved.ok);
	t.deepEqual(
		saved.meta.warnings.map((warning) => warning.code),
		['save_backup_retained'],
	);
	t.true(saved.meta.warnings[0]?.message.includes(retained));
	await runtime.closeSession({ sessionId });
});

test('case-only component rename preserves the new source through staged save and reopen', async (t) => {
	const fixture = await createTempBackendProject();
	t.teardown(() => fixture.cleanup());
	const runtime = createBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
	t.true(opened.ok);
	if (!opened.ok) return;
	const sessionId = opened.data.sessionId;
	t.true(
		(
			await runtime.applyTransaction({
				sessionId,
				expectedRevision: 0,
				operations: [
					{
						kind: 'renameResource',
						selector: { packageId: 'pkg001', resourceId: 'cmp001' },
						newName: 'mainview',
					},
				],
			})
		).ok,
	);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.regex(await fs.readFile(path.join(fixture.rootDir, 'assets', 'Main', 'mainview.xml'), 'utf8'), /<component/);
	t.true((await runtime.closeSession({ sessionId })).ok);
	const reopened = await runtime.openSession({ projectPath: fixture.fairyPath });
	t.true(reopened.ok);
	if (reopened.ok) {
		t.is(reopened.data.uamFidelity, 'full');
		await runtime.closeSession({ sessionId: reopened.data.sessionId });
	}
});

test.serial('commit plus rollback failure reports recovery directories and uncertain disk state', async (t) => {
	for (const method of ['save', 'materialize']) {
		const fixture = await createTempBackendProject();
		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
		t.true(opened.ok);
		if (!opened.ok) {
			await fixture.cleanup();
			continue;
		}
		const sessionId = opened.data.sessionId;
		t.true(
			(
				await runtime.applyTransaction({
					sessionId,
					expectedRevision: 0,
					operations: [
						{
							kind: 'renameResource',
							selector: { packageId: 'pkg001', resourceId: 'cmp001' },
							newName: 'Changed',
						},
					],
				})
			).ok,
		);
		const rename = fs.rename;
		const recoveries: string[] = [];
		fs.rename = async (from, to) => {
			if (path.dirname(String(to)) === fixture.rootDir && String(from).includes('.save-')) {
				recoveries.push(path.dirname(String(from)));
				throw new Error('injected rename failure');
			}
			return rename(from, to);
		};
		try {
			const result =
				method === 'save'
					? await runtime.saveSession({ sessionId, expectedRevision: 1 })
					: await runtime.materializeSession({ sessionId, expectedRevision: 1 });
			t.false(result.ok);
			if (!result.ok && (result.error.code === 'save_partial_failure' || result.error.code === 'write_failed')) {
				t.true(result.error.diskMayBePartiallyUpdated);
				t.deepEqual([...(result.error.recoveryPaths ?? [])].sort(), [...recoveries].sort());
				t.true(result.session?.dirty);
				t.is(result.session?.lastSavedRevision, 0);
				for (const directory of result.error.recoveryPaths ?? [])
					t.true((await fs.stat(directory)).isDirectory());
			} else t.fail('expected structured write failure');
			t.true((await fs.stat(fixture.rootDir)).isDirectory(), 'the project root is never moved');
		} finally {
			fs.rename = rename;
			const backup = recoveries.find((item) => item.includes('.save-backup-'));
			if (backup) {
				for (const entry of await fs.readdir(backup))
					await fs.rename(path.join(backup, entry), path.join(fixture.rootDir, entry));
				await fs.rmdir(backup);
			}
			for (const directory of recoveries.filter((item) => item !== backup))
				await fs.rm(directory, { recursive: true, force: true });
			await runtime.closeSession({ sessionId });
			await fixture.cleanup();
		}
	}
});

test('percentage XY source sessions remain fully editable and save all four coordinates', async (t) => {
	const fixture = await createTempBackendProject();
	t.teardown(() => fixture.cleanup());
	const io = new NodeIO();
	const document = await io.readProject(fixture.fairyPath);
	const component = document.getRoot().getPackage('Main')!.getComponent('MainView')!;
	const controller = document.createController('state');
	controller.addPage(document.createControllerPage('Idle').setId('0'));
	controller.addPage(document.createControllerPage('Active').setId('1'));
	component.addController(controller);
	const values = '80,45,0.25,0.25|160,90,0.5,0.5';
	component
		.listChildren()
		.find((child) => child.getId() === 'n1')!
		.addGear(
			document
				.createGear('')
				.setGearType(1)
				.setController(controller)
				.setPages('0,1')
				.setValues(values)
				.setDefaultValue('0,0,0,0')
				.setPositionsInPercent(true),
		);
	await io.writeProject(document, fixture.fairyPath);
	const runtime = createBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	t.true(opened.ok);
	if (!opened.ok) return;
	t.is(opened.data.uamFidelity, 'full');
	const applied = await runtime.applyTransaction({
		sessionId: opened.data.sessionId,
		expectedRevision: 0,
		operations: [
			{
				kind: 'setDisplayNodeProps',
				selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
				props: { text: 'Still editable' },
			},
		],
	});
	t.true(applied.ok);
	const saved = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 });
	t.true(saved.ok);
	await runtime.closeSession({ sessionId: opened.data.sessionId });
	const reloaded = await io.readProject(fixture.fairyPath);
	const gear = reloaded
		.getRoot()
		.getPackage('Main')!
		.getComponent('MainView')!
		.listChildren()
		.find((child) => child.getId() === 'n1')!
		.listGears()[0]!;
	t.is(gear.getValues(), values);
	t.is(gear.getDefaultValue(), '0,0,0,0');
	t.true(gear.getPositionsInPercent());
});

test('saveSession success updates lastSavedRevision and clears dirty state', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;
		t.is(opened.data.uamFidelity, 'full');

		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Saved Title' },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saved = await runtime.saveSession({ sessionId: opened.data.sessionId });
		t.true(saved.ok);
		if (!saved.ok) return;
		t.is(saved.data.revision, 1);
		t.is(saved.data.lastSavedRevision, 1);
		t.false(saved.data.dirty);
	} finally {
		await fixture.cleanup();
	}
});

test('file sessions preserve display pivot and anchor through apply, save, and reload', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const componentPath = path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml');
		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;
		t.is(opened.data.uamFidelity, 'full');

		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { pivot: { x: 0.25, y: 0.5 }, pivotAsAnchor: true },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saved = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 });
		t.true(saved.ok);
		if (!saved.ok) return;
		const componentXml = await fs.readFile(componentPath, 'utf8');
		t.true(componentXml.includes('pivot="0.25,0.5"'));
		t.true(componentXml.includes('anchor="true"'));

		await runtime.closeSession({ sessionId: opened.data.sessionId });
		const reloadedRuntime = createBackendRuntime();
		const reloaded = await reloadedRuntime.openSession({ projectPath: fixture.rootDir });
		t.true(reloaded.ok);
		if (reloaded.ok) t.is(reloaded.data.uamFidelity, 'full');
	} finally {
		await fixture.cleanup();
	}
});

test('saveSession failure rolls back the Node project tree', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const failingFs = createFailingFileSystem((filePath) => filePath.endsWith(`${path.sep}package.xml`));
		const runtime = createBackendRuntime({ fileSystem: failingFs });
		const before = await fs.readFile(path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml'), 'utf8');
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;

		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Half Saved' },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saved = await runtime.saveSession({ sessionId: opened.data.sessionId });
		t.false(saved.ok);
		if (saved.ok) return;
		const failure = saved as Extract<typeof saved, { ok: false }>;
		t.is(failure.error.code, 'save_partial_failure');
		if (failure.error.code === 'save_partial_failure') {
			t.false(failure.error.diskMayBePartiallyUpdated);
			t.deepEqual(failure.error.committedPaths, []);
		}
		t.is(await fs.readFile(path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml'), 'utf8'), before);
		t.truthy(failure.session);
		t.true(failure.session?.dirty ?? false);
		t.is(failure.session?.lastSavedRevision, 0);
	} finally {
		await fixture.cleanup();
	}
});

test('materializeSession reports write_failed and keeps session dirty state stable', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const failingFs = createFailingFileSystem((filePath) => filePath.endsWith(`${path.sep}package.xml`));
		const runtime = createBackendRuntime({ fileSystem: failingFs });
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;

		const materialized = await runtime.materializeSession({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			mode: 'fullProject',
			reason: 'workspace_bootstrap',
		});
		t.false(materialized.ok);
		if (materialized.ok) return;
		const materializeFailure = materialized as Extract<typeof materialized, { ok: false }>;
		t.is(materializeFailure.error.code, 'write_failed');
		if (materializeFailure.error.code === 'write_failed') {
			t.false(materializeFailure.error.diskMayBePartiallyUpdated);
			t.true(
				materializeFailure.error.failedPaths.some((filePath) => filePath.endsWith(`${path.sep}package.xml`)),
			);
			t.is(materializeFailure.error.lastSavedRevision, 0);
			t.is(materializeFailure.error.diagnostics[0]?.operationKind, 'materializeSession');
		}
		t.false(materializeFailure.session?.dirty ?? true);
		t.is(materializeFailure.session?.lastSavedRevision, 0);
		t.is(materializeFailure.meta.diagnostics[0]?.code, 'write_failed');
	} finally {
		await fixture.cleanup();
	}
});

test('file sessions preserve component properties through UAM writeback', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const componentPath = path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml');
		const source = (await fs.readFile(componentPath, 'utf8')).replace(
			'<component ',
			'<component overflow="scroll" ',
		);
		await fs.writeFile(componentPath, source);

		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;
		t.is(opened.data.uamFidelity, 'full');

		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Saved with component properties' },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saved = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 });
		t.true(saved.ok);
		if (!saved.ok) return;
		const savedSource = await fs.readFile(componentPath, 'utf8');
		t.true(savedSource.includes('overflow="scroll"'));
		t.true(savedSource.includes('text="Saved with component properties"'));
	} finally {
		await fixture.cleanup();
	}
});

test('file sessions preserve display skew through UAM writeback', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const componentPath = path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml');
		const originalSource = await fs.readFile(componentPath, 'utf8');
		const source = originalSource.replace('<image ', '<image skew="3,4" ');
		t.not(source, originalSource);
		t.true(source.includes('skew="3,4"'));
		await fs.writeFile(componentPath, source);

		const runtime = createBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;
		t.is(opened.data.uamFidelity, 'full');

		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Saved with skew' },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saved = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 });
		t.true(saved.ok);
		const savedSource = await fs.readFile(componentPath, 'utf8');
		t.true(savedSource.includes('skew="3,4"'));
		t.true(savedSource.includes('text="Saved with skew"'));
	} finally {
		await fixture.cleanup();
	}
});

test('saveSession serializes a concurrent transaction behind the saved revision', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const base = createNodeBackendFileSystem();
		let releaseWrite = (): void => undefined;
		const writeGate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		let signalWriteStarted = (): void => undefined;
		const writeStarted = new Promise<void>((resolve) => {
			signalWriteStarted = resolve;
		});
		let delayNextWrite = true;
		const delayedFileSystem = {
			...base,
			runProjectWriteTransaction: undefined,
			async writeFile(filePath: string, content: string): Promise<void> {
				if (delayNextWrite) {
					delayNextWrite = false;
					signalWriteStarted();
					await writeGate;
				}
				await base.writeFile(filePath, content);
			},
		};
		const runtime = createBackendRuntime({ fileSystem: delayedFileSystem });
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;

		const first = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Saved revision' },
				},
			],
		});
		t.true(first.ok);
		if (!first.ok) return;

		const saving = runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: 1 });
		await writeStarted;
		let transactionSettled = false;
		const applying = runtime
			.applyTransaction({
				sessionId: opened.data.sessionId,
				expectedRevision: 1,
				operations: [
					{
						kind: 'setDisplayNodeProps',
						selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
						props: { text: 'Queued revision' },
					},
				],
			})
			.finally(() => {
				transactionSettled = true;
			});
		await Promise.resolve();
		t.false(transactionSettled);

		releaseWrite();
		const saved = await saving;
		const second = await applying;
		t.true(saved.ok);
		if (saved.ok) {
			t.is(saved.data.revision, 1);
			t.is(saved.data.lastSavedRevision, 1);
			t.false(saved.data.dirty);
		}
		t.true(second.ok);
		if (second.ok) {
			t.is(second.data.revision, 2);
			t.is(second.data.lastSavedRevision, 1);
			t.true(second.data.dirty);
		}

		const componentXml = await fs.readFile(path.join(fixture.rootDir, 'assets', 'Main', 'MainView.xml'), 'utf8');
		t.true(componentXml.includes('Saved revision'));
		t.false(componentXml.includes('Queued revision'));
	} finally {
		await fixture.cleanup();
	}
});

test('closeSession waits for an in-flight save before releasing its lock', async (t) => {
	const fixture = await createTempBackendProject();
	try {
		const base = createNodeBackendFileSystem();
		let releaseWrite = (): void => undefined;
		const writeGate = new Promise<void>((resolve) => {
			releaseWrite = resolve;
		});
		let signalWriteStarted = (): void => undefined;
		const writeStarted = new Promise<void>((resolve) => {
			signalWriteStarted = resolve;
		});
		let delayNextWrite = true;
		const delayedFileSystem = {
			...base,
			runProjectWriteTransaction: undefined,
			async writeFile(filePath: string, content: string): Promise<void> {
				if (delayNextWrite) {
					delayNextWrite = false;
					signalWriteStarted();
					await writeGate;
				}
				await base.writeFile(filePath, content);
			},
		};
		const runtime = createBackendRuntime({ fileSystem: delayedFileSystem });
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		t.true(opened.ok);
		if (!opened.ok) return;
		const applied = await runtime.applyTransaction({
			sessionId: opened.data.sessionId,
			expectedRevision: 0,
			operations: [
				{
					kind: 'setDisplayNodeProps',
					selector: { packageId: 'pkg001', componentResourceId: 'cmp001', displayNodeId: 'n1' },
					props: { text: 'Saved before close' },
				},
			],
		});
		t.true(applied.ok);
		if (!applied.ok) return;

		const saving = runtime.saveSession({ sessionId: opened.data.sessionId });
		await writeStarted;
		let closeSettled = false;
		const closing = runtime.closeSession({ sessionId: opened.data.sessionId }).finally(() => {
			closeSettled = true;
		});
		await Promise.resolve();
		t.false(closeSettled);
		const lockPath = path.join(
			path.dirname(fixture.rootDir),
			`.${path.basename(fixture.rootDir)}.openfairygui.backend.lock`,
		);
		await fs.stat(lockPath);

		releaseWrite();
		t.true((await saving).ok);
		t.true((await closing).ok);
		await t.throwsAsync(fs.stat(lockPath));
	} finally {
		await fixture.cleanup();
	}
});

const moveImage = {
	kind: 'relocateResource',
	selector: { packageId: 'source01', resourceId: 'icon' },
	destination: { packageId: 'target01', path: '/moved/' },
} as const;
const moveLocal = { kind: 'moveResource', selector: moveImage.selector, toPath: '/moved/' } as const;
const finalMove = { ...moveLocal, selector: { packageId: 'target01', resourceId: 'icon' }, toPath: '/final/' } as const;
const png = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVR4nGP4z8DwHx9mGBkKAMLXf4EvceABAAAAAElFTkSuQmCC',
	'base64',
);
async function moveFixture() {
	const fixture = await createTempBackendProject();
	const assets = path.join(fixture.rootDir, 'assets');
	await fs.rm(assets, { recursive: true });
	await fs.writeFile(fixture.fairyPath, '<projectDescription id="move" type="Unity" version="3.0"/>');
	for (const name of ['source', 'target']) {
		const dir = path.join(assets, name);
		await fs.mkdir(dir, { recursive: true });
		const entries =
			name === 'source'
				? '<image id="icon" name="icon.png" path="/" exported="true"/><component id="panel" name="Panel.xml" path="/" exported="true"/><component id="host" name="Host.xml" path="/" exported="true"/>'
				: '';
		await fs.writeFile(
			path.join(dir, 'package.xml'),
			`<packageDescription id="${name}01"><resources>${entries}</resources></packageDescription>`,
		);
	}
	const dir = path.join(assets, 'source');
	await fs.writeFile(path.join(dir, 'icon.png'), png);
	await fs.writeFile(
		path.join(dir, 'Panel.xml'),
		'<component size="8,8" extention="Button"><displayList/><Button/></component>',
	);
	await fs.writeFile(
		path.join(dir, 'Host.xml'),
		`<component size="8,8"><controller name="state" pages="0,up,1,down" selected="0"/><displayList>
		<image id="n0" name="image" xy="0,0" src="icon" fileName="icon.png"/>
		<loader id="n1" name="icon" xy="0,0" size="8,8" url="ui://source01icon"><gearIcon controller="state" pages="1" values="ui://source01icon" default="ui://source01icon"/></loader>
		<list id="n2" name="list" xy="0,0" size="8,8" defaultItem="ui://source01panel"><item title="A" icon="ui://source01icon" selectedIcon="ui://source01icon"/></list>
		<component id="n3" name="button" xy="0,0" src="panel" fileName="Panel.xml"><Button title="A" icon="ui://source01icon" selectedIcon="ui://source01icon"/></component>
	</displayList><transition name="Icons"><item time="0" type="Icon" target="n1" value="ui://source01icon"/></transition></component>`,
	);
	return fixture;
}

async function snapshot(root: string) {
	const files: Record<string, string> = {};
	for (const entry of await fs.readdir(root, { recursive: true })) {
		const file = path.join(root, entry);
		files[entry] = (await fs.stat(file)).isDirectory() ? 'directory' : (await fs.readFile(file)).toString('base64');
	}
	return files;
}

test('move saves and reopens image, Gear, list and instance references', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.is(opened.data.uamFidelity, 'full');
	const transaction = { sessionId, expectedRevision: 0, operations: [moveImage] };
	const preview = await runtime.preflightTransaction(transaction);
	t.true(preview.ok, JSON.stringify(preview));
	const applied = await runtime.applyTransaction(transaction);
	assert(applied.ok, JSON.stringify(applied));
	t.false((await runtime.applyTransaction(transaction)).ok);
	const validation = runtime.validateSession({ sessionId });
	assert(validation.ok);
	t.like(validation.data, { status: 'valid', complete: true });
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	await runtime.closeSession({ sessionId });
	const reopened = await runtime.openSession({ projectPath: fixture.fairyPath });
	assert(reopened.ok);
	t.is(reopened.data.uamFidelity, 'full');
	const check = runtime.validateSession({ sessionId: reopened.data.sessionId });
	assert(check.ok);
	t.like(check.data, { status: 'valid', complete: true });
	await runtime.closeSession({ sessionId: reopened.data.sessionId });
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const host = project.packages.find((p) => p.id === 'source01')!.resources.find((r) => r.id === 'host');
	assert(host?.kind === 'component');
	const [image, loader, list, instance] = host.component.displayList;
	const icon = 'ui://target01icon';
	t.deepEqual(host.component.transitions[0]?.items[0]?.startValue, [icon]);
	t.like(image, { resource: { packageId: 'target01', resourceId: 'icon' }, fileName: 'moved/icon.png' });
	t.like(loader, { url: icon, gears: [{ kind: 'icon', states: [{ value: { icon } }], defaultValue: { icon } }] });
	t.like(list, { defaultItem: 'ui://source01panel', listItems: [{ icon, selectedIcon: icon }] });
	t.like(instance, { resource: { resourceId: 'panel' }, instanceProperties: { icon, selectedIcon: icon } });
	t.deepEqual(await fs.readFile(path.join(fixture.rootDir, 'assets/target/moved/icon.png')), png);
	await t.throwsAsync(fs.stat(path.join(fixture.rootDir, 'assets/source/icon.png')), { code: 'ENOENT' });
});

test('failed move leaves source intact', async (t) => {
	for (const failure of ['write', 'delete']) {
		const fixture = await moveFixture();
		t.teardown(() => fixture.cleanup());
		const root = fixture.rootDir;
		const before = await snapshot(root);
		let injected = false;
		const base = createNodeBackendFileSystem();
		const runtime = createNodeBackendRuntime({
			verifyResourceMove: () => 'clear',
			fileSystem: {
				...base,
				runProjectWriteTransaction: (projectRoot, write) =>
					base.runProjectWriteTransaction!(projectRoot, (staged) =>
						write({
							...staged,
							async writeFileRaw(file, data) {
								if (
									!injected &&
									failure === 'write' &&
									file === path.join(root, 'assets/target/moved/icon.png')
								) {
									injected = true;
									throw new Error('destination write failed');
								}
								await staged.writeFileRaw(file, data);
							},
							async unlink(file) {
								if (
									!injected &&
									failure === 'delete' &&
									file === path.join(root, 'assets/source/icon.png')
								) {
									injected = true;
									throw new Error('source removal failed');
								}
								await staged.unlink(file);
							},
						}),
					),
			},
		});
		const opened = await runtime.openSession({ projectPath: root });
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		const result = await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] });
		assert(result.ok, JSON.stringify(result));
		const saved = await runtime.saveSession({ sessionId, expectedRevision: 1 });
		t.true(injected);
		t.like(saved, {
			ok: false,
			error: { code: 'save_partial_failure', diskMayBePartiallyUpdated: false },
			session: { dirty: true, lastSavedRevision: 0 },
		});
		t.deepEqual(await snapshot(root), before);
		// A failed staged write must neither claim its destination nor forget the original source.
		const foreign = path.join(root, 'assets/target/moved/icon.png');
		await fs.mkdir(path.dirname(foreign));
		await fs.writeFile(foreign, 'not owned');
		t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 1, operations: [finalMove] })).ok);
		t.true((await runtime.saveSession({ sessionId, expectedRevision: 2 })).ok);
		t.is(await fs.readFile(foreign, 'utf8'), 'not owned');
		await t.throwsAsync(fs.stat(path.join(root, 'assets/source/icon.png')), { code: 'ENOENT' });
		await runtime.closeSession({ sessionId });
	}
});

test('raw moves require independent host clearance on preflight, apply and every persistent write', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const before = await snapshot(fixture.rootDir);
	for (const verifyResourceMove of [
		undefined,
		() => 'unknown' as const,
		() => 'referenced' as const,
		() => {
			throw new Error('unavailable');
		},
	]) {
		const runtime = createNodeBackendRuntime({ verifyResourceMove });
		const opened = await runtime.openSession({ projectPath: fixture.rootDir });
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		for (const op of [
			moveImage,
			moveLocal,
			{
				kind: 'moveComponent',
				selector: { packageId: 'source01', componentResourceId: 'host' },
				toPackageId: 'target01',
				toIndex: 0,
			} as const,
			{ ...moveImage, external: 'clear' },
		]) {
			const transaction = { sessionId, expectedRevision: 0, external: 'clear', operations: [op] };
			t.false((await runtime.preflightTransaction(transaction)).ok);
			t.like(await runtime.applyTransaction(transaction), { ok: false, session: { dirty: false, revision: 0 } });
		}
		await runtime.closeSession({ sessionId });
	}
	let clear = true;
	const phases: string[] = [];
	const runtime = createNodeBackendRuntime({
		verifyResourceMove: (input) => {
			phases.push(`${input.phase}:${input.revision}`);
			return clear ? 'clear' : 'unknown';
		},
	});
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	const transaction = { sessionId, expectedRevision: 0, operations: [moveLocal] };
	t.true((await runtime.preflightTransaction(transaction)).ok);
	t.true((await runtime.applyTransaction(transaction)).ok);
	t.true(
		(
			await runtime.applyTransaction({
				sessionId,
				expectedRevision: 1,
				operations: [{ kind: 'setResourceFavorite', selector: moveLocal.selector, favorite: true }],
			})
		).ok,
	);
	clear = false;
	for (const method of ['saveSession', 'materializeSession'] as const)
		t.false((await runtime[method]({ sessionId, expectedRevision: 2 })).ok);
	t.true(phases.includes('save:2') && phases.includes('materialize:2'));
	t.deepEqual(await snapshot(fixture.rootDir), before);
	await runtime.closeSession({ sessionId });
});

test('scratch opt-in is host-only, bound to one adapter and cannot authorize export', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const before = await snapshot(fixture.rootDir);
	const fileSystem = createNodeBackendFileSystem();
	const scratch = { ...fileSystem, runProjectWriteTransaction: undefined };
	const storage = { fileSystem, fairyPath: fixture.fairyPath };
	const runtime = createNodeBackendRuntime({ isolatedScratchFileSystem: scratch });
	for (const binding of [undefined, storage, { ...storage, fileSystem: scratch }]) {
		const opened = runtime.openProjectSession({ project, storage: binding });
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		const input = { sessionId, expectedRevision: 0, operations: [moveLocal], isolatedScratchFileSystem: true };
		t.false((await runtime.applyTransaction({ ...input, operations: [moveImage] })).ok);
		const result = await runtime.applyTransaction(input);
		t.is(result.ok, binding?.fileSystem === scratch);
		if (result.ok) t.false((await runtime.materializeSession({ sessionId, expectedRevision: 1, storage })).ok);
		await runtime.closeSession({ sessionId });
	}
	t.deepEqual(await snapshot(fixture.rootDir), before);
});

test('untracked move destination blocks the staged commit without overwriting either file', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	const target = path.join(fixture.rootDir, 'assets/target/moved/icon.png');
	await fs.mkdir(path.dirname(target));
	await fs.writeFile(target, 'untracked');
	const before = await snapshot(fixture.rootDir);
	for (const method of ['saveSession', 'materializeSession'] as const) {
		t.false((await runtime[method]({ sessionId, expectedRevision: 1 })).ok);
		t.deepEqual(await snapshot(fixture.rootDir), before);
	}
	await fs.unlink(target);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.true((await runtime.materializeSession({ sessionId, expectedRevision: 1 })).ok);
	await runtime.closeSession({ sessionId });
});

test('same-ID delete and add cannot disguise a cross-package move in either order or across saves', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const source = project.packages.find((p) => p.id === 'source01')!;
	const target = project.packages.find((p) => p.id === 'target01')!;
	const panel = source.resources.find((r) => r.id === 'panel')!;
	assert(panel.kind === 'component');
	source.resources = [panel];
	const remove = {
		kind: 'removeComponent',
		selector: { packageId: source.id, componentResourceId: panel.id },
	} as const;
	const add = { kind: 'addComponent', selector: { packageId: target.id }, component: panel, atIndex: 0 } as const;
	const addPackage = {
		kind: 'addPackage',
		package: { ...target, id: 'third', name: 'Third', resources: [panel] },
		atIndex: 0,
	} satisfies UamTransactionOperation;
	const removePackage = { kind: 'removePackage', selector: { packageId: source.id } } as const;
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	for (const pair of [
		[remove, add],
		[add, remove],
		[removePackage, addPackage],
		[addPackage, removePackage],
	] satisfies UamTransactionOperation[][]) {
		const opened = runtime.openProjectSession({ project });
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		const input = { sessionId, expectedRevision: 0, operations: pair };
		t.like(await runtime.preflightTransaction(input), { ok: false, error: { code: 'resource_move_blocked' } });
		t.like(await runtime.applyTransaction(input), {
			ok: false,
			error: { code: 'resource_move_blocked' },
			session: { revision: 0 },
		});
		t.true((await runtime.applyTransaction({ ...input, operations: [pair[0]!] })).ok);
		const folder = await createTempBackendProject();
		t.teardown(() => folder.cleanup());
		t.true(
			(
				await runtime.materializeSession({
					sessionId,
					expectedRevision: 1,
					storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: folder.fairyPath },
				})
			).ok,
		);
		t.like(await runtime.applyTransaction({ ...input, expectedRevision: 1, operations: [pair[1]!] }), {
			ok: false,
			error: { code: 'resource_move_blocked' },
			session: { revision: 1 },
		});
		await runtime.closeSession({ sessionId });
	}
	target.resources = [structuredClone(panel)];
	const opened = runtime.openProjectSession({ project });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [remove] })).ok);
	t.true(
		(
			await runtime.applyTransaction({
				sessionId,
				expectedRevision: 1,
				operations: [{ ...add, selector: { packageId: source.id } }],
			})
		).ok,
	);
	await runtime.closeSession({ sessionId });
});

test('move requires transactional storage even with a verifier and repeated clearance before materialization', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const before = await snapshot(fixture.rootDir);
	const fileSystem = createNodeBackendFileSystem();
	const runtime = createNodeBackendRuntime({
		verifyResourceMove: (input) => (input.fileSystem ? 'referenced' : 'clear'),
	});
	const opened = runtime.openProjectSession({ project });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	t.false(
		(
			await runtime.materializeSession({
				sessionId,
				expectedRevision: 1,
				storage: { fileSystem, fairyPath: fixture.fairyPath },
			})
		).ok,
	);
	await runtime.closeSession({ sessionId });
	const nonTransactional = createNodeBackendRuntime({
		fileSystem: { ...fileSystem, runProjectWriteTransaction: undefined },
		verifyResourceMove: () => 'clear',
	});
	const bound = await nonTransactional.openSession({ projectPath: fixture.rootDir });
	assert(bound.ok);
	t.false(
		(
			await nonTransactional.applyTransaction({
				sessionId: bound.data.sessionId,
				expectedRevision: 0,
				operations: [moveImage],
			})
		).ok,
	);
	await nonTransactional.closeSession({ sessionId: bound.data.sessionId });
	t.deepEqual(await snapshot(fixture.rootDir), before);
});

test('directory batch moves the component and image together and reopens qualified consumers', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const operations = [moveImage, { ...moveImage, selector: { ...moveImage.selector, resourceId: 'panel' } }];
	const seen: string[] = [];
	const runtime = createNodeBackendRuntime({
		verifyResourceMove: (input) => {
			seen.push(`${input.phase}:${input.revision}:${input.operations.length}`);
			input.project.packages.length = 0;
			input.operations.length = 0;
			return 'clear';
		},
	});
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	const tx = { sessionId, expectedRevision: 0, operations };
	t.true((await runtime.preflightTransaction(tx)).ok);
	t.true((await runtime.applyTransaction(tx)).ok);
	t.false((await runtime.saveSession({ sessionId })).ok);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.deepEqual(seen, ['preflight:0:2', 'apply:0:2', 'save:1:2']);
	await runtime.closeSession({ sessionId });
	const reopened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(reopened.ok);
	t.is(reopened.data.uamFidelity, 'full');
	t.like(runtime.validateSession({ sessionId: reopened.data.sessionId }), {
		ok: true,
		data: { complete: true, status: 'valid' },
	});
	await runtime.closeSession({ sessionId: reopened.data.sessionId });
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const host = project.packages.find((p) => p.id === 'source01')!.resources.find((r) => r.id === 'host');
	assert(host?.kind === 'component');
	t.like(host.component.displayList[2], {
		defaultItem: 'ui://target01panel',
		listItems: [{ icon: 'ui://target01icon' }],
	});
	t.like(host.component.displayList[3], {
		resource: { packageId: 'target01', resourceId: 'panel' },
		fileName: 'moved/Panel.xml',
		instanceProperties: { icon: 'ui://target01icon' },
	});
	for (const name of ['icon.png', 'Panel.xml']) {
		await t.throwsAsync(fs.stat(path.join(fixture.rootDir, 'assets/source', name)), { code: 'ENOENT' });
		t.true((await fs.stat(path.join(fixture.rootDir, 'assets/target/moved', name))).isFile());
	}
});

test('scratch saves do not clear move obligations for another adapter', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const output = await moveFixture();
	t.teardown(() => output.cleanup());
	const before = await snapshot(output.rootDir);
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const scratch = createNodeBackendFileSystem();
	const runtime = createNodeBackendRuntime({ isolatedScratchFileSystem: scratch });
	const opened = runtime.openProjectSession({
		project,
		storage: { fileSystem: scratch, fairyPath: fixture.fairyPath },
	});
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.true((await runtime.materializeSession({ sessionId, expectedRevision: 0 })).ok);
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveLocal] })).ok);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	const reloaded = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const host = reloaded.packages.find((p) => p.id === 'source01')!.resources.find((r) => r.id === 'host');
	assert(host?.kind === 'component');
	t.like(host.component.displayList[0], { fileName: 'moved/icon.png', resource: { resourceId: 'icon' } });
	t.deepEqual(await fs.readFile(path.join(fixture.rootDir, 'assets/source/moved/icon.png')), png);
	await t.throwsAsync(fs.stat(path.join(fixture.rootDir, 'assets/source/icon.png')), { code: 'ENOENT' });
	t.like(
		await runtime.materializeSession({
			sessionId,
			expectedRevision: 1,
			storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: output.fairyPath },
		}),
		{ ok: false, error: { code: 'resource_move_blocked' } },
	);
	t.deepEqual(await snapshot(output.rootDir), before);
	await runtime.closeSession({ sessionId });
});

test('a resource loss marker denies moves before revision or disk changes even with a verifier', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const descriptor = path.join(fixture.rootDir, 'assets/source/package.xml');
	const xml = await fs.readFile(descriptor, 'utf8');
	await fs.writeFile(descriptor, xml.replace('<image ', '<image disableTrim="true" '));
	const before = await snapshot(fixture.rootDir);
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	t.is(opened.data.uamFidelity, 'unsupported');
	const sessionId = opened.data.sessionId;
	for (const operation of [moveImage, moveLocal]) {
		const input = { sessionId, expectedRevision: 0, operations: [operation] };
		t.false((await runtime.preflightTransaction(input)).ok);
		t.like(await runtime.applyTransaction(input), { ok: false, session: { revision: 0, dirty: false } });
	}
	t.like(await runtime.saveSession({ sessionId, expectedRevision: 0 }), {
		ok: false,
		error: { code: 'uam_fidelity_unsupported' },
	});
	t.deepEqual(await snapshot(fixture.rootDir), before);
	await runtime.closeSession({ sessionId });
});

for (const method of ['saveSession', 'materializeSession'] as const) {
	test(`${method} removes only persisted sources, not intermediate files, folders or branches`, async (t) => {
		const fixture = await moveFixture();
		t.teardown(() => fixture.cleanup());
		const root = fixture.rootDir;
		const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
		const opened = await runtime.openSession({ projectPath: root });
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		t.teardown(() => runtime.closeSession({ sessionId }));
		const untracked = path.join(root, 'assets/target/moved/icon.png');
		await fs.mkdir(path.dirname(untracked));
		await fs.writeFile(untracked, 'untracked');
		const empty = path.join(root, 'assets/target/empty');
		const branch = path.join(root, 'assets_unused');
		await fs.mkdir(empty);
		await fs.mkdir(branch);
		const selector = { packageId: 'target01' };
		const operations: UamTransactionOperation[] = [
			moveImage,
			finalMove,
			{ kind: 'addResourceFolder', selector, path: '/empty/' },
			{ kind: 'removeResourceFolder', selector: { ...selector, path: '/empty/' } },
			{ kind: 'addBranch', branch: 'unused' },
			{ kind: 'removeBranch', selector: { branch: 'unused' } },
		];
		for (const [expectedRevision, op] of operations.entries()) {
			const applied = await runtime.applyTransaction({ sessionId, expectedRevision, operations: [op] });
			assert(applied.ok, JSON.stringify(applied));
		}
		const saved = await runtime[method]({ sessionId, expectedRevision: operations.length });
		assert(saved.ok, JSON.stringify(saved));
		t.is(await fs.readFile(untracked, 'utf8'), 'untracked');
		t.true((await fs.stat(empty)).isDirectory());
		t.true((await fs.stat(branch)).isDirectory());
		t.deepEqual(await fs.readFile(path.join(root, 'assets/target/final/icon.png')), png);
		await t.throwsAsync(fs.stat(path.join(root, 'assets/source/icon.png')), { code: 'ENOENT' });
	});
}

test('binding an in-memory project to storage does not own pre-existing source bytes', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const original = path.join(fixture.rootDir, 'assets/source/icon.png');
	await fs.writeFile(original, 'untracked');
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = runtime.openProjectSession({
		project,
		storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: fixture.fairyPath },
	});
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.is(await fs.readFile(original, 'utf8'), 'untracked');
});

test('materialize remembers only successful writes per adapter and resolved fairy path, without rebinding', async (t) => {
	const first = await moveFixture();
	const second = await moveFixture();
	t.teardown(() => first.cleanup());
	t.teardown(() => second.cleanup());
	const project = await readProjectAsUam(new NodeIO(), first.fairyPath, { hydrateResourceBytes: true });
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = runtime.openProjectSession({ project, canonicalProjectPath: first.fairyPath });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const fileSystem = createNodeBackendFileSystem();
	const materialize = { sessionId, fileSystem, expectedRevision: 1 };
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	t.true((await runtime.materializeSession(materialize)).ok);
	t.true((await runtime.materializeSession(materialize)).ok);
	t.false((await runtime.materializeSession({ ...materialize, fileSystem: createNodeBackendFileSystem() })).ok);
	const target = path.join(second.rootDir, 'assets/target/moved/icon.png');
	await fs.mkdir(path.dirname(target));
	await fs.writeFile(target, 'foreign');
	const storage = { fileSystem, fairyPath: second.fairyPath };
	t.false((await runtime.materializeSession({ ...materialize, storage })).ok);
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 1, operations: [finalMove] })).ok);
	t.true((await runtime.materializeSession({ ...materialize, expectedRevision: 2, storage })).ok);
	t.is(await fs.readFile(target, 'utf8'), 'foreign');
	t.true(
		(
			await runtime.materializeSession({
				...materialize,
				expectedRevision: 2,
				storage: { fileSystem, fairyPath: first.fairyPath },
			})
		).ok,
	);
	await t.throwsAsync(fs.stat(path.join(first.rootDir, 'assets/target/moved/icon.png')), { code: 'ENOENT' });
	t.deepEqual(await fs.readFile(path.join(first.rootDir, 'assets/target/final/icon.png')), png);
});

test('unprovable scratch history cannot export a silently rebound legacy component even with clearance', async (t) => {
	const fixture = await moveFixture();
	const output = await moveFixture();
	t.teardown(() => fixture.cleanup());
	t.teardown(() => output.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const source = project.packages.find((p) => p.id === 'source01')!;
	const target = project.packages.find((p) => p.id === 'target01')!;
	const host = source.resources.find((r) => r.id === 'host')!;
	const image = source.resources.find((r) => r.id === 'icon')!;
	assert(host.kind === 'component' && image.kind === 'image');
	const child = host.component.displayList[0]!;
	assert(child.kind === 'image');
	child.fileName = '';
	host.component.displayList = [child];
	host.component.transitions = [];
	target.resources.push({ ...structuredClone(image), name: 'other', fileName: 'other.png' });
	const scratch = createNodeBackendFileSystem();
	const runtime = createNodeBackendRuntime({ isolatedScratchFileSystem: scratch, verifyResourceMove: () => 'clear' });
	const opened = runtime.openProjectSession({
		project,
		storage: { fileSystem: scratch, fairyPath: fixture.fairyPath },
	});
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const before = await snapshot(output.rootDir);
	const operation = {
		kind: 'moveComponent',
		selector: { packageId: source.id, componentResourceId: host.id },
		toPackageId: target.id,
		toIndex: 0,
	} as const;
	const applied = await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [operation] });
	assert(applied.ok, JSON.stringify(applied));
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	t.like(
		await runtime.materializeSession({
			sessionId,
			expectedRevision: 1,
			storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: output.fairyPath },
		}),
		{ ok: false, error: { code: 'resource_move_blocked' } },
	);
	t.deepEqual(await snapshot(output.rootDir), before);
});

for (const initial of ['collision', 'added'] as const) {
	test(`guarded transfers reconcile ${initial} membership across saves`, async (t) => {
		const fixture = await moveFixture();
		t.teardown(() => fixture.cleanup());
		const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
		const a = project.packages.find((p) => p.id === 'source01')!;
		const b = project.packages.find((p) => p.id === 'target01')!;
		const c = { ...b, id: 'third', name: 'Third', resources: [] };
		project.packages.push(c);
		const panel = a.resources.find((r) => r.id === 'panel')!;
		assert(panel.kind === 'component');
		a.resources = initial === 'added' ? [] : [panel];
		b.resources = structuredClone(a.resources);
		const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
		const opened = runtime.openProjectSession({
			project,
			storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: fixture.fairyPath },
		});
		assert(opened.ok);
		const sessionId = opened.data.sessionId;
		t.teardown(() => runtime.closeSession({ sessionId }));
		const add = (packageId: string) =>
			({ kind: 'addComponent', selector: { packageId }, component: panel, atIndex: 0 }) as const;
		const remove = (packageId: string) =>
			({ kind: 'removeComponent', selector: { packageId, componentResourceId: panel.id } }) as const;
		const apply = (expectedRevision: number, operation: UamTransactionOperation) =>
			runtime.applyTransaction({ sessionId, expectedRevision, operations: [operation] });
		t.true((await runtime.materializeSession({ sessionId, expectedRevision: 0 })).ok);
		const [from, to] = initial === 'collision' ? ([b, a] as const) : ([a, b] as const);
		t.true((await apply(0, initial === 'collision' ? remove(a.id) : add(a.id))).ok);
		t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
		const moved = await apply(1, {
			kind: 'relocateResource',
			selector: { packageId: from.id, resourceId: panel.id },
			destination: { packageId: to.id, path: '/' },
		});
		assert(moved.ok, JSON.stringify(moved));
		t.true((await runtime.saveSession({ sessionId, expectedRevision: 2 })).ok);
		t.true((await apply(2, remove(to.id))).ok);
		if (initial === 'collision')
			t.like(await apply(3, add(c.id)), {
				ok: false,
				error: { code: 'resource_move_blocked' },
				session: { revision: 3 },
			});
		else t.true((await apply(3, add(a.id))).ok);
	});
}

test('an image alias cannot steal a rewritten name URL after save and reopen', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const hostPath = path.join(fixture.rootDir, 'assets/source/Host.xml');
	await fs.writeFile(
		hostPath,
		(await fs.readFile(hostPath, 'utf8')).replace('url="ui://source01icon"', 'url="ui://source/icon"'),
	);
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const image = project.packages.find((p) => p.id === 'source01')!.resources.find((r) => r.id === 'icon')!;
	assert(image.kind === 'image');
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	delete image.sourcePath;
	const added = await runtime.applyTransaction({
		sessionId,
		expectedRevision: 0,
		operations: [
			{
				kind: 'addResource',
				selector: { packageId: 'target01' },
				resource: { ...image, id: 'other', name: 'Alias', path: '/existing/' },
				atIndex: 0,
			},
		],
	});
	assert(added.ok, JSON.stringify(added));
	const input = { sessionId, expectedRevision: 1, operations: [moveImage] };
	t.false((await runtime.preflightTransaction(input)).ok);
	t.like(await runtime.applyTransaction(input), { ok: false, session: { revision: 1 } });
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	const reopened = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const host = reopened.packages.find((p) => p.id === 'source01')!.resources.find((r) => r.id === 'host')!;
	assert(host.kind === 'component');
	t.like(host.component.displayList[1], { url: 'ui://source/icon' });
	t.like(reopened.packages.find((p) => p.id === 'target01')!.resources[0], { name: 'icon', id: 'other' });
});

test('a hydrated bitmap glyph blocks relocation even with independently clear external references', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const folder = path.join(fixture.rootDir, 'assets/source');
	const descriptor = path.join(folder, 'package.xml');
	await fs.writeFile(
		descriptor,
		(await fs.readFile(descriptor, 'utf8')).replace(
			'</resources>',
			'<font id="face" name="number3.fnt" path="/" exported="true"/></resources>',
		),
	);
	await fs.writeFile(
		path.join(folder, 'number3.fnt'),
		'info creator=UIBuilder\ncommon lineHeight=0\nchar id=48 img=icon xoffset=0 yoffset=0 xadvance=33\n',
	);
	const before = await snapshot(fixture.rootDir);
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	t.is(opened.data.uamFidelity, 'full');
	const input = { sessionId, expectedRevision: 0, operations: [moveImage] };
	t.false((await runtime.preflightTransaction(input)).ok);
	t.like(await runtime.applyTransaction(input), { ok: false, session: { revision: 0, dirty: false } });
	t.deepEqual(await snapshot(fixture.rootDir), before);
});

test('ownership follows written managed files, not unused names or unhydrated binary declarations', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const source = project.packages.find((p) => p.id === 'source01')!;
	const file = (name: string) => path.join(fixture.rootDir, 'assets/source', name);
	for (const name of ['unused.bin', 'unhydrated.bin']) await fs.writeFile(file(name), 'untracked');
	const asset = {
		kind: 'misc' as const,
		id: 'owned',
		name: 'owned',
		path: '/',
		file: 'owned.bin',
		fileName: 'unused.bin',
		sourceBytes: new Uint8Array([1, 2, 3]),
		branch: '',
		branchItemIds: [],
		exported: true,
		favorite: false,
	};
	source.resources.push(asset, {
		...asset,
		id: 'skipped',
		name: 'skipped',
		file: 'unhydrated.bin',
		fileName: undefined,
		sourceBytes: null,
	});
	const runtime = createNodeBackendRuntime();
	const opened = runtime.openProjectSession({
		project,
		storage: { fileSystem: createNodeBackendFileSystem(), fairyPath: fixture.fairyPath },
	});
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const saved = await runtime.materializeSession({ sessionId, expectedRevision: 0 });
	assert(saved.ok, JSON.stringify(saved));
	t.deepEqual(await fs.readFile(file('owned.bin')), Buffer.from([1, 2, 3]));
	t.false(captureProjectSources(project).files.has(`${source.id}/skipped`));
	const removed = await runtime.applyTransaction({
		sessionId,
		expectedRevision: 0,
		operations: [{ kind: 'removeResource', selector: { packageId: source.id, resourceId: 'owned' } }],
	});
	assert(removed.ok, JSON.stringify(removed));
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
	for (const name of ['unused.bin', 'unhydrated.bin']) t.is(await fs.readFile(file(name), 'utf8'), 'untracked');
	await t.throwsAsync(fs.stat(file('owned.bin')), { code: 'ENOENT' });
});

function glyphBytes(imageId: string) {
	return new TextEncoder().encode(
		`info creator=UIBuilder\ncommon lineHeight=0\nchar id=48 img=${imageId} xoffset=0 yoffset=0 xadvance=33\n`,
	);
}

async function addGlyphFont(root: string, name: string, imageId: string) {
	const folder = path.join(root, 'assets', name);
	const descriptor = path.join(folder, 'package.xml');
	const xml = await fs.readFile(descriptor, 'utf8');
	await fs.writeFile(
		descriptor,
		xml.replace(
			'</resources>',
			'<image id="other" name="other.png" path="/" exported="true"/><font id="face" name="number3.fnt" path="/" exported="true"/></resources>',
		),
	);
	await fs.writeFile(path.join(folder, 'other.png'), png);
	await fs.writeFile(path.join(folder, 'number3.fnt'), glyphBytes(imageId));
}

function replaceGlyphBytes(packageId: string, sourceBytes: Uint8Array) {
	return {
		kind: 'replaceResourceBytes',
		selector: { packageId, resourceId: 'face' },
		sourceBytes,
	} as const;
}

test('image transfer rejects restored glyph bytes across revisions without changing session or disk', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	await addGlyphFont(fixture.rootDir, 'source', 'icon');
	const before = await snapshot(fixture.rootDir);
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const selector = { packageId: 'source01', resourceId: 'face' };
	const original = runtime.readResourceBytes({ sessionId, expectedRevision: 0, selector });
	assert(original.ok);
	t.deepEqual(original.data.sourceBytes, glyphBytes('icon'));
	t.true(
		(
			await runtime.applyTransaction({
				sessionId,
				expectedRevision: 0,
				operations: [replaceGlyphBytes('source01', glyphBytes('other'))],
			})
		).ok,
	);
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 1, operations: [moveImage] })).ok);
	const restore = {
		sessionId,
		expectedRevision: 2,
		operations: [replaceGlyphBytes('source01', original.data.sourceBytes)],
	};
	for (const method of ['preflightTransaction', 'applyTransaction'] as const) {
		t.like(await runtime[method](restore), {
			ok: false,
			error: { code: 'resource_move_blocked' },
			session: { revision: 2, lastSavedRevision: 0, dirty: true },
		});
	}
	const current = runtime.readResourceBytes({ sessionId, expectedRevision: 2, selector });
	assert(current.ok);
	t.deepEqual(current.data.sourceBytes, glyphBytes('other'));
	t.deepEqual(await snapshot(fixture.rootDir), before);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 2 })).ok);
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 2, operations: [finalMove] })).ok);
	t.true((await runtime.materializeSession({ sessionId, expectedRevision: 3 })).ok);
	t.like(await runtime.applyTransaction({ ...restore, expectedRevision: 3 }), {
		ok: false,
		error: { code: 'resource_move_blocked' },
		session: { revision: 3, lastSavedRevision: 3, dirty: false },
	});
	const reopened = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const source = reopened.packages.find((p) => p.id === 'source01')!;
	const font = source.resources.find((r) => r.id === 'face');
	assert(font?.kind === 'font');
	t.deepEqual(font.sourceBytes, glyphBytes('other'));
	t.true(source.resources.some((r) => r.id === 'other' && r.kind === 'image'));
	t.false(source.resources.some((r) => r.id === 'icon'));
});

test('image transfer rechecks destination glyphs before later move batches, save and materialize', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	await addGlyphFont(fixture.rootDir, 'target', 'other');
	const before = await snapshot(fixture.rootDir);
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => 'clear' });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	// Inject invalid current bytes to test the independent write and later-batch gates, bypassing apply's guard.
	const { context } = runtime as unknown as { context: BackendContext };
	const session = context.sessions.get(sessionId)!;
	const font = session.project.packages.find((p) => p.id === 'target01')!.resources.find((r) => r.id === 'face');
	assert(font?.kind === 'font');
	font.sourceBytes = glyphBytes('missing');
	const revision = { sessionId, expectedRevision: 1 };
	const blocked = {
		ok: false,
		error: { code: 'resource_move_blocked' },
		session: { revision: 1, lastSavedRevision: 0, dirty: true },
	};
	for (const method of ['saveSession', 'materializeSession'] as const) {
		t.like(await runtime[method](revision), blocked);
		t.deepEqual(await snapshot(fixture.rootDir), before);
	}
	const movePanel = { ...moveImage, selector: { ...moveImage.selector, resourceId: 'panel' } };
	for (const op of [finalMove, movePanel]) {
		const input = { ...revision, operations: [op] };
		t.like(await runtime.preflightTransaction(input), blocked);
		t.like(await runtime.applyTransaction(input), blocked);
	}
	font.sourceBytes = glyphBytes('icon');
	t.true((await runtime.saveSession(revision)).ok);
	t.deepEqual(
		new Uint8Array(await fs.readFile(path.join(fixture.rootDir, 'assets/target/number3.fnt'))),
		glyphBytes('icon'),
	);
});

test('previewed and rejected image transfers do not enroll unrelated bitmap fonts', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const folder = path.join(fixture.rootDir, 'assets/third');
	await fs.mkdir(folder);
	await fs.writeFile(
		path.join(folder, 'package.xml'),
		'<packageDescription id="third001"><resources><image id="extra" name="extra.png" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(path.join(folder, 'extra.png'), png);
	await addGlyphFont(fixture.rootDir, 'third', 'other');
	let clear = true;
	const runtime = createNodeBackendRuntime({ verifyResourceMove: () => (clear ? 'clear' : 'unknown') });
	const opened = await runtime.openSession({ projectPath: fixture.rootDir });
	assert(opened.ok);
	const sessionId = opened.data.sessionId;
	t.teardown(() => runtime.closeSession({ sessionId }));
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [moveImage] })).ok);
	const candidate = {
		sessionId,
		expectedRevision: 1,
		operations: [{ ...moveImage, selector: { packageId: 'third001', resourceId: 'extra' } }],
	};
	t.true((await runtime.preflightTransaction(candidate)).ok);
	clear = false;
	for (const method of ['preflightTransaction', 'applyTransaction'] as const)
		t.like(await runtime[method](candidate), {
			ok: false,
			error: { code: 'resource_move_blocked' },
			session: { revision: 1 },
		});
	clear = true;
	// This unprovable font must stay outside the successful transfer's package scope.
	const unrelated = replaceGlyphBytes('third001', new TextEncoder().encode('unrecognized bitmap format'));
	t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 1, operations: [unrelated] })).ok);
	t.true((await runtime.saveSession({ sessionId, expectedRevision: 2 })).ok);
});

for (const split of [false, true]) {
	test(`same-package changed-path replacement cannot bypass move authority (${split ? 'split' : 'single'} revision)`, async (t) => {
		const fixture = await moveFixture();
		t.teardown(() => fixture.cleanup());
		const dir = path.join(fixture.rootDir, 'assets/source');
		await fs.writeFile(
			path.join(dir, 'package.xml'),
			'<packageDescription id="source01"><resources><image id="icon" name="icon.png" path="/" exported="true"/></resources></packageDescription>',
		);
		await fs.mkdir(path.join(dir, 'new'));
		await fs.writeFile(path.join(dir, 'new/icon.png'), 'unrelated');
		const runtime = createNodeBackendRuntime();
		const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
		assert(opened.ok);
		const { sessionId } = opened.data;
		t.teardown(() => runtime.closeSession({ sessionId }));
		const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
		const image = project.packages.find((p) => p.id === 'source01')!.resources[0]!;
		assert(image.kind === 'image');
		delete image.sourcePath;
		const remove = { kind: 'removeResource', selector: moveImage.selector } as const;
		const add = { kind: 'addResource', selector: { packageId: 'source01' }, resource: image } as const;
		if (split) {
			t.true((await runtime.applyTransaction({ sessionId, expectedRevision: 0, operations: [remove] })).ok);
			t.true((await runtime.saveSession({ sessionId, expectedRevision: 1 })).ok);
		}
		const before = await snapshot(fixture.rootDir);
		const expectedRevision = Number(split);
		const operations = split ? [] : [remove];
		const input = {
			sessionId,
			expectedRevision,
			operations: [...operations, { ...add, resource: { ...image, path: '/new/' } }],
		};
		for (const method of ['preflightTransaction', 'applyTransaction'] as const) {
			const result = await runtime[method](input);
			t.like(result, {
				ok: false,
				error: { code: 'resource_move_blocked' },
				session: { revision: expectedRevision },
			});
		}
		t.deepEqual(await snapshot(fixture.rootDir), before);
		t.true((await runtime.applyTransaction({ ...input, operations: [...operations, add] })).ok);
		t.true((await runtime.saveSession({ sessionId, expectedRevision: expectedRevision + 1 })).ok);
		t.deepEqual(await fs.readFile(path.join(dir, 'icon.png')), png);
		t.is(await fs.readFile(path.join(dir, 'new/icon.png'), 'utf8'), 'unrelated');
	});
}

test('scratch moveResource cannot sever an enabled high-resolution slot', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const project = await readProjectAsUam(new NodeIO(), fixture.fairyPath, { hydrateResourceBytes: true });
	const pkg = project.packages.find((p) => p.id === 'source01')!;
	const image = pkg.resources.find((r) => r.id === 'icon')!;
	assert(image.kind === 'image');
	pkg.resources.push({
		...structuredClone(image),
		id: 'double',
		name: 'icon@2x',
		fileName: 'icon@2x.png',
		sourcePath: '/icon@2x.png',
	});
	project.settings.publish = { includeHighResolution: 1 };
	const fileSystem = createNodeBackendFileSystem();
	const runtime = createNodeBackendRuntime({ isolatedScratchFileSystem: fileSystem });
	const opened = runtime.openProjectSession({ project, storage: { fileSystem, fairyPath: fixture.fairyPath } });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	const input = { sessionId, expectedRevision: 0, operations: [moveLocal] };
	t.like(await runtime.preflightTransaction(input), { ok: false, session: { revision: 0 } });
	t.like(await runtime.applyTransaction(input), { ok: false, session: { revision: 0 } });
	t.true(
		(
			await runtime.applyTransaction({
				...input,
				operations: [moveLocal, { ...moveLocal, selector: { ...moveLocal.selector, resourceId: 'double' } }],
			})
		).ok,
	);
});

test('an unoccupied canonical component output survives extension case normalization and reopen', async (t) => {
	const fixture = await moveFixture();
	t.teardown(() => fixture.cleanup());
	const source = path.join(fixture.rootDir, 'assets', 'source');
	const descriptor = path.join(source, 'package.xml');
	await fs.writeFile(descriptor, (await fs.readFile(descriptor, 'utf8')).replace('Panel.xml', 'Panel.XML'));
	await fs.rename(path.join(source, 'Panel.xml'), path.join(source, 'Panel.XML'));
	const runtime = createNodeBackendRuntime();
	const opened = await runtime.openSession({ projectPath: fixture.fairyPath });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.true((await runtime.materializeSession({ sessionId, expectedRevision: 0 })).ok);
	t.true((await runtime.closeSession({ sessionId })).ok);
	t.regex(await fs.readFile(path.join(source, 'Panel.xml'), 'utf8'), /<component/);
	t.regex(await fs.readFile(descriptor, 'utf8'), /name="Panel.xml"/);
	const reopened = await runtime.openSession({ projectPath: fixture.fairyPath });
	assert(reopened.ok);
	t.teardown(() => runtime.closeSession({ sessionId: reopened.data.sessionId }));
	t.is(reopened.data.uamFidelity, 'full');
	t.like(runtime.validateSession({ sessionId: reopened.data.sessionId }), {
		ok: true,
		data: { status: 'valid', complete: true },
	});
});
