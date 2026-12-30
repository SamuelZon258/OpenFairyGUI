import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	EaseType,
	GGraph,
	ProjectType,
	readProjectAsUam,
	TransitionActionType,
	writeProjectFromUam,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import {
	applyUamTransaction,
	type UamProject,
	type UamTransitionItem,
	type UamTransitionModel,
} from '@openfairygui/core/uam';
import test, { type ExecutionContext } from 'ava';
import { publishNode } from '../src/node.js';

const lowFrameXml = '<item time="60" type="Alpha" target="prize" label="low" value="0.5"/>';
const highFrameXml = '<item time="75" type="Alpha" target="prize" label="high" value="1"/>';
const borderFrameXml = '<item time="90" type="Alpha" target="border" label="borderOnly" value="0.25"/>';
const pulseXml = `<transition name="pulse" autoPlayRepeat="4" autoPlayDelay="0.25" frameRate="30">
    <item time="0" type="Alpha" target="prize" label="start" tween="true" startValue="0" endValue="1" duration="15" label2="finish" ease="Cubic.Out" repeat="1"/>
    ${lowFrameXml}
    ${highFrameXml}
    ${borderFrameXml}
    <item time="105" type="Alpha" target="prize" label="last" value="0"/>
  </transition>`;
const otherXml = `<transition name="other" autoPlay="true">
    <item time="12" type="Alpha" target="border" label="keep" tween="true" startValue="0.75" endValue="0.25" duration="6" repeat="3" yoyo="true"/>
  </transition>`;

function alpha(time: number, targetNodeId: string, label: string, value: string): UamTransitionItem {
	return {
		name: '',
		time,
		actionType: TransitionActionType.Alpha,
		targetNodeId,
		label,
		tween: false,
		duration: 0,
		startValue: [value],
		endValue: [],
		easeType: EaseType.QuadOut,
		repeat: 0,
		yoyo: false,
		endLabel: '',
		path: '',
		customEasePath: '',
	};
}

const other: UamTransitionModel = {
	name: 'other',
	autoPlay: true,
	autoPlayTimes: 1,
	autoPlayDelay: 0,
	options: 0,
	fps: 24,
	items: [
		{ ...alpha(12, 'border', 'keep', '0.75'), tween: true, duration: 6, endValue: ['0.25'], repeat: 3, yoyo: true },
	],
};
const pulse: UamTransitionModel = {
	name: 'pulse',
	autoPlay: false,
	autoPlayTimes: 4,
	autoPlayDelay: 0.25,
	options: 0,
	fps: 30,
	items: [
		{
			...alpha(0, 'prize', 'start', '0'),
			tween: true,
			duration: 15,
			endValue: ['1'],
			endLabel: 'finish',
			easeType: EaseType.CubicOut,
			repeat: 1,
		},
		alpha(60, 'prize', 'low', '0.5'),
		alpha(75, 'prize', 'high', '1'),
		alpha(90, 'border', 'borderOnly', '0.25'),
		alpha(105, 'prize', 'last', '0'),
	],
};

function panel(project: UamProject) {
	const resource = project.packages
		.find((pkg) => pkg.id === 'main0001')
		?.resources.find((item) => item.id === 'reward01');
	if (resource?.kind !== 'component') throw new Error('Missing reward panel');
	return resource.component;
}

