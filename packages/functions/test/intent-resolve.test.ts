import fs from 'node:fs';
import { mock } from 'node:test';
import { Document, liftDocumentToUamProject } from '@openfairygui/core';
import test from 'ava';
import { compileIntent, resolveNode, type AuthorRequest } from '../src/index.js';

const scope = { packageId: 'main', componentResourceId: 'reward01' };
const component = 'Main/RewardPanel';
function fixture(duplicate = false) {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main');
	const other = doc.createComponent('Other').setId('other').setPath('/');
	other.addChild(doc.createGGraph('claimButton').setId('wrong'));
	main.addResource(other);
	const panel = doc.createComponent('RewardPanel').setId('reward01').setPath('/').setSize(360, 280);
	panel.addChild(doc.createGGraph('claimButton').setId('claim-button'));
	if (duplicate) panel.addChild(doc.createGTextField('claimButton').setId('another'));
	main.addResource(panel);
	const shared = doc.createPackage('Shared').setId('shared01');
	for (const id of ['icons', 'buttons']) {
		shared.addResource(
			doc.createImageResource('blue').setFileName('blue.png').setId(id).setPath(`/${id}/`).setExported(true),
		);
	}
	return liftDocumentToUamProject(doc);
}

const scale9 = { kind: 'scale9', target: 'Shared/icons/blue.png', insets: [1, 1, 1, 1], tiles: [] } satisfies Extract<
	NonNullable<AuthorRequest['patch']>[number],
	{ kind: 'scale9' }
>;
function codes(request: AuthorRequest) {
	return compileIntent(fixture(), request)
		.blockers.map((b) => b.code)
		.sort();
}

test('scope before name', (t) => {
	const selected = resolveNode(fixture(), scope, 'claimButton');
	t.deepEqual(selected, { packageId: 'main', componentResourceId: 'reward01', displayNodeId: 'claim-button' });
	t.deepEqual(resolveNode(fixture(true), scope, '#claim-button'), selected);
	t.like(resolveNode(fixture(), scope, 'claim-button'), { code: 'node_missing' });
	t.like(resolveNode(fixture(), scope, '#claimButton'), { code: 'node_missing' });
});

test('collect every blocker', (t) => {
	const project = fixture(true);
	const plan = compileIntent(project, {
		component,
		children: [{ name: 'icon', kind: 'image', resource: 'Shared/absent.png' }],
		patch: [{ kind: 'set', target: 'claimButton', props: { visible: false } }, scale9],
	});
	t.deepEqual(plan.blockers.map((b) => b.code).sort(), ['ambiguous', 'asset_missing', 'shared_scope']);
	t.deepEqual(plan.operations, []);
	t.true(plan.blockers.every((b) => !!b.next));
	const duplicate = resolveNode(project, scope, 'claimButton');
	t.like(duplicate, {
		code: 'ambiguous',
		candidates: ['main/reward01/#another (text)', 'main/reward01/#claim-button (graph)'],
	});
	const root = project.packages[0]!.resources[1]!;
	if (root.kind !== 'component') throw new Error('Missing panel');
	root.component.displayList.reverse();
	t.deepEqual(resolveNode(project, scope, 'claimButton'), duplicate);
});

test('root creation requires a real package, a unique identity and compatible declared intent', (t) => {
	t.deepEqual(codes({ component: 'Main/New' }), ['component_missing']);
	const create = { size: [360, 280] as [number, number] };
	t.deepEqual(codes({ component: 'Missing/New', create }), ['package_missing']);
	const added = compileIntent(fixture(), { component: 'Main/New', create });
	t.deepEqual(added.blockers, []);
	t.like(added.operations[0], {
		kind: 'addComponent',
		component: { name: 'New', path: '/', component: { size: { width: 360, height: 280 } } },
	});
	t.deepEqual(codes({ component, create }), []);
	t.deepEqual(codes({ component, create: { size: [1, 1] } }), ['intent_conflict']);
	t.deepEqual(codes({ component, create, children: [{ kind: 'text', name: 'claimButton' }] }), ['intent_conflict']);
	t.deepEqual(codes({ component: 'Shared/icons/blue.png', create }), ['kind_mismatch']);
	t.deepEqual(codes({ component: 'ui://mainreward01' }), []);
	t.deepEqual(codes({ component: 'ui://Main/RewardPanel' }), []);
	const project = fixture();
	const main = project.packages[0]!;
	main.resources.push({ ...main.resources[1]!, id: 'imposter' });
	t.like(compileIntent(project, { component, create }).blockers[0], { code: 'ambiguous' });
});

