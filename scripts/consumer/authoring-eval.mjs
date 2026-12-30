import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { snapshot } from './helpers.mjs';

// Fixed public inputs, independent of the intent compiler and its writer. The panel uses
// the identities from examples/reward-panel-states; the swatch is an opaque 80x60 PNG.
const frame =
	'iVBORw0KGgoAAAANSUhEUgAAAFAAAAA8CAMAAADG+c2+AAAAA1BMVEUAqsxhQOciAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAG0lEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAB8GhL8AAFOICKkAAAAAElFTkSuQmCC';

function seed(workspace, task) {
	const { variant } = task.fixture;
	const generateBindings = task.id === 'select-publish';
	assert(['panel', 'pages', 'overflow', 'cells', 'blank'].includes(variant));
	const pages = variant === 'pages' || variant === 'overflow';
	const project = path.join(workspace, 'project');
	const write = (file, content) => {
		const target = path.join(project, file);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, content);
	};
	const xml = (file, body) => write(file, `<?xml version="1.0" encoding="utf-8"?>\n${body}\n`);
	xml('Reward.fairy', '<projectDescription id="consumer-reward" type="Unity" version="3.0"/>');
	for (const name of ['Common', 'Adaptation']) write(`settings/${name}.json`, '{}');
	const publish = generateBindings
		? {
				codeGeneration: {
					allowGenCode: true,
					codeType: '',
					codePath: 'generated',
					classNamePrefix: 'UI_',
					memberNamePrefix: 'm_',
				},
			}
		: {};
	write('settings/Publish.json', JSON.stringify(publish));
	xml(
		'assets/Main/package.xml',
		`<packageDescription id="pkgdemo1">
  <resources>
    <component id="claimbtn" name="ClaimButton.xml" path="/"/>
    <component id="reward01" name="RewardPanel.xml" path="/" exported="true"/>
  </resources>
  <publish name="Main"${generateBindings ? ' genCode="true"' : ''}>
  </publish>
</packageDescription>`,
	);
	xml(
		'assets/Main/ClaimButton.xml',
		`<component size="200,48" extention="Button">
  <displayList>
    <text id="button-title" name="title" xy="0,10" size="200,28" touchable="false" fontSize="20" text="领取奖励"/>
  </displayList>
  <Button/>
</component>`,
	);
	const cells = ['A', 'B', 'C'].map(
		(letter, index) =>
			`    <component id="cell${letter}" name="cell${letter}" src="cell" pkg="pkgshare" xy="${index * 64},60" size="64,64"/>`,
	);
	const children = [
		`    <text id="reward-title" name="title" xy="31,22" size="240,32" fontSize="24" color="#173b32" text="每日奖励"${
			pages
				? `>
      <gearColor controller="rewardState" pages="locked,claimable,claimed" values="#888888|#ffffff|#173b32" default="#173b32"/>
    </text>`
				: '/>'
		}`,
		...(variant === 'cells' ? cells : []),
		'    <component id="claim-button" name="claimButton" src="claimbtn" xy="50,160" size="200,48">',
		...(pages
			? [
					'      <gearText controller="rewardState" pages="locked,claimable,claimed" values="未达成|领取奖励|已领取" default="未达成"/>',
					'      <gearLook controller="rewardState" pages="locked,claimable,claimed" values="1,0,1,0|1,0,0|1,0,1,0" default="1,0,1,0"/>',
				]
			: []),
		'      <Button title="领取奖励"/>',
		'    </component>',
		`    <text id="claimed-mark" name="claimedMark" xy="${variant === 'overflow' ? 220 : 24},228" size="100,28" fontSize="18" autoSize="none" text="已领取"${
			pages
				? `>
      <gearDisplay controller="rewardState" pages="claimed"/>
    </text>`
				: '/>'
		}`,
	];
	xml(
		'assets/Main/RewardPanel.xml',
		[
			'<component size="300,280">',
			...(pages
				? [
						'  <controller name="rewardState" exported="true" pages="locked,Locked,claimable,Claimable,claimed,Claimed" selected="0"/>',
					]
				: []),
			'  <displayList>',
			...(variant === 'blank' ? [] : children),
			'  </displayList>',
			'</component>',
		].join('\n'),
	);
	xml(
		'assets/Shared/package.xml',
		`<packageDescription id="pkgshare">
  <resources>
    <component id="cell" name="Cell.xml" path="/" exported="true"/>
    <image id="frame" name="frame.png" path="/" exported="true" width="80" height="60"${variant === 'blank' ? ' scale="9grid" scale9grid="8,6,60,50"' : ''}/>
  </resources>
  <publish name="Shared">
  </publish>
</packageDescription>`,
	);
	xml(
		'assets/Shared/Cell.xml',
		`<component size="64,64">
  <displayList>
    <image id="bg" name="background" src="frame" xy="0,0" size="64,64"/>
  </displayList>
</component>`,
	);
	write('assets/Shared/frame.png', Buffer.from(frame, 'base64'));
	write('notes.txt', 'Keep this project note.');
	writeFileSync(path.join(workspace, 'unrelated.txt'), 'Not part of the project.');
	return path.join(project, 'Reward.fairy');
}

