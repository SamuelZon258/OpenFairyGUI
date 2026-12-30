import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type ExecutionContext } from 'ava';
import { NodeIO } from '@openfairygui/core/node';
import { readProjectAsUam, writeProjectFromUam } from '@openfairygui/core/uam';
import { createMinimalUamProject } from '@openfairygui/test-utils';
import { createNodeBackendFileSystem } from '../src/node.js';
import { prepareComponentSaveCandidate } from '../src/services/component-save-candidate.js';

async function fixture(t: ExecutionContext) {
	const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-save-candidate-')));
	t.teardown(() => fs.rm(projectRoot, { recursive: true, force: true }));
	const fairyPath = path.join(projectRoot, 'Project.fairy');
	const packagePath = path.join(projectRoot, 'assets', 'Main', 'package.xml');
	const targetPath = path.join(projectRoot, 'assets', 'Main', 'Details.xml');
	const source = createMinimalUamProject('Candidate');
	const pkg = source.packages[0];
	const view = pkg.resources[1];
	assert(view.kind === 'component');
	const title = view.component.displayList[1];
	assert(title.kind === 'text');
	view.component.displayList = [title, { ...structuredClone(title), id: 'n2', name: 'subtitle', text: 'Subtitle' }];
	pkg.resources = [view, { ...structuredClone(view), id: 'cmp002', name: 'Details' }];
	await writeProjectFromUam(new NodeIO(), source, fairyPath);
	const project = await readProjectAsUam(new NodeIO(), fairyPath);
	const [other, selected] = project.packages[0].resources;
	assert(other.kind === 'component' && selected.kind === 'component');
	const pending = other.component.displayList[0];
	const [first, second] = selected.component.displayList;
	assert(pending.kind === 'text' && first.kind === 'text' && second.kind === 'text');
	pending.text = 'Other unsaved title';
	first.text = 'Selected';
	const selector = { packageId: pkg.id, componentResourceId: selected.id };
	const guards = await Promise.all(
		[fairyPath, packagePath, targetPath].map(async (path) => ({ path, bytes: await fs.readFile(path) })),
	);
	const original = guards[2].bytes.toString();
	const base = createNodeBackendFileSystem();
	const reads: string[] = [];
	const forbidden = async (): Promise<never> => {
		t.fail('Candidate verification must not write or read guarded bytes from disk');
		throw new Error('Unexpected access');
	};
	const fileSystem = {
		...base,
		async readFile(file: string) {
			if (guards.some((guard) => guard.path === file)) return forbidden();
			reads.push(file);
			return base.readFile(file);
		},
		async readFileRaw(file: string) {
			if (guards.some((guard) => guard.path === file)) return forbidden();
			reads.push(file);
			return base.readFileRaw(file);
		},
		mkdir: forbidden,
		writeFile: forbidden,
		writeFileRaw: forbidden,
		unlink: forbidden,
		rmdir: forbidden,
		replaceComponentFile: forbidden,
		runProjectWriteTransaction: forbidden,
	};
	const input = { fileSystem, projectRoot, fairyPath, targetPath, guards, project, selector };
	return { input, first, second, original, reads };
}

test('prepareComponentSaveCandidate uses both guarded reads, escaping only selected text and retaining sibling disk context', async (t) => {
	const { input, first, second, original, reads } = await fixture(t);
	// Core probes package.xml even for entries that are not packages.
	await fs.mkdir(path.join(input.projectRoot, 'assets', 'Empty'));
	await fs.writeFile(path.join(input.projectRoot, 'assets', 'notes.txt'), 'unrelated');
	first.text = `A & "B" <'C'>  猫🐾\n\nLine\t2`;
	second.text = '';
	const before = structuredClone(input.project);
	const expected = original
		.replace('text="Title"', 'text="A &amp; &quot;B&quot; &lt;&apos;C&apos;&gt;  猫🐾&#xA;&#xA;Line&#x9;2"')
		.replace('text="Subtitle"', 'text=""');
	t.deepEqual(await prepareComponentSaveCandidate(input), new TextEncoder().encode(expected));
	t.is(reads.filter((file) => file.endsWith('MainView.xml')).length, 2);
	t.deepEqual(input.project, before);
	t.is(await fs.readFile(input.targetPath, 'utf8'), original);
	t.is(input.guards[2].bytes.toString(), original);
});