test('missing root suppresses only dependent lookups', (t) => {
	t.deepEqual(
		codes({
			component: 'Main/Gone',
			children: [{ kind: 'image', name: 'x', resource: 'Shared/icons/missing.png' }],
			patch: [{ kind: 'delete', target: 'missing' }, scale9],
		}),
		['asset_missing', 'component_missing', 'shared_scope'],
	);
});

test('resource paths, named URLs and ID URLs are distinct; scale9 never implicitly edits a shared image', (t) => {
	const image = (resource: string): AuthorRequest => ({
		component,
		children: [{ kind: 'image', name: 'bg', resource }],
	});
	const inserted = compileIntent(fixture(), image('Shared/icons/blue.png'));
	t.deepEqual(inserted.blockers, []);
	t.like(inserted.operations[0], {
		kind: 'attachDisplayNode',
		node: { resource: { packageId: 'shared01', resourceId: 'icons' } },
	});
	t.deepEqual(codes(image('Shared/blue.png')), ['asset_missing']);
	t.deepEqual(codes(image('ui://Shared/blue')), ['ambiguous']);
	t.deepEqual(compileIntent(fixture(), image('ui://shared01icons')), inserted);
	t.deepEqual(codes(image('Main/Other')), ['kind_mismatch']);
	t.deepEqual(codes({ component, patch: [{ ...scale9, scope: 'instance' }] }), ['instance_scope']);
	const unknown = compileIntent(fixture(), { component, patch: [{ ...scale9, scope: 'resource' }] });
	t.like(unknown.blockers[0], { code: 'image_size' });
	t.deepEqual(unknown.operations, []);
});

test('register aliases before resolving chains, refusing duplicates, cycles and non-unique expansions', (t) => {
	const a = { kind: 'image', name: 'a', resource: '@b' } as const;
	const b = { kind: 'image', name: 'b', resource: 'ui://shared01icons' } as const;
	const contradictory = compileIntent(fixture(), {
		component,
		children: [a, b],
		patch: [{ kind: 'delete', target: '@a' }],
	});
	t.like(contradictory.blockers[0], { code: 'intent_conflict' });
	t.deepEqual(contradictory.operations, []);
	t.deepEqual(codes({ component, children: [a] }), ['alias_missing']);
	t.deepEqual(codes({ component, children: [a, b, b] }), ['duplicate_alias']);
	t.deepEqual(codes({ component, children: [a, { ...b, resource: '@a' }] }), ['cycle']);
	t.deepEqual(codes({ component, children: [a, { ...b, repeat: 2 }] }), ['ambiguous']);
	t.deepEqual(codes({ component, children: [a, { ...b, kind: 'component', resource: 'Main/Other' }] }), [
		'kind_mismatch',
	]);
	t.deepEqual(codes({ component, children: [b], patch: [{ kind: 'delete', target: 'b' }] }), ['node_missing']);
	for (const repeat of [0, -1, 1.2, Infinity, Number.MAX_SAFE_INTEGER]) {
		t.deepEqual(codes({ component, children: [{ ...b, repeat }] }), ['expansion_limit']);
	}
	t.deepEqual(codes({ component, children: [{ ...a, resource: b.resource, repeat: 1000 }, b] }), ['expansion_limit']);
	const chain = Array.from({ length: 1000 }, (_, i) => ({ ...a, name: `a${i}`, resource: `@a${(i + 1) % 1000}` }));
	t.deepEqual(codes({ component, children: chain }), ['cycle']);
});

