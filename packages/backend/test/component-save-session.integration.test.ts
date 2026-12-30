import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type ExecutionContext } from 'ava';
import { NodeIO } from '@openfairygui/core/node';
import { writeProjectFromUam } from '@openfairygui/core/uam';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import { createNodeBackendFileSystem, createNodeBackendRuntime } from '../src/node.js';
import { ProjectWriteTransactionError, type SaveComponentInput } from '../src/runtime.js';

const main = { packageId: 'pkg001', componentResourceId: 'cmp001' };
const details = { ...main, componentResourceId: 'cmp002' };
const blocked = { ok: false, error: { code: 'component_save_blocked' } };

async function open(t: ExecutionContext) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-component-session-')));
	t.teardown(() => fs.rm(root, { recursive: true, force: true }));
	const fairy = path.join(root, 'Project.fairy');
	const descriptor = path.join(root, 'assets', 'Main', 'package.xml');
	const target = path.join(root, 'assets', 'Main', 'MainView.xml');
	const project = createMinimalUamProject('Session');
	const pkg = project.packages[0];
	const view = pkg.resources[1];
	assert(view.kind === 'component');
	view.component.displayList = view.component.displayList.filter((node) => node.kind === 'text');
	pkg.resources = [view, { ...structuredClone(view), id: details.componentResourceId, name: 'Details' }];
	await writeProjectFromUam(new NodeIO(), project, fairy);
	const fileSystem = createNodeBackendFileSystem();
	const runtime = createNodeBackendRuntime({ fileSystem });
	const opened = await runtime.openSession({ projectPath: fairy });
	assert(opened.ok);
	const { sessionId } = opened.data;
	t.teardown(() => runtime.closeSession({ sessionId }));
	function edit(expectedRevision: number, ...selectors: (typeof main)[]) {
		return runtime.applyTransaction({
			sessionId,
			expectedRevision,
			operations: selectors.map((selector) => ({
				kind: 'setDisplayNodeProps' as const,
				selector: { ...selector, displayNodeId: 'n1' },
				props: { text: `Edit ${expectedRevision}` },
			})),
		});
	}
	function events() {
		const result = runtime.getEvents({ sessionId });
		assert(result.ok);
		return result.data.events;
	}
	function cache() {
		const result = runtime.getCacheSnapshot({ sessionId });
		assert(result.ok);
		return result.data.entries[0];
	}
	const input = { sessionId, expectedRevision: 1, selector: { ...main } };
	return { fileSystem, runtime, sessionId, input, edit, events, cache, fairy, descriptor, target };
}

test('saveComponent updates cache and distinct events at the same revision, including a later edit of the same target', async (t) => {
	const { runtime, input, edit, events, cache, target } = await open(t);
	assert((await edit(0, main, details)).ok);
	t.false(cache().valid);
	const result = await runtime.saveComponent(input);
	assert(result.ok);
	result.data.selector.componentResourceId = 'mutated';
	t.like(cache(), { valid: true, dirty: true, revision: 1, lastSavedRevision: 0 });
	const payload = { scope: 'component', selector: main, dirty: true };
	t.like(events().slice(-3), [
		{ kind: 'componentSave.started', revision: 1, payload },
		{ kind: 'componentSave.completed', revision: 1, payload },
		{ kind: 'cache.updated', cacheRevision: 1 },
	]);
	const after = events();
	t.like(await runtime.saveComponent(input), { ok: true, data: { written: false } });
	t.deepEqual(events(), after);
	assert((await edit(1, main)).ok);
	t.like(await runtime.saveComponent({ ...input, expectedRevision: 2 }), {
		ok: true,
		data: { written: true, dirty: true },
	});
	t.regex(await fs.readFile(target, 'utf8'), /text="Edit 1"/);
	t.like(await runtime.saveComponent({ ...input, selector: details, expectedRevision: 2 }), {
		ok: true,
		data: { written: true, dirty: false },
	});
	t.like(cache(), { valid: true, dirty: false, revision: 2, lastSavedRevision: 2 });
	t.like(events().at(-2), {
		kind: 'componentSave.completed',
		payload: { ...payload, selector: details, dirty: false },
	});
});

