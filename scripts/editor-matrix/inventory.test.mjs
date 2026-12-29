import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { git, readJson, ROOT } from '../repo-utils.mjs';
import { inventory } from './inventory.mjs';

const builder = 'ui/assets/Builder';
const panel = `${builder}/dialogs/ImageEditDialog.xml`;
const action = {
	id: 'image.scale9.set',
	domain: 'image',
	verb: 'set',
	subject: 'scale9',
	sourceVersion: '6.1.4',
	preconditions: ['image'],
	contexts: [{ target: 'Unity', publisher: 'native' }],
	operations: ['setImageResourceProps'],
	defaultEvidence: 'unverified',
	counterexample: 'tile',
};
const surface = { source: `FairyGUI-Editor/${panel}`, anchor: 'grid0', actionIds: [action.id] };

function write(root, file, contents) {
	mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
	writeFileSync(path.join(root, file), contents);
}

function catalog(root, actions = [action], surfaces = [surface]) {
	write(root, 'agent/editor-matrix/actions.json', JSON.stringify(actions));
	write(
		root,
		'agent/editor-matrix/surfaces.json',
		JSON.stringify({
			editorVersion: '6.1.4',
			editorVersionBasis: 'test baseline',
			surfaces,
		}),
	);
}

function fixture(t, extra = []) {
	const root = mkdtempSync(path.join(tmpdir(), 'ofgui-inventory-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	git(root, ['init', '--quiet']);
	const fixturePath = 'fixtures/FairyGUI-Editor';
	const editor = path.join(root, fixturePath);
	write(root, 'references.json', JSON.stringify({ submodules: [{ path: fixturePath, probe: 'ui/project.fairy' }] }));
	write(root, '.gitmodules', `[submodule "ui"]\npath = ${fixturePath}\nurl = https://example.invalid/ui.git\n`);
	write(editor, 'ui/project.fairy', 'fixture');
	write(editor, panel, '<component name="grid0"/><component name="grid1"/>');
	write(editor, `${builder}/icons/ok.png`, 'icon');
	for (const file of extra) write(editor, file, '<component/>');
	const sha = pin(root, fixturePath);
	catalog(root);
	return { root, editor, sha, fixturePath };
}

function pin(root, fixturePath) {
	const child = path.join(root, fixturePath);
	git(child, ['init', '--quiet']);
	git(child, ['config', 'core.autocrlf', 'false']);
	git(child, ['add', '--all']);
	git(child, [
		'-c',
		'user.name=Repository Test',
		'-c',
		'user.email=test@example.invalid',
		'commit',
		'--quiet',
		'--no-gpg-sign',
		'-m',
		'fixture',
	]);
	const sha = git(child, ['rev-parse', 'HEAD']).trim();
	git(root, ['update-index', '--add', '--cacheinfo', `160000,${sha},${fixturePath}`]);
	return sha;
}

test('dirty input is not absence', (t) => {
	const { root: dirtyRoot, editor } = fixture(t);
	write(editor, panel, 'changed');
	assert.throws(() => inventory(dirtyRoot), /dirty/);
});

test('many controls one action', (t) => {
	const { root, sha } = fixture(t);
	catalog(root, [action], [surface, { ...surface, anchor: 'grid1' }]);
	const report = inventory(root);
	assert.equal(report.actions.filter((a) => a.id === 'image.scale9.set').length, 1);
	assert.deepEqual(report.pins, { 'FairyGUI-Editor': sha });
	assert.equal(report.actions[0].sourceVersion, `6.1.4;FairyGUI-Editor@${sha}`);
	assert.deepEqual(report.unmapped, []);
});

test('sourceVersion uses only relevant pins, sorted independently of surface order', (t) => {
	const { root, sha } = fixture(t);
	const example = 'fixtures/FairyGUI-unity';
	const manifest = readJson(path.join(root, 'references.json'));
	manifest.submodules.push({ path: example, probe: 'package.xml' });
	write(root, 'references.json', JSON.stringify(manifest));
	git(root, ['config', '-f', '.gitmodules', 'submodule.example.path', example]);
	git(root, ['config', '-f', '.gitmodules', 'submodule.example.url', 'https://example.invalid/unity.git']);
	write(root, `${example}/package.xml`, '<image scale="9grid"/>');
	const exampleSha = pin(root, example);
	const other = { ...action, id: 'image.scale9.tile' };
	catalog(
		root,
		[action, other],
		[
			{ source: 'FairyGUI-unity/package.xml', anchor: '9grid', actionIds: [action.id] },
			{ ...surface, actionIds: [action.id, other.id] },
		],
	);
	const { actions } = inventory(root);
	assert.equal(actions[0].sourceVersion, `6.1.4;FairyGUI-Editor@${sha};FairyGUI-unity@${exampleSha}`);
	assert.equal(actions[1].sourceVersion, `6.1.4;FairyGUI-Editor@${sha}`);
	write(root, `${example}/package.xml`, 'changed');
	assert.throws(() => inventory(root), /FairyGUI-unity: dirty/);
});

test('only a new tracked panel is unmapped', (t) => {
	const added = `${builder}/inspectors/popup/NewPanel.xml`;
	const { root } = fixture(t, [added, 'ui/assets/Basic/Other.xml']);
	assert.deepEqual(inventory(root).unmapped, [`FairyGUI-Editor/${added}`]);
});

test('incomplete, mismatched or missing references stop inventory', (t) => {
	const { root, editor, fixturePath } = fixture(t);
	rmSync(path.join(editor, 'ui/project.fairy'));
	assert.throws(() => inventory(root), /incomplete/);
	git(root, ['update-index', '--cacheinfo', `160000,${'1'.repeat(40)},${fixturePath}`]);
	assert.throws(() => inventory(root), /mismatch/);
	rmSync(editor, { recursive: true });
	assert.throws(() => inventory(root), /missing/);
});

test('catalog rejects duplicate IDs, dangling mappings, unsourced actions and stale anchors', (t) => {
	const { root } = fixture(t);
	catalog(root, [action, action]);
	assert.throws(() => inventory(root), /duplicate/i);
	catalog(root, [action], [{ ...surface, actionIds: ['unknown'] }]);
	assert.throws(() => inventory(root), /unknown/);
	catalog(root, [action, { ...action, id: 'image.scale9.tile' }]);
	assert.throws(() => inventory(root), /no source/i);
	catalog(root, [action], [{ ...surface, anchor: 'missing' }]);
	assert.throws(() => inventory(root), /anchor/i);
	catalog(root, [action], [{ ...surface, source: 'FairyGUI-Editor/removed.xml' }]);
	assert.throws(() => inventory(root), /tracked/i);
});

test('exclusions need reasons and actions sort by ID independently of controls', (t) => {
	const menu = `${builder}/MenuBar.xml`;
	const { root } = fixture(t, [menu]);
	const exclusion = { source: `FairyGUI-Editor/${menu}`, anchor: '<component', actionIds: [], reason: ' ' };
	const actions = [{ ...action, id: 'image.scale9.tile' }, action];
	const mapped = { ...surface, actionIds: actions.map((a) => a.id) };
	catalog(root, actions, [mapped, exclusion]);
	assert.throws(() => inventory(root), /reason/i);
	catalog(root, actions, [mapped, { ...exclusion, reason: 'dynamic menu container' }]);
	const report = inventory(root);
	assert.deepEqual(
		report.actions.map((a) => a.id),
		['image.scale9.set', 'image.scale9.tile'],
	);
	assert.deepEqual(report.unmapped, []);
});

test('positive atlas rotation excludes Layabox native publishing', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const rotation = actions.find((a) => a.id === 'atlas.rotate.set');
	assert.ok(rotation.contexts.some((c) => c.target === 'Unity' && c.publisher === 'native'));
	assert.ok(!rotation.contexts.some((c) => c.target === 'Layabox' && c.publisher === 'native'));
});

test('publish.extension.set excludes both Unity publishers because the project extension is fixed', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const extension = actions.find((a) => a.id === 'publish.extension.set');
	assert.ok(!extension.contexts.some((c) => c.target === 'Unity'));
	for (const target of ['Layabox', 'CocosCreator']) {
		assert.ok(
			extension.contexts.some((c) => c.target === target && c.publisher === 'native'),
			target,
		);
	}
});