test('reject illegal properties, resolve behavior targets, and never acknowledge unsupported edits', (t) => {
	for (const request of [
		{ component, script: 'not code' },
		{ component, patch: [{ kind: 'set', target: 'claimButton', props: { unknown: true } }] },
		{ component, children: [{ kind: 'graph', name: 'x', script: 'run()' }] },
		{ component, states: { state: { page: { 'claimButton.run': true } } } },
		{ component, transitions: { intro: { target: 'self', duration: '0.4s', ease: 'QuadOut', script: 'bad' } } },
	])
		t.deepEqual(codes(request as AuthorRequest), ['invalid_property']);
	const intro = { target: 'self', duration: '0.4s', ease: 'QuadOut', alpha: [0, 1] as [number, number] };
	t.deepEqual(
		codes({
			component,
			states: { state: { page: { 'gone.visible': true } } },
			transitions: { intro: { ...intro, target: 'missing' } },
		}),
		['node_missing', 'node_missing'],
	);
	const fade = compileIntent(fixture(), { component, transitions: { intro } });
	t.deepEqual(fade.blockers, []);
	t.like(fade.operations[0], { kind: 'addTransition', transition: { name: 'intro', fps: 30 } });
	const show = compileIntent(fixture(), { component, states: { state: { page: { 'claimButton.visible': true } } } });
	t.deepEqual(show.blockers, []);
	t.like(show.operations[1], { kind: 'addGear', gear: { kind: 'display', visibleOnPageIds: ['0'] } });
	const removal = compileIntent(fixture(), { component, patch: [{ kind: 'delete', target: '#claim-button' }] });
	t.deepEqual(removal.blockers, []);
	t.deepEqual(removal.operations, [
		{ kind: 'detachDisplayNode', selector: { ...scope, displayNodeId: 'claim-button' } },
	]);
});

test.serial('resolution is read-only and does not access files or the network', (t) => {
	const project = fixture();
	const request: AuthorRequest = {
		component,
		children: [{ name: 'art', kind: 'image', resource: 'ui://shared01icons' }],
		patch: [scale9],
	};
	const original = structuredClone({ project, request });
	const deny = (): never => {
		throw new Error('unexpected host IO');
	};
	const probes = [
		mock.method(globalThis, 'fetch', deny),
		mock.method(fs, 'readFileSync', deny),
		mock.method(fs.promises, 'readFile', deny),
		mock.method(fs.promises, 'writeFile', deny),
	];
	try {
		t.like(compileIntent(project, request).blockers[0], { code: 'shared_scope' });
		t.true(probes.every((p) => p.mock.callCount() === 0));
	} finally {
		mock.restoreAll();
	}
	t.deepEqual({ project, request }, original);
});

test('insert and replace declare aliases; references cannot depend on insertion cycles or a missing source', (t) => {
	const source = { name: 'source', kind: 'image', resource: 'Shared/icons/blue' } as const;
	const copy = { ...source, name: 'copy', resource: '@source' };
	for (const kind of ['insert', 'replace'] as const) {
		const plan = compileIntent(fixture(), {
			component,
			children: [copy],
			patch: [{ kind, target: 'claimButton', child: source }],
		});
		t.deepEqual(plan.blockers, []);
		t.deepEqual(
			plan.operations.filter((op) => op.kind === 'attachDisplayNode').map((op) => op.node.name),
			['copy', 'source'],
		);
		t.is(
			plan.operations.some((op) => op.kind === 'detachDisplayNode'),
			kind === 'replace',
		);
		t.deepEqual(codes({ component, children: [source], patch: [{ kind, target: 'claimButton', child: source }] }), [
			'duplicate_alias',
		]);
	}
	t.deepEqual(
		codes({
			component,
			patch: [
				{ kind: 'insert', target: '@copy', child: source },
				{ kind: 'insert', target: '@source', child: copy },
			],
		}),
		['cycle'],
	);
	const graph = { name: 'source', kind: 'graph' } as const;
	for (const children of [
		[graph, copy],
		[copy, graph],
	])
		t.deepEqual(codes({ component, children }), ['asset_missing']);
});

test('plain data only: no accessors, non-finite values, malformed layout or script fields', (t) => {
	const bad = {
		get name(): string {
			throw new Error('getter executed');
		},
		kind: 'graph',
	};
	for (const request of [
		{ component, children: [bad] },
		{
			component,
			children: [
				{ name: 'g', kind: 'graph', layout: { mode: 'responsive', axis: 'row', anchor: 'center', gap: NaN } },
			],
		},
		{ component, patch: [{ kind: 'reorder', target: 'claimButton', toIndex: -1 }] },
		{ component, patch: [{ kind: 'set', target: 'claimButton', props: { position: { x: 0, y: Infinity } } }] },
		{ component, patch: [{ kind: 'set', target: 'claimButton', props: { visible: () => false } }] },
		{ component, create: { size: [10, 0] } },
	])
		t.deepEqual(codes(request as AuthorRequest), ['invalid_property']);
});