test('saveComponent captures nested input and shares the apply and close queue', async (t) => {
	const { runtime, sessionId, input, edit, target } = await open(t);
	const applying = edit(0, main);
	const saving = runtime.saveComponent(input);
	input.selector.componentResourceId = details.componentResourceId;
	input.expectedRevision = 0;
	const next = edit(1, main);
	const stale = runtime.saveComponent({ sessionId, expectedRevision: 1, selector: main });
	const closing = runtime.closeSession({ sessionId });
	const closed = runtime.saveComponent({ sessionId, expectedRevision: 2, selector: main });
	assert((await applying).ok);
	t.like(await saving, { ok: true, data: { selector: main, written: true, dirty: false, lastSavedRevision: 1 } });
	t.like(await next, { ok: true, data: { revision: 2, dirty: true, lastSavedRevision: 1 } });
	t.like(await stale, { ok: false, error: { code: 'stale_write' } });
	t.true((await closing).ok);
	t.like(await closed, { ok: false, error: { code: 'session_not_found' } });
	t.regex(await fs.readFile(target, 'utf8'), /text="Edit 0"/);
});

test('saveComponent rejects malformed SDK inputs and overrides without starting a save', async (t) => {
	const { runtime, input, edit, events, target } = await open(t);
	assert((await edit(0, main)).ok);
	const before = events();
	for (const invalid of [
		null,
		{},
		{ ...input, sessionId: 1 },
		{ ...input, sessionId: ' ' },
		{ ...input, sessionId: 'invalid\0id' },
		Object.defineProperty({ ...input }, 'expectedRevision', { get: () => 1 }),
		...[undefined, '1', -1, 1.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].map((expectedRevision) => ({
			...input,
			expectedRevision,
		})),
		{ ...input, force: false },
		{ ...input, targetPath: target },
		{ ...input, fileSystem: {} },
		Object.defineProperty({ ...input }, 'extra', { value: true }),
		{ ...input, [Symbol('extra')]: 1 },
		...[
			null,
			[],
			Object.create(main),
			{ ...main, branch: '' },
			{ ...main, packageId: ' ' },
			{ ...main, componentResourceId: 1 },
			{ ...main, componentResourceId: 'x'.repeat(257) },
		].map((selector) => ({ ...input, selector })),
	])
		t.like(await runtime.saveComponent(invalid as SaveComponentInput), blocked);
	t.deepEqual(events(), before);
	t.regex(await fs.readFile(target, 'utf8'), /text="Title"/);
	t.like(await runtime.saveComponent(input), { ok: true, data: { written: true } });
});

test('saveComponent validates initial clean state and all three on-disk guards without replacement or events', async (t) => {
	const { runtime, input, fileSystem, fairy, descriptor, target, events } = await open(t);
	input.expectedRevision = 0;
	const before = events();
	fileSystem.replaceComponentFile = async () => {
		throw new Error('Unexpected replacement');
	};
	t.like(await runtime.saveComponent(input), { ok: true, data: { written: false, dirty: false } });
	for (const file of [fairy, descriptor, target]) {
		const original = await fs.readFile(file);
		await fs.appendFile(file, '\n');
		t.like(await runtime.saveComponent(input), blocked);
		await fs.writeFile(file, original);
	}
	await fs.copyFile(fairy, path.join(path.dirname(fairy), 'Extra.fairy'));
	t.like(await runtime.saveComponent(input), blocked);
	t.deepEqual(events(), before);
});

test('saveComponent does not scan a redirected project root', async (t) => {
	const { runtime, input, fileSystem, fairy, edit } = await open(t);
	assert((await edit(0, main)).ok);
	const root = path.dirname(fairy);
	fileSystem.resolvePath = async (file) => file.replace(root, `${root}-redirected`);
	fileSystem.validateProjectRoot = async () => {
		t.fail('Unexpected scan of a redirected root');
	};
	t.like(await runtime.saveComponent(input), blocked);
});

