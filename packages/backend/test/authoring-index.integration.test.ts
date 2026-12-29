import fs from 'node:fs/promises';
import path from 'node:path';
import { findReuse } from '@openfairygui/functions';
import test from 'ava';
import { readAuthoringIndex, resolveReuse, createNodeBackendRuntime } from '../src/node.js';
import { authorFixture, liveTree } from './authoring-host.js';

const query = { purpose: 'component', targetPackageId: 'bag00001' } as const;
test('fresh saved session rechecks exact identity and byte inventory, not cached permissions or revision zero', async (t) => {
	const { root, host } = await authorFixture(t);
	const grant = { ...host, branch: '', permissionId: 'private-token' };
	const before = await liveTree(root);
	const index = await readAuthoringIndex(root, grant);
	t.false(JSON.stringify(index).includes('private-token'));
	t.false(JSON.stringify(index).includes(root));
	const [candidate] = findReuse(index, query);
	t.deepEqual(await resolveReuse(root, grant, query, candidate), candidate);
	t.deepEqual(await liveTree(root), before);
	await t.throwsAsync(resolveReuse(root, grant, { ...query, required: ['button'] }, candidate));
	await t.throwsAsync(
		resolveReuse(root, grant, query, {
			key: candidate.key,
			identity: { ...candidate.identity, resourceId: 'wrong' },
		}),
	);
	await t.throwsAsync(resolveReuse(root, { ...grant, branch: 'unknown' }, query, candidate));
	await t.throwsAsync(resolveReuse(root, { ...grant, allowedProjectRoots: [] }, query, candidate));
	await t.throwsAsync(resolveReuse(root, { ...grant, permissionId: 'changed' }, query, candidate));
	const xml = path.join(root, 'assets/Bag/Panel.xml');
	await fs.writeFile(xml, (await fs.readFile(xml, 'utf8')).replace('Hello', 'World'));
	const changed = await readAuthoringIndex(root, grant);
	t.notDeepEqual(index.key, changed.key);
	await t.throwsAsync(resolveReuse(root, grant, query, candidate));
	await fs.writeFile(path.join(root, 'assets/Bag/raw.bin'), new Uint8Array([1, 2]));
	const bytes = await readAuthoringIndex(root, grant);
	await fs.writeFile(path.join(root, 'assets/Bag/raw.bin'), new Uint8Array([2, 1]));
	await t.throwsAsync(resolveReuse(root, grant, query, findReuse(bytes, query)[0]));
});

test('same saved path: host branch is mandatory and a live lock cannot be bypassed', async (t) => {
	const { root, host } = await authorFixture(t, 'native', 'none', (doc) => {
		doc.getRoot().setBranches(['night']);
	});
	const grant = { ...host, workflow: undefined, branch: '' };
	const main = await readAuthoringIndex(root, grant);
	const night = await readAuthoringIndex(root, { ...grant, branch: 'night' });
	t.notDeepEqual(main.key, night.key);
	await t.throwsAsync(resolveReuse(root, grant, query, findReuse(night, query)[0]));
	const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] });
	const opened = await runtime.openSession({ projectPath: root });
	if (!opened.ok) throw new Error('fixture session failed');
	try {
		await t.throwsAsync(readAuthoringIndex(root, grant));
	} finally {
		await runtime.closeSession({ sessionId: opened.data.sessionId });
	}
});

test('a forged cache cannot add capabilities; source or grant drift during a session stops disclosure', async (t) => {
	const { root, host } = await authorFixture(t);
	const grant = { ...host, branch: '' };
	const index = await readAuthoringIndex(root, grant);
	index.resources[0].capabilities.push('button');
	const requested = { ...query, required: ['button'] } as const;
	const [forged] = findReuse(index, requested);
	t.true(forged.usable);
	await t.throwsAsync(resolveReuse(root, grant, requested, forged), { message: 'reuse_unavailable' });
	for (const drift of ['authorization', 'files']) {
		grant.createRuntime = (options) => {
			const runtime = createNodeBackendRuntime(options);
			const close = runtime.closeSession.bind(runtime);
			runtime.closeSession = async (input) => {
				const result = await close(input);
				if (drift === 'authorization') grant.permissionId = 'revoked';
				else await fs.writeFile(path.join(root, 'assets/Bag/new.bin'), 'changed');
				return result;
			};
			return runtime;
		};
		await t.throwsAsync(readAuthoringIndex(root, grant), { message: 'stale_baseline' });
	}
});
