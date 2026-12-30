import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mock } from 'node:test';
import { CommitInterruptedError, recover, runAuthoring } from '@openfairygui/backend/node';
import { ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { readProjectAsUam } from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import { authorFixture, liveTree } from './authoring-host.js';

const panel = path.join('assets', 'Bag', 'Panel.xml');
const details = path.join('assets', 'Bag', 'Details.xml');

async function twoCommits(t: ExecutionContext) {
	const { root, base, host, commit, calls } = await authorFixture(t, 'native', 'none', (doc) => {
		const view = doc.createComponent('Details').setId('details').setPath('/').setSize(32, 16);
		view.addChild(doc.createGTextField('title').setId('txt').setText('Info').setSize(32, 16));
		doc.getRoot().listPackages()[0].addResource(view);
	});
	const original = await liveTree(root);
	function titleBytes(file: string, from: string, to: string) {
		const xml = Buffer.from(original[file], 'base64').toString();
		assert(xml.includes(`text="${from}"`));
		return Buffer.from(xml.replace(`text="${from}"`, `text="${to}"`)).toString('base64');
	}
	async function check(first: string, second: string) {
		t.deepEqual(calls, []);
		t.deepEqual(await liveTree(root), {
			...original,
			[panel]: titleBytes(panel, 'Hello', first),
			[details]: titleBytes(details, 'Info', second),
		});
		const project = await readProjectAsUam(new NodeIO(), path.join(root, 'Game.fairy'));
		t.is(project.projectType, ProjectType.Unity);
		t.is(project.projectId, 'example');
		const pkg = project.packages.find((item) => item.id === 'bag00001');
		assert(pkg);
		const titles = ['panel', 'details'].map((id) => {
			const view = pkg.resources.find((item) => item.id === id);
			assert(view?.kind === 'component');
			const node = view.component.displayList.find((item) => item.id === 'txt');
			assert(node?.kind === 'text');
			return node.text;
		});
		t.deepEqual(titles, [first, second]);
	}
	async function save(component: string, text: string) {
		const result = await runAuthoring(
			root,
			{
				mode: 'save',
				component: `Bag/${component}`,
				patch: [{ kind: 'set', target: 'title', props: { text } }],
			},
			host,
		);
		assert(result.status === 'committed' && result.commitId, JSON.stringify(result));
		t.deepEqual(result.changes, [{ root: 'source', path: `assets/Bag/${component}.xml`, kind: 'replace' }]);
		return result.commitId;
	}
	await check('Hello', 'Info');
	const earlier = await save('Panel', 'Reward');
	await check('Reward', 'Info');
	const latest = await save('Details', 'Breakdown');
	t.not(latest, earlier);
	await check('Reward', 'Breakdown');
	return { base, root, commit, earlier, latest, check, save };
}

test('recover undoes only the latest Unity source commit, not a selected earlier document', async (t) => {
	const { commit, earlier, latest, check } = await twoCommits(t);
	await t.throwsAsync(recover(earlier, 'undo', commit), { message: 'Not the current transaction.' });
	await check('Reward', 'Breakdown');
	await recover(latest, 'undo', commit);
	await check('Reward', 'Info');
});

test('recover reapplies the latest Unity source commit once and rejects stale redo after a new edit', async (t) => {
	const { base, root, commit, latest, check, save } = await twoCommits(t);
	await recover(latest, 'undo', commit);
	await check('Reward', 'Info');

	// Observe real journal writes and live promotions. A retry succeeds but must not reinstall identical bytes.
	const rename = mock.method(fs, 'rename');
	const write = mock.method(fs, 'writeFile');
	try {
		await recover(latest, 'redo', commit);
		await check('Reward', 'Breakdown');
		const destinations = () => rename.mock.calls.map(({ arguments: [, to] }) => String(to));
		const writes = () => write.mock.calls.map(({ arguments: [file] }) => String(file));
		const local = (file: string) => file.startsWith(base + path.sep);
		const live = (file: string) => file.startsWith(root + path.sep);
		t.deepEqual(destinations().filter(live), [path.join(root, details)]);
		t.deepEqual(writes().filter(live), []);
		t.true(writes().some((file) => file.startsWith(commit.journalRoot + path.sep)));
		rename.mock.resetCalls();
		write.mock.resetCalls();
		await recover(latest, 'redo', commit);
		t.deepEqual(destinations().filter(local), []);
		t.deepEqual(writes().filter(local), []);
		await check('Reward', 'Breakdown');
	} finally {
		rename.mock.restore();
		write.mock.restore();
	}
	await recover(latest, 'undo', commit);
	await check('Reward', 'Info');
	await save('Panel', 'Changed');
	await check('Changed', 'Info');
	await t.throwsAsync(recover(latest, 'redo', commit), { message: 'Not the current transaction.' });
	await check('Changed', 'Info');
});

for (const action of ['undo', 'redo'] as const) {
	test(`recover refuses Unity ${action} after an external edit to the target component`, async (t) => {
		const { root, commit, latest, check } = await twoCommits(t);
		if (action === 'redo') {
			await recover(latest, 'undo', commit);
			await check('Reward', 'Info');
		}
		const file = path.join(root, details);
		const xml = await fs.readFile(file, 'utf8');
		await fs.writeFile(file, xml.replace(/text="(Breakdown|Info)"/, 'text="Manual"'));
		await check('Reward', 'Manual');
		const conflict = await t.throwsAsync(recover(latest, action, commit), { instanceOf: CommitInterruptedError });
		t.is(conflict.id, latest);
		t.deepEqual(conflict.unrecovered, ['assets/Bag/Details.xml']);
		await check('Reward', 'Manual');
	});
}