test('saveComponent revalidates even unread project-owned paths before accepting a clean no-op', async (t) => {
	const { runtime, input, fairy, target, events } = await open(t);
	input.expectedRevision = 0;
	const before = events();
	const settings = path.join(path.dirname(fairy), 'settings');
	await fs.mkdir(settings, { recursive: true });
	const link = path.join(settings, 'unused');
	await fs.symlink(path.dirname(target), link, 'junction');
	t.like(await runtime.saveComponent(input), blocked);
	await fs.unlink(link);
	t.like(await runtime.saveComponent(input), { ok: true, data: { written: false, dirty: false } });
	t.deepEqual(events(), before);
});

for (const alias of [true, false]) {
	const change = alias ? 'a sibling symlink to the target' : 'an empty assets_night directory';
	test(`saveComponent blocks ${change} added after import without consuming either edit`, async (t) => {
		const { runtime, input, fileSystem, fairy, target: sibling, edit, events } = await open(t);
		assert((await edit(0, main, details)).ok);
		const selected = path.join(path.dirname(sibling), 'Details.xml');
		const branch = path.join(path.dirname(fairy), 'assets_night');
		const original = await fs.readFile(sibling);
		if (alias) {
			await fs.unlink(sibling);
			await fs.symlink(selected, sibling, 'file');
			t.is(await fs.realpath(sibling), selected);
		} else await fs.mkdir(branch);

		const writes: string[] = [];
		const replace = fileSystem.replaceComponentFile;
		assert(replace);
		fileSystem.replaceComponentFile = (request) => {
			writes.push(request.targetPath);
			return replace(request);
		};
		fileSystem.runProjectWriteTransaction = async () => {
			writes.push('full save');
			throw new Error('Unexpected full save');
		};
		const before = events();
		const bytes = await fs.readFile(selected);
		const saveDetails = { ...input, selector: details };
		const result = await runtime.saveComponent(saveDetails);
		const disk = await fs.readFile(selected);
		const other = await fs.readFile(sibling);
		if (result.ok) t.log(result.data, { writes, selected: disk.toString(), sibling: other.toString() });
		t.like(result, { ...blocked, session: { revision: 1, dirty: true, lastSavedRevision: 0 } });
		t.deepEqual(writes, []);
		t.deepEqual(disk, bytes);
		t.deepEqual(other, alias ? bytes : original);
		t.deepEqual(events(), before);

		if (alias) {
			await fs.unlink(sibling);
			await fs.writeFile(sibling, original);
		} else await fs.rmdir(branch);
		t.like(await runtime.saveComponent(saveDetails), {
			ok: true,
			data: { written: true, dirty: true, lastSavedRevision: 0 },
		});
		t.like(await runtime.saveComponent(input), {
			ok: true,
			data: { written: true, dirty: false, lastSavedRevision: 1 },
		});
		t.deepEqual(writes, [selected, sibling]);
	});
}

test('saveComponent invalidates cache on proven write failure, propagates recovery paths and permits retry', async (t) => {
	const { runtime, input, fileSystem, edit, events, cache, target, sessionId } = await open(t);
	assert((await edit(0, main)).ok);
	assert(runtime.refreshCache({ sessionId }).ok);
	const replace = fileSystem.replaceComponentFile;
	fileSystem.replaceComponentFile = async () => {
		throw new ProjectWriteTransactionError('stage failed', false, ['temporary']);
	};
	t.like(await runtime.saveComponent(input), {
		ok: false,
		error: {
			code: 'save_partial_failure',
			diskMayBePartiallyUpdated: false,
			recoveryPaths: ['temporary'],
			committedPaths: [],
			failedPaths: [target],
		},
		session: { dirty: true, revision: 1, lastSavedRevision: 0 },
	});
	t.like(cache(), { valid: false, dirty: true });
	t.like(events().at(-1), {
		kind: 'componentSave.failed',
		payload: { scope: 'component', selector: main, dirty: true },
	});
	fileSystem.replaceComponentFile = replace;
	t.like(await runtime.saveComponent(input), { ok: true, data: { written: true, dirty: false } });
});