test('persisted component references cannot close a cycle through the requested root', (t) => {
	const project = fixture();
	const doc = new Document();
	const other = doc.createComponent('Other').setId('other').setPath('/');
	other.addChild(doc.createGComponent('nested').setId('nested').setSrc('reward01'));
	doc.createPackage('Main').setId('main').addResource(other);
	project.packages[0]!.resources[0] = liftDocumentToUamProject(doc).packages[0]!.resources[0]!;
	for (const resource of [component, 'Main/Other']) {
		const plan = compileIntent(project, { component, children: [{ kind: 'component', name: 'inner', resource }] });
		t.deepEqual(
			plan.blockers.map((b) => b.code),
			['cycle'],
		);
	}
});

test('report a repeated target decision just once across pages and other independent errors together', (t) => {
	const plan = compileIntent(fixture(true), {
		component,
		states: {
			state: {
				a: { 'claimButton.visible': true },
				b: { 'claimButton.visible': false, 'claimButton.grayed': true },
			},
		},
		children: [{ kind: 'image', name: 'art', resource: 'Shared/icons/not-found.png' }],
	});
	t.deepEqual(plan.blockers.map((b) => b.code).sort(), ['ambiguous', 'asset_missing']);
});

test('compact URLs never fall back from a longer package ID to a different identity', (t) => {
	const project = fixture();
	const main = project.packages[0]!;
	const prefix = { ...main, id: 'mainreward', name: 'Prefix', resources: [{ ...main.resources[1]!, id: '01' }] };
	project.packages.push(prefix);
	const request = { component: 'ui://mainreward01' };
	t.like(compileIntent(project, request).blockers[0], { code: 'ambiguous' });
	prefix.resources = [];
	t.like(compileIntent(project, request).blockers[0], { code: 'component_missing' });
});

test('invalid repeat suppresses dependent alias noise but keeps unrelated blockers', (t) => {
	t.deepEqual(
		codes({
			component,
			children: [{ name: 'bad', kind: 'graph', repeat: 0 }],
			patch: [{ kind: 'delete', target: '@bad' }, scale9],
		}),
		['expansion_limit', 'shared_scope'],
	);
});

test('pending root creation checks exports in its destination package without inventing a component scope', (t) => {
	const project = fixture();
	project.packages[1]!.resources[0]!.exported = false;
	const request: AuthorRequest = {
		component: 'Main/New',
		create: { size: [360, 280] },
		children: [{ name: 'art', kind: 'image', resource: 'Shared/icons/blue' }],
	};
	t.deepEqual(
		compileIntent(project, request).blockers.map((b) => b.code),
		['not_exported'],
	);
	const plan = compileIntent(project, { ...request, patch: [{ kind: 'delete', target: 'gone' }, scale9] });
	t.deepEqual(plan.blockers.map((b) => b.code).sort(), ['not_exported', 'shared_scope']);
	t.deepEqual(plan.operations, []);
	const local = compileIntent(project, { ...request, component: 'Shared/New' });
	t.deepEqual(local.blockers, []);
	t.like(local.operations[0], { kind: 'addComponent', selector: { packageId: 'shared01' } });
});

function loaderComponent() {
	const doc = new Document();
	const other = doc.createComponent('Other').setId('other').setPath('/');
	other.addChild(doc.createGLoader('nested').setId('nested').setUrl('ui://Main/RewardPanel'));
	doc.createPackage('Main').setId('main').addResource(other);
	return liftDocumentToUamProject(doc).packages[0]!.resources[0]!;
}

