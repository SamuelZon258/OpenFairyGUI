import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { snapshot } from '../consumer/helpers.mjs';
import { isMain, readJson, ROOT } from '../repo-utils.mjs';

// The CLI has no rule field. Match known validator templates, never emit project-controlled text.
function diagnosticRule({ code, path, message }) {
	if (code === 'invalid_uam') {
		if (
			path.endsWith('.group') &&
			/^loader(?:3D)? display nodes must not declare a group reference\.$/.test(message)
		)
			return 'loader-group';
		if (/\.actions\[\d+\]\.targetNodeId$/.test(path) && message.startsWith('Unknown target node id '))
			return 'action-target';
	}
	if (code === 'dangling_resource_reference' && message.endsWith(' must target image.')) return 'image-reference';
	if (code === 'corrupt_source' && message === 'Invalid PNG source.') return 'invalid-png';
	return 'unknown';
}

export function summarizeValidation({ status, complete, diagnostics }) {
	if (typeof complete !== 'boolean' || !Array.isArray(diagnostics)) throw new Error('Invalid validation report.');
	const groups = new Map();
	let expectedStatus = complete ? 'valid' : 'incomplete';
	for (const diagnostic of diagnostics) {
		const { code, severity, path, message } = diagnostic;
		if (typeof code !== 'string' || !/^[a-z][a-z0-9_]*$/.test(code)) throw new Error('Invalid diagnostic code.');
		if (!['error', 'warning', 'info'].includes(severity) || typeof path !== 'string' || typeof message !== 'string')
			throw new Error('Invalid diagnostic.');
		if (severity === 'error') expectedStatus = 'invalid';
		const rule = diagnosticRule(diagnostic);
		const key = `${code}:${rule}`;
		if (!groups.has(key)) groups.set(key, { code, rule, count: 0 });
		groups.get(key).count++;
	}
	if (status !== expectedStatus) throw new Error('Invalid validation status.');
	return {
		status,
		complete,
		total: diagnostics.length,
		groups: [...groups.keys()].sort().map((key) => groups.get(key)),
	};
}

export function summarizeCliOutput(exitCode, stdout) {
	try {
		const { command, success, result } = JSON.parse(stdout);
		const summary = summarizeValidation(result);
		if (
			command === 'validate' &&
			success === (exitCode === 0) &&
			exitCode === { valid: 0, invalid: 1, incomplete: 3 }[summary.status]
		)
			return summary;
	} catch {
		// Neither a parser error nor the CLI failure envelope is safe to echo for a local project.
	}
	throw new Error('Validation failed without a usable report.');
}

export async function collectBaseline(projectPath) {
	const cli = path.join(ROOT, 'packages/cli/bin/cli.cjs');
	const args = [cli, 'validate', path.resolve(projectPath), '--json'];
	let output;
	try {
		output = await promisify(execFile)(process.execPath, args, { maxBuffer: 16 * 1024 * 1024 });
	} catch (error) {
		// execFile rejects on exits 1 and 3 even when stdout contains a full validation report.
		return summarizeCliOutput(error.code, error.stdout);
	}
	return summarizeCliOutput(0, output.stdout);
}

// The consumer examples are not workspace packages. Run their unchanged sources against local builds.
async function loadExamples(root) {
	const scope = path.join(root, 'node_modules/@openfairygui');
	mkdirSync(scope, { recursive: true });
	for (const name of ['core', 'functions', 'backend'])
		symlinkSync(path.join(ROOT, 'packages', name), path.join(scope, name), 'junction');
	for (const file of ['create-demo-project.mjs', 'publish-restore/index.mjs', 'reward-panel-states/index.mjs']) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		copyFileSync(path.join(ROOT, 'examples', file), path.join(root, file));
	}
	const { createRewardPanelProject } = await import(pathToFileURL(path.join(root, 'reward-panel-states/index.mjs')));
	const { IMAGE_BYTES } = await import(pathToFileURL(path.join(root, 'publish-restore/index.mjs')));
	return { createRewardPanelProject, IMAGE_BYTES };
}