for (const error of [
	new Error('unknown'),
	Object.assign(Object.create(null) as object, { message: 'non-Error' }),
	new ProjectWriteTransactionError('uncertain', true, ['backup']),
]) {
	test(`saveComponent disables selective retries for ${error.message} adapter outcome`, async (t) => {
		const { runtime, input, fileSystem, edit, events } = await open(t);
		assert((await edit(0, main, details)).ok);
		fileSystem.replaceComponentFile = async () => {
			throw error;
		};
		t.like(await runtime.saveComponent(input), {
			ok: false,
			error: {
				code: 'save_partial_failure',
				diskMayBePartiallyUpdated: true,
				...(ProjectWriteTransactionError.is(error) ? { recoveryPaths: ['backup'] } : {}),
			},
			session: { dirty: true, revision: 1, lastSavedRevision: 0 },
		});
		const after = events();
		t.like(await runtime.saveComponent({ ...input, selector: details }), blocked);
		t.deepEqual(events(), after);
	});
}

const unsafeRejections = {
	'throwing code getter': () => ({
		get code() {
			throw new Error('unsafe inspection');
		},
	}),
	'revoked proxy': () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		return proxy;
	},
	'changing outcome': () => {
		let reads = 0;
		return Object.defineProperty(
			new ProjectWriteTransactionError('unverified', false),
			'diskMayBePartiallyUpdated',
			{
				get: () => ++reads === 1,
			},
		);
	},
	'non-string message': () => Object.assign(new Error(), { message: Symbol('invalid diagnostic') }),
	'throwing message getter': () =>
		Object.defineProperty(new Error(), 'message', {
			get() {
				throw new Error('unsafe message');
			},
		}),
	'changing recovery path': () => {
		let reads = 0;
		const paths = Object.defineProperty(['backup'], '0', { get: () => (++reads === 1 ? 'backup' : null) });
		return new ProjectWriteTransactionError('unverified', false, paths);
	},
};

for (const operation of ['saveComponent', 'saveSession', 'materializeSession']) {
	for (const [name, rejection] of Object.entries(unsafeRejections)) {
		test(`${operation} fails closed on a ${name} without exposing unsafe diagnostics`, async (t) => {
			const { runtime, sessionId, input, fileSystem, edit, events, cache } = await open(t);
			assert((await edit(0, main, details)).ok);
			assert(runtime.refreshCache({ sessionId }).ok);
			const before = events().length;
			const component = operation === 'saveComponent';
			const force = operation === 'materializeSession';
			const replace = fileSystem.replaceComponentFile;
			const reject = async () => {
				throw rejection();
			};
			if (component) fileSystem.replaceComponentFile = reject;
			else fileSystem.runProjectWriteTransaction = reject;
			const result = component
				? await runtime.saveComponent(input)
				: await runtime.saveSession({ sessionId, expectedRevision: 1, force });
			const code = force ? 'write_failed' : 'save_partial_failure';
			const message = component ? 'Component replacement failed.' : 'Project write failed.';
			t.like(result, {
				ok: false,
				error: { code, message, diskMayBePartiallyUpdated: true },
				meta: { diagnostics: [{ code, message }] },
				session: { dirty: true, revision: 1, lastSavedRevision: 0 },
			});
			assert(!result.ok);
			t.false('recoveryPaths' in result.error);
			t.like(cache(), { valid: false, dirty: true, revision: 1, lastSavedRevision: 0 });
			const after = events();
			const scope = component ? 'componentSave' : 'save';
			t.is(after.length, before + 2);
			t.like(after.slice(before), [
				{ kind: `${scope}.started`, revision: 1 },
				{ kind: `${scope}.failed`, revision: 1, ...(force ? { diagnostics: [{ code, message }] } : {}) },
			]);
			fileSystem.replaceComponentFile = replace;
			t.like(await runtime.saveComponent({ ...input, selector: details }), blocked);
			t.deepEqual(events(), after);
		});
	}
}