for (const dependency of ['cycle', 'ambiguous']) {
	test(`private Loader component reports ${dependency} and not_exported without resolving dependent aliases`, (t) => {
		const project = fixture();
		const main = project.packages[0]!;
		if (dependency === 'ambiguous')
			main.resources.push({ ...main.resources[1]!, id: 'alsoReward', path: '/other/' });
		const other = loaderComponent();
		other.exported = false;
		project.packages[1]!.resources.push(other);
		const request: AuthorRequest = {
			component,
			children: [
				{ kind: 'component', name: 'inner', resource: 'Shared/Other' },
				{ kind: 'component', name: 'copy', resource: '@inner' },
			],
		};
		const plan = compileIntent(project, request);
		t.deepEqual(plan.operations, []);
		t.deepEqual(plan.blockers.map((b) => b.code).sort(), [dependency, 'not_exported']);
		other.exported = true;
		t.deepEqual(
			compileIntent(project, request).blockers.map((b) => b.code),
			[dependency],
		);
	});
}

test('Loader component URLs participate in cycle detection without guessing ambiguous targets', (t) => {
	const project = fixture();
	const main = project.packages[0]!;
	const resource = loaderComponent();
	main.resources[0] = resource;
	const loader = resource.kind === 'component' && resource.component.displayList[0];
	if (!loader || loader.kind !== 'loader') throw new Error('Missing Loader');
	const request: AuthorRequest = {
		component,
		children: [{ kind: 'component', name: 'inner', resource: 'Main/Other' }],
	};
	const check = () => compileIntent(project, request).blockers.map((b) => b.code);
	t.deepEqual(check(), ['cycle']);
	loader.url = 'ui://mainreward01';
	t.deepEqual(check(), ['cycle']);
	loader.url = 'ui://shared01icons';
	t.deepEqual(check(), []);
	t.like(compileIntent(project, request).operations[0], {
		kind: 'attachDisplayNode',
		node: { name: 'inner', resource: { resourceId: 'other' } },
	});
	loader.url = 'ui://Main/RewardPanel';
	main.resources.push({ ...main.resources[1]!, id: 'alsoReward', path: '/other/' });
	t.deepEqual(check(), ['ambiguous']);
	loader.url = 'ui://mainreward01';
	project.packages.push({
		...main,
		id: 'mainreward',
		name: 'Prefix',
		resources: [{ ...main.resources[1]!, id: '01' }],
	});
	t.deepEqual(check(), ['ambiguous']);
	const unrelated = compileIntent(project, {
		component,
		children: [{ kind: 'component', name: 'inner', resource: 'Main/other/RewardPanel' }],
	});
	t.deepEqual(unrelated.blockers, []);
	t.like(unrelated.operations[0], { kind: 'attachDisplayNode', node: { resource: { resourceId: 'alsoReward' } } });
});

test('set rejects incompatible graph properties by scoped name, explicit ID and batch alias', (t) => {
	for (const target of ['claimButton', '#claim-button', '@box']) {
		for (const props of [{ text: 'x' }, { color: '#ff0000' }]) {
			const request: AuthorRequest = {
				component,
				children: [
					{ name: 'box', kind: 'graph' },
					{ name: 'art', kind: 'image', resource: 'Shared/missing' },
				],
				patch: [
					{ kind: 'set', target, props: { visible: true } },
					{ kind: 'set', target, props },
				],
			};
			t.deepEqual(codes(request), ['asset_missing', 'invalid_property']);
		}
	}
	for (const kind of ['text', 'richText', 'textInput'] as const) {
		const plan = compileIntent(fixture(), {
			component,
			children: [{ name: 'label', kind }],
			patch: [{ kind: 'set', target: '@label', props: { text: 'x', color: '#ff0000' } }],
		});
		t.deepEqual(plan.blockers, []);
		t.like(plan.operations[0], { kind: 'attachDisplayNode', node: { kind, text: 'x', color: '#ff0000' } });
	}
	const plain = compileIntent(fixture(), {
		component,
		children: [{ kind: 'component', name: 'button', resource: 'Main/Other' }],
		states: { rewardState: { Locked: { '@button.title': 'Locked', '@button.touchable': false } } },
	});
	t.like(plain.blockers[0], { code: 'invalid_property', target: '@button.title' });
	t.deepEqual(plain.operations, []);
	t.deepEqual(codes({ component, patch: [{ kind: 'set', target: 'unknown', props: { text: 'x' } }] }), [
		'node_missing',
	]);
});
