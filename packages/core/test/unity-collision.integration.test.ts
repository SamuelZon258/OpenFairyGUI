import test, { type ExecutionContext } from 'ava';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	Document,
	Logger,
	ProjectType,
	UamTransactionError,
	Verbosity,
	applyUamTransaction,
	materializeUamProject,
	readProjectAsUam,
	type AddBranchOperation,
	type AddResourceFolderOperation,
} from '../src/index.js';
import { NodeIO } from '../src/node.js';

async function createUnityProject(t: ExecutionContext) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-collision-'));
	t.teardown(() => fs.rm(directory, { recursive: true, force: true }));
	const projectPath = path.join(directory, 'Main.fairy');
	const logger = new Logger(Verbosity.WARN);
	const doc = new Document().setLogger(logger);
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('collision').setVersion('3.0').addBranch('mobile');
	doc.createPackage('Main')
		.setId('pkg001')
		.setResourceFolders([
			{ branch: '', path: '/home/', favorite: false, atlas: '' },
			{ branch: '', path: '/shop/', favorite: false, atlas: '' },
			{ branch: '', path: '/shop/icons/', favorite: true, atlas: '' },
		]);
	await new NodeIO().writeProject(doc, projectPath);
	const project = await readProjectAsUam(new NodeIO(), projectPath);
	t.is(project.projectType, ProjectType.Unity);
	return { directory, projectPath, logger, project };
}

async function assertCollision(
	t: ExecutionContext,
	fixture: Awaited<ReturnType<typeof createUnityProject>>,
	operation: AddBranchOperation | AddResourceFolderOperation,
	code: 'duplicate_branch_name' | 'resource_folder_conflict',
	issuePath: string,
) {
	const { directory, projectPath, project } = fixture;
	const original = structuredClone(project);
	const descriptor = path.join(directory, 'assets', 'Main', 'package.xml');
	const bytes = await fs.readFile(descriptor);
	const error = t.throws(() => applyUamTransaction(project, [operation]), { instanceOf: UamTransactionError });
	t.is(error?.code, 'transaction_unsupported');
	t.is(error?.opKind, operation.kind);
	t.deepEqual(
		error?.issues?.map(({ code, path }) => ({ code, path })),
		[{ code, path: issuePath }],
	);
	t.deepEqual(project, original);
	t.deepEqual(await fs.readFile(descriptor), bytes);
	t.deepEqual(await readProjectAsUam(new NodeIO(), projectPath), original);
}

test('Unity addBranch rejects an existing name and saves a distinct sibling', async (t) => {
	const fixture = await createUnityProject(t);
	const { project, projectPath, logger } = fixture;
	t.deepEqual(project.branches, ['mobile']);
	await assertCollision(
		t,
		fixture,
		{ kind: 'addBranch', branch: 'mobile' },
		'duplicate_branch_name',
		'operations[0].branch',
	);

	const edited = applyUamTransaction(project, [{ kind: 'addBranch', branch: 'tablet' }]);
	t.deepEqual(edited.branches, ['mobile', 'tablet']);
	await new NodeIO().writeProject(materializeUamProject(edited).setLogger(logger), projectPath);
	const reloaded = await readProjectAsUam(new NodeIO(), projectPath);
	t.deepEqual(reloaded.branches, ['mobile', 'tablet']);
	t.deepEqual(reloaded.packages, project.packages);
});

test('Unity addResourceFolder rejects duplicate siblings but allows namesakes under different parents', async (t) => {
	const fixture = await createUnityProject(t);
	const { project, projectPath, logger } = fixture;
	const pkg = project.packages[0]!;
	t.deepEqual(pkg.resources, []);
	t.deepEqual(pkg.folders, [
		{ branch: '', path: '/home/', favorite: false, atlas: '' },
		{ branch: '', path: '/shop/', favorite: false, atlas: '' },
		{ branch: '', path: '/shop/icons/', favorite: true, atlas: '' },
	]);
	const selector = { packageId: 'pkg001' };
	await assertCollision(
		t,
		fixture,
		{ kind: 'addResourceFolder', selector, path: '/shop/icons/' },
		'resource_folder_conflict',
		'operations[0].path',
	);

	const expected = [
		...pkg.folders,
		{ branch: '', path: '/shop/labels/', favorite: false, atlas: '' },
		{ branch: '', path: '/home/icons/', favorite: false, atlas: '' },
	];
	const edited = applyUamTransaction(project, [
		{ kind: 'addResourceFolder', selector, path: '/shop/labels/' },
		{ kind: 'addResourceFolder', selector, path: '/home/icons/' },
	]);
	t.deepEqual(edited.packages[0]!.folders, expected);
	await new NodeIO().writeProject(materializeUamProject(edited).setLogger(logger), projectPath);
	const reloaded = await readProjectAsUam(new NodeIO(), projectPath);
	t.deepEqual(
		reloaded.packages[0]!.folders,
		expected.sort((a, b) => a.path.localeCompare(b.path)),
	);
});