for (const force of [false, true]) {
	test(`${force ? 'materializeSession' : 'saveSession'} disables component saving if resolution fails before staging`, async (t) => {
		const { runtime, sessionId, input, fileSystem, edit, fairy, events, cache } = await open(t);
		assert((await edit(0, main)).ok);
		assert(runtime.refreshCache({ sessionId }).ok);
		const resolve = fileSystem.resolvePath;
		fileSystem.resolvePath = async (file) => {
			if (file !== fairy) return resolve(file);
			fileSystem.resolvePath = resolve;
			throw new Error('resolution failed');
		};
		t.like(await runtime.saveSession({ sessionId, expectedRevision: 1, force }), {
			ok: false,
			error: { code: force ? 'write_failed' : 'save_partial_failure', diskMayBePartiallyUpdated: true },
			session: { dirty: true, revision: 1, lastSavedRevision: 0 },
		});
		t.is(fileSystem.resolvePath, resolve);
		t.false(cache().valid);
		const after = events();
		t.like(after.slice(-2), [{ kind: 'save.started' }, { kind: 'save.failed' }]);
		t.like(await runtime.saveComponent(input), blocked);
		t.deepEqual(events(), after);
	});

	test(`${force ? 'materializeSession' : 'saveSession'} keeps direct write evidence despite a rollback-shaped rejection`, async (t) => {
		const { runtime, sessionId, input, fileSystem, edit, fairy, events } = await open(t);
		assert((await edit(0, main)).ok);
		const transaction = fileSystem.runProjectWriteTransaction;
		const write = fileSystem.writeFile;
		fileSystem.runProjectWriteTransaction = undefined;
		const written: string[] = [];
		fileSystem.writeFile = async (file, content) => {
			if (written.length) throw new ProjectWriteTransactionError('no transaction', false);
			await write(file, content);
			written.push(file);
		};
		const result = await runtime.saveSession({ sessionId, expectedRevision: 1, force });
		t.deepEqual(written, [fairy]);
		t.like(result, {
			ok: false,
			error: {
				code: force ? 'write_failed' : 'save_partial_failure',
				diskMayBePartiallyUpdated: true,
				...(force ? { writtenPaths: written } : { committedPaths: written }),
			},
			session: { dirty: true, revision: 1, lastSavedRevision: 0 },
		});
		fileSystem.runProjectWriteTransaction = transaction;
		fileSystem.writeFile = write;
		const after = events();
		t.like(after.slice(-2), [{ kind: 'save.started' }, { kind: 'save.failed' }]);
		t.like(await runtime.saveComponent(input), blocked);
		t.deepEqual(events(), after);
	});

	test(`${force ? 'materializeSession' : 'saveSession'} disables component saving after an uncertain outcome`, async (t) => {
		const { runtime, sessionId, input, fileSystem, edit } = await open(t);
		assert((await edit(0, main)).ok);
		const recoveryPaths = ['backup'];
		fileSystem.runProjectWriteTransaction = async () => {
			throw new ProjectWriteTransactionError('unknown', true, recoveryPaths);
		};
		const result = await runtime.saveSession({ sessionId, expectedRevision: 1, force });
		recoveryPaths[0] = 'mutated';
		t.like(result, {
			ok: false,
			error: { message: 'unknown', diskMayBePartiallyUpdated: true, recoveryPaths: ['backup'] },
			session: { dirty: true, lastSavedRevision: 0 },
		});
		t.like(await runtime.saveComponent(input), blocked);
	});

	test(`${force ? 'materializeSession' : 'saveSession'} preserves selective retry on rollback but invalidates the import on commit`, async (t) => {
		const { runtime, sessionId, input, fileSystem, edit } = await open(t);
		assert((await edit(0, main, details)).ok);
		const transaction = fileSystem.runProjectWriteTransaction;
		assert(transaction);
		fileSystem.runProjectWriteTransaction = (root, write) =>
			transaction(root, async (staged) => {
				await write(staged);
				throw new Error('rolled back');
			});
		const full = { sessionId, expectedRevision: 1, force };
		const rolledBack = await runtime.saveSession(full);
		assert(
			!rolledBack.ok &&
				(rolledBack.error.code === 'write_failed' || rolledBack.error.code === 'save_partial_failure'),
		);
		t.like(rolledBack.error, { message: 'rolled back', diskMayBePartiallyUpdated: false });
		t.deepEqual(
			rolledBack.error.code === 'write_failed' ? rolledBack.error.writtenPaths : rolledBack.error.committedPaths,
			[],
		);
		t.like(await runtime.saveComponent(input), { ok: true, data: { written: true, dirty: true } });
		fileSystem.runProjectWriteTransaction = transaction;
		t.true((await runtime.saveSession(full)).ok);
		assert((await edit(1, main)).ok);
		t.like(await runtime.saveComponent({ ...input, expectedRevision: 2 }), blocked);
	});
}