test('official guide sections supplement commands without implying a version or batch updates', () => {
	const { officialManuals } = readJson(path.join(ROOT, 'agent/editor-matrix/surfaces.json'));
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const ids = new Set(actions.map((a) => a.id));
	for (const { actionIds } of officialManuals) {
		assert.ok(actionIds.length && !actionIds.includes('resource.update.batch'));
		for (const id of actionIds) assert.ok(ids.has(id), id);
	}
	for (const [id, page, heading] of [
		['resource.move.crossPackage', '', '一般操作'],
		['package.export', 'export/', '导出资源包'],
		['package.import', 'export/', '导入资源包'],
		['resource.unused.audit', 'tools/', '查找未使用资源'],
		['resource.duplicate.merge', 'tools/', '查找重复的资源'],
	]) {
		const manual = officialManuals.find((m) => m.actionIds.includes(id));
		assert.equal(manual?.url, `https://fairygui.com/docs/editor/${page}`, id);
		assert.ok(manual.section.endsWith(heading));
		assert.equal(manual.version, 'unversioned');
	}
});

const spec = 'docs/superpowers/specs/2026-12-29-headless-authoring-design.md';

test('single-resource APIs do not substantiate the batch update candidate', () => {
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const { surfaces } = readJson(path.join(ROOT, 'agent/editor-matrix/surfaces.json'));
	const methods = surfaces.filter((s) => /UpdateResource(?:Dialog)? \(\$pi:/.test(s.anchor));
	assert.equal(methods.length, 2);
	for (const method of methods) assert.deepEqual(method.actionIds, ['resource.update.single']);
	const batch = actions.find((a) => a.id === 'resource.update.batch');
	assert.deepEqual(batch.operations, []);
	const sources = surfaces.filter((s) => s.actionIds.includes(batch.id));
	assert.equal(sources.length, 1);
	assert.equal(sources[0].source, spec);
	assert.equal(sources[0].anchor, '批量导入更新');
	assert.equal(sources[0].sourceGap.status, 'unverified');
	assert.ok(sources[0].sourceGap.reason.trim());
});

test('only an anchored, tracked requirement can identify an unverified candidate without operations', (t) => {
	const { root } = fixture(t);
	const batch = { ...action, id: 'resource.update.batch', operations: [] };
	const gap = {
		source: spec,
		anchor: '批量导入更新',
		actionIds: [batch.id],
		sourceGap: { status: 'unverified', reason: 'No official batch command found' },
	};
	write(root, spec, '批量导入更新');
	catalog(root, [action, batch], [surface, gap]);
	assert.throws(() => inventory(root), /tracked/i);
	git(root, ['add', '--', spec]);
	assert.equal(inventory(root).actions[1].sourceVersion, '6.1.4;candidate@2026-12-29-headless-authoring-design.md');
	catalog(root, [batch], [{ ...gap, anchor: 'not in spec' }]);
	assert.throws(() => inventory(root), /anchor/i);
	for (const sourceGap of [
		undefined,
		{ status: 'verified', reason: 'spec only' },
		{ status: 'unverified', reason: ' ' },
	]) {
		catalog(root, [batch], [{ ...gap, sourceGap }]);
		assert.throws(() => inventory(root), /unverified/i);
	}
	catalog(root, [{ ...batch, operations: ['replaceResourceBytes'] }], [gap]);
	assert.throws(() => inventory(root), /candidate/i);
	catalog(root, [batch], [gap, { ...surface, actionIds: [batch.id] }]);
	assert.throws(() => inventory(root), /candidate/i);
});

test('checked-in catalog covers the five review domains and names only declared operations', async () => {
	const { CONTRACT_SNAPSHOT } = await tsImport('../../packages/backend/src/generated/contracts.ts', import.meta.url);
	const actions = readJson(path.join(ROOT, 'agent/editor-matrix/actions.json'));
	const { surfaces } = readJson(path.join(ROOT, 'agent/editor-matrix/surfaces.json'));
	const ids = new Set(actions.map((a) => a.id));
	assert.equal(ids.size, actions.length);
	assert.deepEqual(
		new Set(actions.map((a) => a.domain)),
		new Set(['project', 'image', 'media', 'component', 'interaction']),
	);
	for (const kind of [
		'display',
		'display2',
		'xy',
		'size',
		'look',
		'color',
		'animation',
		'text',
		'icon',
		'fontSize',
	]) {
		assert.ok(ids.has(`gear.${kind}.set`), kind);
	}
	assert.deepEqual(new Set(surfaces.flatMap((s) => s.actionIds)), ids);
	for (const id of [
		'image.scale9.set',
		'image.scale9.tile',
		'image.trim.disable',
		'image.instance.tint',
		'loader.group.set',
		'resource.move.crossPackage',
	]) {
		assert.ok(ids.has(id), id);
	}
	for (const { id, operations, defaultEvidence, counterexample, contexts } of actions) {
		assert.ok(defaultEvidence.trim() && counterexample.trim(), id);
		assert.ok(contexts.length, id);
		for (const op of operations) assert.ok(Object.hasOwn(CONTRACT_SNAPSHOT.operations, op), `${id}: ${op}`);
	}
	for (const { source, anchor, actionIds, reason } of surfaces) {
		assert.ok(anchor.trim() && (actionIds.length || reason?.trim()), source);
	}
});
