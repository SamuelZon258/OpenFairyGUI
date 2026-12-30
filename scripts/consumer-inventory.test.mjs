import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { snapshot } from './consumer/helpers.mjs';
import { skillSourceHashes, verifySkillDocuments } from './consumer/runtime.mjs';

function temporaryInventory(t) {
	const root = mkdtempSync(path.join(tmpdir(), 'ofgui-consumer-inventory-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(path.join(root, 'SKILL.md'), 'test');
	mkdirSync(path.join(root, 'references'));
	writeFileSync(path.join(root, 'references', 'guide.md'), 'guide');
	return root;
}

test('snapshot returns a plain object with relative paths and base64 bytes', (t) => {
	assert.deepEqual(snapshot(temporaryInventory(t)), {
		'SKILL.md': Buffer.from('test').toString('base64'),
		'references/guide.md': Buffer.from('guide').toString('base64'),
	});
});

test('snapshot preserves a root __proto__ file as an own key through JSON', (t) => {
	const root = temporaryInventory(t);
	writeFileSync(path.join(root, '__proto__'), Buffer.from([0, 255]));
	const files = snapshot(root);
	assert(Object.hasOwn(files, '__proto__'));
	assert.equal(files.__proto__, 'AP8=');
	assert.deepEqual(JSON.parse(JSON.stringify(files)), files);
});

test('verifySkillDocuments rejects an unexpected __proto__ file before reading documentation', async (t) => {
	const root = temporaryInventory(t);
	const hashes = JSON.parse(JSON.stringify(skillSourceHashes(root)));
	writeFileSync(path.join(root, '__proto__'), 'extra');
	const docs = {
		getInstalledDocumentationIndex: () => assert.fail('Unexpected file passed inventory verification'),
	};
	await assert.rejects(verifySkillDocuments(root, hashes, docs), /Skill source inventory or byte digest mismatch/);
});