async function updatePulse(t: ExecutionContext, edit: (timeline: UamTransitionModel) => void, expectedXml: string) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unity-transitions-'));
	t.teardown(() => fs.rm(dir, { recursive: true, force: true }));
	const project = path.join(dir, 'Game.fairy');
	const pkg = path.join(dir, 'assets/Main');
	const xml = path.join(pkg, 'RewardPanel.xml');
	await fs.mkdir(pkg, { recursive: true });
	await fs.writeFile(project, '<projectDescription id="transitionTest" type="Unity" version="3.0"/>');
	await fs.writeFile(
		path.join(pkg, 'package.xml'),
		'<packageDescription id="main0001"><resources><component id="reward01" name="RewardPanel.xml" path="/" exported="true"/></resources></packageDescription>',
	);
	await fs.writeFile(
		xml,
		`<component size="360,240">
  <displayList>
    <graph id="border" name="outline" xy="10,10" size="120,120" type="rect" alpha="0.5"/>
    <graph id="prize" name="reward" xy="20,20" size="100,100" type="rect" alpha="0.25"/>
  </displayList>
  ${otherXml}
  ${pulseXml}
</component>`,
	);
	const source = await readProjectAsUam(new NodeIO(), project);
	t.is(source.projectType, ProjectType.Unity);
	const original = panel(source);
	t.deepEqual(original.transitions, [other, pulse]);
	t.deepEqual(
		original.displayList.map((child) => [child.id, child.alpha]),
		[
			['border', 0.5],
			['prize', 0.25],
		],
	);
	const before = structuredClone(source);
	const expected = structuredClone(original);
	const timeline = expected.transitions[1]!;
	edit(timeline);
	t.notDeepEqual(timeline, pulse);
	t.not(expectedXml, pulseXml);
	const selector = { packageId: 'main0001', componentResourceId: 'reward01', transitionName: 'pulse' };
	const updated = applyUamTransaction(source, [
		{ kind: 'updateTransition', selector, transition: structuredClone(timeline) },
	]);
	t.deepEqual(source, before);
	t.deepEqual(panel(updated), expected);
	await writeProjectFromUam(new NodeIO(), updated, project);
	// Compare the actual ordered XML tags with a literal delta, independently of the transaction payload.
	const tags = /<\/?(?:transition|item)\b[^>]*>/g;
	t.deepEqual((await fs.readFile(xml, 'utf8')).match(tags), (otherXml + expectedXml).match(tags));
	t.deepEqual(panel(await readProjectAsUam(new NodeIO(), project)), expected);

	const output = path.join(dir, 'out');
	const document = await new NodeIO().readProject(project);
	await publishNode({ document, output, packages: ['Main'], plugins: [], codeGeneration: false, compressed: false });
	t.deepEqual(await fs.readdir(output), ['Main_fui.bytes']);
	const binary = await new NodeIO().readBinary(path.join(output, 'Main_fui.bytes'), { strictReferences: true });
	const component = binary.getRoot().getPackageById('main0001')!.getComponent('RewardPanel')!;
	t.is(component.getId(), 'reward01');
	t.deepEqual(
		component.listChildren().map((child) => {
			if (!(child instanceof GGraph)) throw new Error('Expected graph');
			return [child.getId(), child.getAlpha()];
		}),
		[
			['border', 0.5],
			['prize', 0.25],
		],
	);
	t.deepEqual(
		component.listTransitions().map((transition) => transition.getName()),
		['other', 'pulse'],
	);
	for (const entry of expected.transitions) {
		const decoded = component.getTransition(entry.name)!;
		t.is(decoded.getAutoPlay(), entry.autoPlay);
		t.is(decoded.getAutoPlayTimes(), entry.autoPlayTimes);
		t.is(decoded.getAutoPlayDelay(), entry.autoPlayDelay);
		t.is(decoded.getOptions(), entry.options);
		const items = decoded.listItems();
		t.is(items.length, entry.items.length);
		for (const [index, frame] of entry.items.entries()) {
			const item = items[index]!;
			// Native data stores seconds, not the source FPS or the decoder's default frame count.
			t.is(item.getTime() / decoded.getFps(), frame.time / entry.fps);
			t.is(item.getDuration() / decoded.getFps(), frame.duration / entry.fps);
			t.is(item.getTargetId(), frame.targetNodeId);
			t.is(item.getActionType(), TransitionActionType.Alpha);
			t.is(item.getLabel(), frame.label);
			t.is(item.getTween(), frame.tween);
			t.deepEqual(item.getStartValue(), frame.startValue);
			t.deepEqual(item.getEndValue(), frame.endValue);
			if (frame.tween) {
				t.is(item.getEndLabel(), frame.endLabel);
				t.is(item.getEaseType(), frame.easeType);
				t.is(item.getRepeat(), frame.repeat);
				t.is(item.getYoyo(), frame.yoyo);
			}
		}
	}
}

test('insert a prize key at frame 90 beside the existing border key', async (t) => {
	const added = '<item time="90" type="Alpha" target="prize" label="inserted" value="0.75"/>';
	await updatePulse(
		t,
		({ items }) => {
			items.splice(4, 0, alpha(90, 'prize', 'inserted', '0.75'));
		},
		pulseXml.replace(borderFrameXml, borderFrameXml + added),
	);
});

test('change only the frame 60 alpha value, not the static prize alpha', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items[1]!.startValue = ['0.75'];
		},
		pulseXml.replace(lowFrameXml, lowFrameXml.replace('value="0.5"', 'value="0.75"')),
	);
});

test('remove only frame 75 between surviving keys on the prize alpha track', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items.splice(2, 1);
		},
		pulseXml.replace(highFrameXml, ''),
	);
});

test('join the frame 60 and 75 steps into one half-second alpha tween', async (t) => {
	const joined =
		'<item time="60" type="Alpha" target="prize" label="low" tween="true" startValue="0.5" endValue="1" duration="15" label2="high" ease="Linear"/>';
	await updatePulse(
		t,
		({ items }) => {
			const start = items[1]!;
			const end = items[2]!;
			items.splice(1, 2, {
				...start,
				tween: true,
				duration: end.time - start.time,
				endValue: end.startValue,
				endLabel: end.label,
				easeType: EaseType.Linear,
			});
		},
		pulseXml.replace(lowFrameXml, joined).replace(highFrameXml, ''),
	);
});

test('switch the opening tween from Cubic.Out to Cubic.In', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items[0]!.easeType = EaseType.CubicIn;
		},
		pulseXml.replace('Cubic.Out', 'Cubic.In'),
	);
});

test('rename both opening tween labels without moving the next frame label', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items[0]!.label = 'enter';
			items[0]!.endLabel = 'entered';
		},
		pulseXml.replace('label="start"', 'label="enter"').replace('label2="finish"', 'label2="entered"'),
	);
});

test('enable pulse autoplay without changing its count or delay', async (t) => {
	await updatePulse(
		t,
		(timeline) => {
			timeline.autoPlay = true;
		},
		pulseXml.replace('name="pulse"', 'name="pulse" autoPlay="true"'),
	);
});

test('increase the opening segment repeat without changing timeline repetition', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items[0]!.repeat = 2;
		},
		pulseXml.replace('repeat="1"', 'repeat="2"'),
	);
});

test('enable yoyo on the already repeating opening segment', async (t) => {
	await updatePulse(
		t,
		({ items }) => {
			items[0]!.yoyo = true;
		},
		pulseXml.replace('repeat="1"', 'repeat="1" yoyo="true"'),
	);
});