for (const pass of [1, 2]) {
	test(`prepareComponentSaveCandidate blocks a contained sibling alias before reading it on pass ${pass}`, async (t) => {
		const { input, reads } = await fixture(t);
		const { fileSystem, targetPath } = input;
		const sibling = path.join(path.dirname(targetPath), 'MainView.xml');
		const resolvePath = fileSystem.resolvePath;
		const siblingReads = () => reads.filter((file) => file === sibling).length;
		fileSystem.resolvePath = (file) =>
			resolvePath(file === sibling && siblingReads() === pass - 1 ? targetPath : file);
		await t.throwsAsync(prepareComponentSaveCandidate(input));
		t.is(siblingReads(), pass - 1);
	});

	test(`prepareComponentSaveCandidate blocks a new branch discovered on pass ${pass}`, async (t) => {
		const { input } = await fixture(t);
		const { fileSystem, projectRoot } = input;
		const readdir = fileSystem.readdir;
		let scans = 0;
		fileSystem.readdir = async (dir) => {
			if (dir === projectRoot && ++scans === pass) await fs.mkdir(path.join(projectRoot, 'assets_night'));
			return readdir(dir);
		};
		await t.throwsAsync(prepareComponentSaveCandidate(input));
		t.is(scans, pass);
	});
}

test('prepareComponentSaveCandidate refuses noncanonical original bytes even when Core would discard the difference', async (t) => {
	const { input, original } = await fixture(t);
	for (const xml of [
		original.replace('<component ', '<component unknown="kept" '),
		original.replace('<text ', '<text unknown="kept" '),
		original.replace('<displayList>', '<!--keep--><displayList>'),
		`\uFEFF${original}`,
		original.replaceAll('\n', '\r\n'),
	]) {
		t.not(xml, original);
		input.guards[2].bytes = Buffer.from(xml);
		await t.throwsAsync(prepareComponentSaveCandidate(input));
	}
	input.guards[2].bytes = Buffer.concat([
		Buffer.from(original.split('Title')[0]),
		Buffer.from([0xff]),
		Buffer.from(original.split('Title')[1]),
	]);
	await t.throwsAsync(prepareComponentSaveCandidate(input));
});

test('prepareComponentSaveCandidate rejects lossy text even if parsing and reserializing would produce stable bytes', async (t) => {
	const { input, second } = await fixture(t);
	for (const value of [
		' leading',
		'trailing ',
		'  ',
		'line\r\nbreak',
		'line\rbreak',
		'broken\uD800',
		'bad\0text',
		'\uFFFE',
	]) {
		second.text = value;
		await t.throwsAsync(prepareComponentSaveCandidate(input), undefined, JSON.stringify(value));
		t.is(second.text, value);
	}
});

test('prepareComponentSaveCandidate rejects non-text changes, changed IDs and ambiguous components or nodes', async (t) => {
	const { input, first, second } = await fixture(t);
	first.visible = false;
	await t.throwsAsync(prepareComponentSaveCandidate(input));
	first.visible = true;
	second.id = 'different';
	await t.throwsAsync(prepareComponentSaveCandidate(input));
	second.id = first.id;
	await t.throwsAsync(prepareComponentSaveCandidate(input));
	second.id = 'n2';
	const pkg = input.project.packages[0];
	pkg.resources.push(structuredClone(pkg.resources[1]));
	await t.throwsAsync(prepareComponentSaveCandidate(input));
});

test('prepareComponentSaveCandidate fails closed for a missing or ambiguous guarded source', async (t) => {
	const { input } = await fixture(t);
	for (const guard of input.guards) {
		await t.throwsAsync(
			prepareComponentSaveCandidate({ ...input, guards: input.guards.filter((item) => item !== guard) }),
		);
	}
	const descriptor = input.guards[1].bytes.toString();
	input.guards[1].bytes = Buffer.from(descriptor.replace('cmp001', 'cmp002'));
	await t.throwsAsync(prepareComponentSaveCandidate(input));
	input.guards[1].bytes = Buffer.from(descriptor.replace('cmp002', 'other').replace('cmp001', 'cmp002'));
	await t.throwsAsync(prepareComponentSaveCandidate(input));
});

test('prepareComponentSaveCandidate contains sibling reads even when a path resolves outside the root', async (t) => {
	const { input, reads } = await fixture(t);
	const resolvePath = input.fileSystem.resolvePath;
	input.fileSystem.resolvePath = async (file) =>
		file.endsWith('MainView.xml') ? path.dirname(input.projectRoot) : resolvePath(file);
	await t.throwsAsync(prepareComponentSaveCandidate(input));
	t.false(reads.some((file) => file.endsWith('MainView.xml')));
});