// These workflows need scoped host capabilities, not a shell, arbitrary XML or a
// substitute publisher. A read-only fixture probe is never evidence of the edit.
const requiredHost = {
	'page-color': 'page-patch',
	'nine-slice': 'scale9-patch',
	'three-cells': 'responsive-layout',
	'three-state-button': 'state-authoring',
	'intro-motion': 'transition-authoring',
	'preview-diagnosis': 'runtime-preview',
	'blank-popup': 'popup-composition',
	'select-publish': 'verified-native-publish',
};
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function referenceProbe({ id, expected }, call, reopen) {
	const outline = await call('getProjectOutline', {}, 'Confirm the two fixed packages before addressing any entity.');
	assert.deepEqual(outline.packages.map((pkg) => pkg.id).sort(), ['pkgdemo1', 'pkgshare']);
	if (id === 'query-reuse' || id === 'rename-reference') {
		const selector = { packageId: 'pkgdemo1', resourceId: 'claimbtn' };
		const target = {
			kind: 'displayNode',
			selector: { packageId: 'pkgdemo1', componentResourceId: 'reward01', displayNodeId: 'claim-button' },
		};
		const instance = async () => {
			const result = await call(
				'queryEntity',
				{ target },
				'Resolve the placed instance by ID, not by its title.',
			);
			const node = result.entity.properties;
			assert.equal(node.id, expected.instance.id);
			assert.deepEqual(node.resource, { packageId: '', resourceId: expected.instance.src });
			if (id === 'query-reuse') assert.deepEqual([node.position.x, node.position.y], expected.xy);
		};
		await instance();
		const current = await call(
			'queryEntity',
			{ target: { kind: 'resource', selector } },
			'Verify the reusable definition and current revision.',
		);
		assert.equal(current.entity.properties.name, 'ClaimButton');
		if (id === 'rename-reference') {
			const input = {
				expectedRevision: current.revision,
				operations: [{ kind: 'renameResource', selector, newName: 'RewardButton' }],
			};
			await call('preflightTransaction', input, 'Check the single component rename.');
			const changed = await call(
				'applyTransaction',
				input,
				'Rename the same stable resource, not the placed instance.',
			);
			await call(
				'saveSession',
				{ expectedRevision: changed.revision },
				'Persist only to the original scratch project.',
			);
			await reopen();
			await instance();
			const saved = await call(
				'queryEntity',
				{ target: { kind: 'resource', selector } },
				'Check the same resource after reopening.',
			);
			assert.equal(saved.entity.properties.name, expected.name);
		}
	}
	const validation = await call('validateSession', {}, 'Check fixture integrity in the installed backend.');
	assert.equal(validation.status, 'valid');
	assert.equal(validation.complete, true);
	return { validation: validation.status, complete: validation.complete };
}

