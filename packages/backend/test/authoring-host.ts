import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import type { PublishProfile } from '@openfairygui/functions';
import type { PublisherLease } from '@openfairygui/functions/node';
import type { AuthorHost, AuthorRequest, CommitHost } from '@openfairygui/backend/node';
import type { ExecutionContext } from 'ava';

export const edit: AuthorRequest = {
	component: 'Bag/Panel',
	patch: [{ kind: 'set', target: 'title', props: { text: 'Reward' } }],
};
export async function liveTree(root: string) {
	const tree: Record<string, string> = {};
	for (const item of await fs.readdir(root, { recursive: true })) {
		const file = path.join(root, item);
		tree[item] = (await fs.lstat(file)).isDirectory() ? 'directory' : (await fs.readFile(file)).toString('base64');
	}
	return tree;
}
export async function authorFixture(
	t: ExecutionContext,
	publisher: PublishProfile['publisher'] = 'native',
	preview: PublishProfile['preview'] = 'none',
	configure?: (doc: Document, profile: PublishProfile) => void,
) {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-workflow-')));
	t.teardown(() => fs.rm(base, { recursive: true, force: true }));
	const root = path.join(base, 'project');
	await fs.mkdir(root);
	await fs.mkdir(path.join(base, 'journal'), { mode: 0o700 });
	const doc = new Document();
	doc.getRoot()
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setProjectId('example')
		.setSettings({ common: {}, adaptation: {}, publish: { path: 'ui', codeGeneration: { codePath: 'code' } } });
	const pkg = doc
		.createPackage('Bag')
		.setId('bag00001')
		.setGenCode(publisher === 'native');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(32, 16).setExported(true);
	pkg.addResource(panel);
	panel.addChild(doc.createGTextField('title').setId('txt').setText('Hello').setSize(32, 16));

	const profile: PublishProfile = {
		publisher,
		preview,
		target: 'Unity',
		branch: '',
		requiredPlugins: publisher === 'official' ? ['fixture'] : [],
		outputs: [{ role: 'resource', owner: 'package', template: 'Bag_fui.bytes', required: true }],
	};
	if (publisher === 'native')
		profile.outputs.push(
			{ role: 'code', owner: 'package', template: 'Bag/{component}.cs', required: true },
			{ role: 'binder', owner: 'package', template: 'Bag/BagBinder.cs', required: true },
		);
	configure?.(doc, profile);
	await new NodeIO().writeProject(doc, path.join(root, 'Game.fairy'));
	await fs.writeFile(path.join(root, 'openfairygui.json'), JSON.stringify(profile));
	return { base, root, ...(await authorTestHost(base)) };
}

/** Only synthetic saved projects. The official stand-in emits a failed plugin log and never launches a process. */
export async function authorTestHost(base: string) {
	const root = path.join(base, 'project');
	const profilePath = path.join(root, 'openfairygui.json');
	const raw = await fs.readFile(profilePath, 'utf8');
	const profile: PublishProfile = JSON.parse(raw);
	const publisher = profile.publisher;
	const plugins = profile.requiredPlugins.map((name) => ({ name, publisher, allowed: true, dependencies: [] }));
	const host: AuthorHost = {
		allowedProjectRoots: [root],
		permissionId: 'test',
		privateRoot: path.join(base, 'drafts'),
	};
	const commit: CommitHost = {
		author: host,
		journalRoot: path.join(base, 'journal'),
		toolchainId: 'test-v1',
		profileDigest: createHash('sha256').update(raw).digest('hex'),
		publish: {
			projectRoot: root,
			projectPath: path.join(root, 'Game.fairy'),
			profilePath,
			permissionId: 'test',
			publisher,
			target: 'Unity',
			branch: '',
			plugins,
			packages: ['Bag'],
			allowFull: false,
			outputRoots: { resource: path.join(root, 'ui'), code: path.join(root, 'code') },
			isolation: { project: true, outputs: true, globalPlugins: true, delayedWrites: true },
			...(publisher === 'official' && {
				official: { executable: process.execPath, version: '6.1.4', licensed: true },
			}),
		},
		async acquireExclusive() {
			return { current: () => true, async release() {} };
		},
	};
	const calls: string[][] = [];
	host.workflow = {
		commit,
		selection: ['Bag'],
		async check() {
			return [];
		},
		async job({ projectPath, baseline, digest, changed }) {
			calls.push(changed);
			const job = await fs.mkdtemp(path.join(base, 'isolated-'));
			const project = path.join(job, 'copy');
			await fs.mkdir(project);
			for (const name of ['Game.fairy', 'assets', 'settings'])
				await fs.cp(path.join(path.dirname(projectPath), name), path.join(project, name), { recursive: true });
			const sandbox = {
				projectPath: path.join(project, 'Game.fairy'),
				digest,
				resourceRoot: path.join(project, 'ui'),
				codeRoot: path.join(project, 'code'),
				logPath: path.join(job, 'run.log'),
			};
			await fs.mkdir(sandbox.codeRoot);
			await fs.mkdir(sandbox.resourceRoot);
			const lease: PublisherLease = {
				sandbox,
				changed,
				baseline,
				profile,
				allowFull: false,
				toolchainId: commit.toolchainId,
				packages: [...commit.publish.packages],
				plugins,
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
					parseOfficialLog() {
						return [{ type: 'error' }];
					},
				},
			};
			if (commit.publish.official)
				lease.official = {
					...commit.publish.official,
					spawn() {
						const child = new EventEmitter();
						void fs
							.writeFile(sandbox.logPath, 'plugin load failed')
							.then(() => child.emit('close', 0, null));
						return child as ChildProcess;
					},
				};
			return {
				sandbox,
				host: {
					async acquire() {
						return lease;
					},
				},
			};
		},
	};
	return { host, commit, calls };
}