function unityProject(root, id, { children = '', controller = '', resources = '', files = {} }) {
	const dir = path.join(root, id);
	const project = path.join(dir, 'Example.fairy');
	const sources = {
		'Example.fairy': '<projectDescription id="baseline" type="Unity" version="3.0"/>',
		'assets/Main/package.xml': `<packageDescription id="pkgmain1"><resources><component id="view" name="View.xml"/>${resources}</resources></packageDescription>`,
		'assets/Main/View.xml': `<component size="100,100">${controller}<displayList>${children}</displayList></component>`,
		...files,
	};
	for (const [file, bytes] of Object.entries(sources)) {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		writeFileSync(path.join(dir, file), bytes);
	}
	return project;
}

async function publicBaseline() {
	const root = mkdtempSync(path.join(tmpdir(), 'ofgui-baseline-'));
	try {
		const { createRewardPanelProject, IMAGE_BYTES } = await loadExamples(root);
		const samples = [];
		async function record(id, actionIds, fixture) {
			const projectPath = fixture ? unityProject(root, id, fixture) : await createRewardPanelProject(root);
			const directory = path.dirname(projectPath);
			const before = snapshot(directory);
			const validation = await collectBaseline(projectPath);
			assert.deepEqual(snapshot(directory), before, `Validation changed ${id}`);
			const inputSha256 = createHash('sha256')
				.update(JSON.stringify(Object.entries(before).sort()))
				.digest('hex');
			samples.push({ id, target: fixture ? 'Unity' : 'Layabox', inputSha256, actionIds, validation });
		}

		await record('reward-panel', ['project.open']);
		await record('loader-group', ['loader.group.set'], {
			children:
				'<group id="n50" name="top" xy="0,0" size="10,10"/>' +
				'<loader id="n86" name="medal" group="n50" xy="0,0" size="10,10"/>' +
				'<loader id="n87" name="badge" group="n50" xy="0,0" size="10,10"/>',
		});
		const icon = '<image id="icon" name="Icon.png" exported="true"/>';
		await record('cross-package-image', ['resource.reference.crossPackage'], {
			children: '<image id="n1" name="icon" src="icon" pkg="pkgshare" xy="0,0" size="2,2"/>',
			resources: icon,
			files: {
				'assets/Main/Icon.png': Buffer.from(IMAGE_BYTES.blue, 'base64'),
				'assets/Shared/package.xml': `<packageDescription id="pkgshare"><resources>${icon}</resources></packageDescription>`,
				'assets/Shared/Icon.png': Buffer.from(IMAGE_BYTES.red, 'base64'),
			},
		});
		await record('font-attributes', ['font.ttf.render', 'font.ttf.size'], {
			resources: '<font id="fontMeta1" name="TmpFont.ttf" renderMode="sdfaa" samplePointSize="60"/>',
			files: { 'assets/Main/TmpFont.ttf': 'metadata probe only' },
		});
		await record('dangling-references', ['controller.action.changePage', 'image.instance.insert'], {
			controller:
				'<controller name="state" pages="0,Start"><action type="change_page" objectId="absent" controller="state" targetPage="0"/></controller>',
			children: '<image id="n1" name="icon" src="missing" xy="0,0" size="2,2"/>',
		});
		await record('corrupt-image', ['resource.update.single'], {
			resources: icon,
			files: { 'assets/Main/Icon.png': Buffer.from([0, 1, 2]) },
		});
		return {
			cliVersion: readJson(path.join(ROOT, 'packages/cli/package.json')).version,
			roundTrip: 'unverified',
			publish: { native: 'unverified', official: 'unverified' },
			samples,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

if (isMain(import.meta.url)) {
	const args = process.argv.slice(2);
	try {
		if (args.length === 1 && args[0] === '--json') console.log(JSON.stringify(await publicBaseline(), null, 2));
		else if (args.length === 2 && args[0] === '--project' && args[1].trim() && !args[1].startsWith('-'))
			console.log(JSON.stringify(await collectBaseline(args[1]), null, 2));
		else throw new Error('Usage: node scripts/editor-matrix/baseline.mjs --json | --project <path>');
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