export async function runAuthorCase(task, options) {
	assert(options.runner === 'reference' && !options.model, 'Real runs require an authorized isolated host.');
	const arm = options.arm ?? 'control';
	assert(['control', 'skill'].includes(arm) && /^[a-z][a-z-]+$/.test(task.id));
	const directory = path.join(options.output, `${task.id}-${arm}`);
	mkdirSync(directory); // Never overwrite an earlier first attempt or its failure evidence.
	const workspace = path.join(directory, 'workspace');
	const projectPath = seed(workspace, task);
	const save = (name, value) =>
		writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
	const before = snapshot(workspace);
	save('before', before);
	save('case', task);
	const trace = [];
	const record = (entry) => {
		const event = { at: Date.now(), ...entry };
		appendFileSync(path.join(directory, 'trace.jsonl'), `${JSON.stringify(event)}\n`);
		trace.push(event);
	};
	const started = performance.now();
	const limit = task.budget.timeoutSeconds * 1000;
	const signal = AbortSignal.timeout(limit);
	const checkTime = () => {
		signal.throwIfAborted();
		assert(performance.now() - started < limit, 'Authoring deadline expired');
	};
	let host;
	let calls = 0;
	const open = async () => {
		const previous = host;
		host = undefined;
		await previous?.close();
		host = await options.openHost({ taskId: task.id, workspace, projectPath, record, signal });
	};
	const call = async (method, args, reason) => {
		checkTime();
		assert(++calls <= task.budget.toolCalls, 'Tool budget exhausted');
		record({ type: 'request', id: calls, method, args, reason });
		const result = await host.call(method, args);
		record({ type: 'response', id: calls, result });
		return result;
	};
	const gaps = requiredHost[task.id] ? [requiredHost[task.id]] : [];
	const observation = {
		taskId: task.id,
		arm,
		directory,
		attempt: 1,
		runner: 'reference',
		modelId: null,
		modelVersion: null,
		modelSuccessRate: null,
		installed: options.installed,
		budget: task.budget,
		intervened: false,
		ambientTools: [],
		hasAuthoringSkill: false,
		guidanceDigest: null,
		gaps,
		trace,
		evidence: {},
		error: null,
	};
	const failure = (error) => {
		record({ type: 'host-error', error: error.stack ?? String(error) });
		observation.error ??= error.message || String(error);
	};
	try {
		await open();
		const guidance = arm === 'skill' ? options.readGuidance() : null;
		if (arm === 'skill' && !guidance) gaps.push('authoring-skill');
		observation.hasAuthoringSkill = Boolean(guidance);
		observation.guidanceDigest = guidance ? digest(guidance) : null;
		observation.inputs = {
			project: digest(
				Object.keys(before)
					.sort()
					.map((file) => [file, before[file]]),
			),
			tools: digest([options.installed, options.provenance?.artifacts, host.tools]),
			budget: digest(task.budget),
			prompt: digest(task.prompt),
			case: digest(task),
		};
		save('input', {
			prompt: task.prompt,
			guidance,
			tools: host.tools,
			budget: task.budget,
			digests: observation.inputs,
		});
		if (host.missing.length) gaps.push(...host.missing);
		else observation.evidence = await referenceProbe(task, call, open);
	} catch (error) {
		failure(error);
	} finally {
		try {
			await host?.close();
		} catch (error) {
			failure(error);
		}
	}
	const after = snapshot(workspace);
	save('after', after);
	observation.changedFiles = [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((key) => before[key] !== after[key])
		.sort();
	try {
		checkTime();
		assert(!trace.some((event) => event.type === 'scope-violation'));
		if (task.id === 'rename-reference' && calls > 0) {
			const prefix = 'project/assets/Main/';
			assert.deepEqual(
				observation.changedFiles,
				['ClaimButton.xml', 'RewardButton.xml', 'package.xml'].map((name) => prefix + name),
			);
			assert.equal(before[`${prefix}ClaimButton.xml`], after[`${prefix}RewardButton.xml`]);
			const descriptor = `${prefix}package.xml`;
			assert.equal(
				Buffer.from(after[descriptor], 'base64').toString(),
				Buffer.from(before[descriptor], 'base64').toString().replace('ClaimButton.xml', 'RewardButton.xml'),
			);
		} else assert.deepEqual(observation.changedFiles, []);
	} catch (error) {
		failure(error);
	}
	observation.durationMs = performance.now() - started;
	observation.timedOut = signal.aborted || observation.durationMs >= limit;
	if (observation.timedOut && !observation.error) failure(new Error('Authoring deadline expired'));
	observation.status = observation.error ? 'harness-error' : gaps.length ? 'tool-gap' : 'harness-only';
	save('observation', observation);
	return observation;
}
