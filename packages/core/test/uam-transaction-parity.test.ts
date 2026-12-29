import test from 'ava';
import {
	applyUamTransaction,
	createDefaultUamComponentProperties,
	createDefaultUamImageResourceProperties,
	createDefaultUamPlainTextProperties,
	liftDocumentToUamProject,
	materializeUamProject,
	TransitionActionType,
	UamTransactionError,
	validateTransactionSupport,
	validateUamProject,
	validateUamReferences,
	type UamTransactionOperation,
} from '../src/index.js';
import { isValidUamTextProperties } from '../src/uam/property-rules/text.js';
import { isValidUamImageProperties } from '../src/uam/property-rules/image.js';
import {
	isValidUamComponentInstanceProperties,
	isValidUamComponentPropertyOverride,
} from '../src/uam/property-rules/component-instance.js';
import { applyUamNativeOperations, canApplyOperationsInUam } from '../src/uam/transaction-uam-apply.js';
import {
	createControllerModel,
	createLifecycleComponent,
	createLifecyclePackage,
	createLookGear,
	createNonLookGears,
	createSupportedProject,
	createTransitionModel,
} from './uam-transaction-fixtures.js';

const selector = { packageId: 'pkg001', componentResourceId: 'cmp001' };
const controllerSelector = { ...selector, controllerName: 'route-probe' };
// A real Document-only batch whose net effect is empty, without a test-only routing override.
const documentRoute: UamTransactionOperation[] = [
	{ kind: 'addController', selector: controllerSelector, controller: createControllerModel('route-probe') },
	{ kind: 'removeController', selector: controllerSelector },
];

function parityProject() {
	const doc = materializeUamProject(createSupportedProject());
	const pkg = doc.getRoot().getPackageById('pkg001')!;
	const component = doc.createComponent('Child').setId('child').setPath('/');
	pkg.addResource(component);
	pkg.addResource(
		doc.createMovieClipResource('clip.jta').setId('clip-resource').setFileName('clip.jta').setPath('/'),
	);
	const host = pkg.getResourceById('cmp001') as ReturnType<typeof doc.createComponent>;
	for (const child of [
		doc.createGRichTextField('rich'),
		doc.createGTextInput('input'),
		doc.createGGraph('graph'),
		doc.createGGroup('group'),
		doc.createGLoader('loader'),
		doc.createGLoader3D('loader3d'),
		doc.createGList('list'),
		doc.createGTree('tree'),
		doc.createGMovieClip('clip').setSrc('clip-resource').setPackageId('pkg001'),
		doc.createGComponent('instance').setSrc('child').setPackageId('pkg001'),
	])
		host.addChild(child.setId(child.getName()).setSize(20, 30));
	const project = liftDocumentToUamProject(doc);
	const resource = project.packages[0]!.resources.find((entry) => entry.id === 'cmp001')!;
	if (resource.kind !== 'component') throw new Error('Missing parity component');
	resource.component.controllers.push(createControllerModel());
	resource.component.displayList[1]!.gears.push(createLookGear());
	return project;
}

for (const kind of ['updateGear', 'updateLookGear'] as const) {
	test(`${kind} preserves the edited slot and siblings in projection and Document, replay and inverse`, (t) => {
		const project = parityProject();
		const gears = (model: typeof project) => {
			const owner = model.packages[0]!.resources.find((entry) => entry.id === selector.componentResourceId)!;
			if (owner.kind !== 'component') throw new Error('Missing parity component');
			return owner.component.displayList.find((node) => node.id === 'n1')!.gears;
		};
		const siblings = createNonLookGears();
		gears(project).unshift(siblings[0]!);
		gears(project).push(siblings[2]!, siblings[6]!);
		const expected = [...gears(project)];
		expected[1] = createLookGear('state', 0.2);
		const target = { ...selector, displayNodeId: 'n1', controllerName: 'state', kind: 'look' as const };
		const edit: UamTransactionOperation = { kind, selector: target, gear: createLookGear('state', 0.2) };
		t.deepEqual(validateTransactionSupport(project, [edit]), []);
		for (const apply of [applyUamNativeOperations, applyUamTransaction]) {
			const changed = apply(project, [edit]);
			t.deepEqual(gears(changed), expected);
			t.deepEqual(apply(changed, [edit]), changed);
			t.deepEqual(gears(apply(changed, [{ kind, selector: target, gear: createLookGear() }])), gears(project));
		}
	});
}

test('native and mixed Document batches preserve the same properties and existing behavior bindings', (t) => {
	const project = parityProject();
	const baseline = structuredClone(project);
	const resource = project.packages[0]!.resources.find((entry) => entry.id === 'cmp001')!;
	if (resource.kind !== 'component') throw new Error('Missing parity component');
	const operations: UamTransactionOperation[] = resource.component.displayList.flatMap((node) => [
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: node.id },
			props: {
				position: { x: 7, y: 9 },
				size: { width: 60, height: 40 },
				locked: true,
				aspect: true,
				minSize: { width: 10, height: 10 },
				maxSize: { width: 100, height: 100 },
				pivot: { x: 0.2, y: 0.8 },
				scale: { x: 1.2, y: 0.8 },
				skew: { x: 3, y: 4 },
				visible: false,
				touchable: false,
				grayed: true,
				alpha: 0.4,
				rotation: 30,
				tooltips: 'tip',
				customData: 'kept',
			},
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: node.id },
			props: { pivotAsAnchor: true },
		},
	]);
	operations.push(
		{
			kind: 'setComponentProps',
			selector,
			props: {
				size: { width: 400, height: 240 },
				properties: { ...createDefaultUamComponentProperties(), opaque: true },
			},
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'n1' },
			props: { textProperties: { ...createDefaultUamPlainTextProperties(), text: 'bulk', bold: true } },
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'n1' },
			props: { text: 'override', fontSize: 22 },
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'n0' },
			props: {
				imageProperties: {
					color: '#123456',
					flip: 1,
					fillMethod: 0,
					fillOrigin: 0,
					fillClockwise: true,
					fillAmount: 100,
				},
			},
		},
		{ kind: 'setResourceFavorite', selector: { packageId: 'pkg001', resourceId: 'img001' }, favorite: true },
		{ kind: 'setResourceExported', selector: { packageId: 'pkg001', resourceId: 'img001' }, exported: false },
		{
			kind: 'setImageResourceProps',
			selector: { packageId: 'pkg001', resourceId: 'img001' },
			props: { ...createDefaultUamImageResourceProperties(), duplicatePadding: true },
		},
		{ kind: 'updateProjectSettings', settings: { ...project.settings, common: { fontSize: 24 } } },
		{
			kind: 'updatePackageSettings',
			selector: { packageId: 'pkg001' },
			settings: { compressPNG: true, jpegQuality: 90, publish: project.packages[0]!.publish! },
		},
	);
	t.true(canApplyOperationsInUam(operations));
	t.false(canApplyOperationsInUam([...operations, ...documentRoute]));
	const native = applyUamTransaction(project, operations);
	const mixed = applyUamTransaction(project, [...operations, ...documentRoute]);
	t.deepEqual(mixed, native);
	t.deepEqual(project, baseline);
});

test('both routes clear instance overlays and preserve explicit empty, false and zero values', (t) => {
	const project = parityProject();
	const resource = project.packages[0]!.resources.find((entry) => entry.id === 'cmp001')!;
	if (resource.kind !== 'component') throw new Error('Missing parity component');
	const instance = resource.component.displayList.find((node) => node.id === 'instance')!;
	if (instance.kind !== 'component') throw new Error('Missing parity instance');
	instance.instanceProperties = {
		extensionType: 'Label',
		title: 'Before',
		icon: '',
		titleColor: '#123456',
		titleFontSize: 24,
		inputSettings: { promptText: 'Prompt', restrict: null, maxLength: 0, keyboardType: 0, password: false },
		sound: '',
		soundVolumeScale: 1,
	};
	const operations: UamTransactionOperation[] = [
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: instance.id },
			props: { componentInstanceProperties: null },
		},
		{
			kind: 'setDisplayNodeProps',
			selector: { ...selector, displayNodeId: 'n1' },
			props: { text: '', visible: false, alpha: 0, pivot: { x: 0, y: 0 }, pivotAsAnchor: false },
		},
	];
	t.true(canApplyOperationsInUam(operations));
	t.false(canApplyOperationsInUam([...operations, ...documentRoute]));
	const native = applyUamTransaction(project, operations);
	t.deepEqual(applyUamTransaction(project, [...operations, ...documentRoute]), native);
	const changed = native.packages[0]!.resources.find((entry) => entry.id === 'cmp001')!;
	if (changed.kind !== 'component') throw new Error('Missing changed component');
	t.false('instanceProperties' in changed.component.displayList.find((node) => node.id === instance.id)!);
	const text = changed.component.displayList.find((node) => node.id === 'n1')!;
	if (text.kind !== 'text') throw new Error('Missing changed text');
	t.deepEqual([text.text, text.visible, text.alpha, text.pivotAsAnchor], ['', false, 0, false]);
});

test('both routes report the same ordered failure and leave the input unchanged', (t) => {
	const project = parityProject();
	const baseline = structuredClone(project);
	const operations: UamTransactionOperation[] = [
		{
			kind: 'setDisplayNodeProps',
			opId: 'first',
			selector: { ...selector, displayNodeId: 'n1' },
			props: { text: 'temporary' },
		},
		{
			kind: 'setDisplayNodeProps',
			opId: 'missing',
			selector: { ...selector, displayNodeId: 'absent' },
			props: { text: 'fail' },
		},
	];
	const native = t.throws(() => applyUamTransaction(project, operations), { instanceOf: UamTransactionError })!;
	const mixed = t.throws(() => applyUamTransaction(project, [...operations, ...documentRoute]), {
		instanceOf: UamTransactionError,
	})!;
	t.deepEqual({ ...mixed, message: mixed.message }, { ...native, message: native.message });
	t.deepEqual(project, baseline);
});

test('shared property rules preserve ordered diagnostics and rejected transaction inputs', (t) => {
	const project = parityProject();
	const baseline = structuredClone(project);
	const invalid = structuredClone(project);
	const resource = invalid.packages[0]!.resources.find((entry) => entry.id === 'cmp001')!;
	if (resource.kind !== 'component') throw new Error('Missing parity component');
	const operations: UamTransactionOperation[] = [];
	const expectedProjectPaths: string[] = [];
	const fields: string[] = [];
	for (const [index, node] of resource.component.displayList.entries()) {
		let props: Extract<UamTransactionOperation, { kind: 'setDisplayNodeProps' }>['props'];
		if (node.id === 'n0' && node.kind === 'image') {
			node.fillAmount = 0;
			props = {
				imageProperties: {
					color: node.color,
					flip: node.flip,
					fillMethod: 0,
					fillOrigin: 0,
					fillClockwise: true,
					fillAmount: 0,
				},
			};
		} else if (node.id === 'n1' && node.kind === 'text') {
			node.fontSize = 0;
			props = { textProperties: { ...createDefaultUamPlainTextProperties(), fontSize: 0 } };
		} else if (node.id === 'clip' && node.kind === 'movieClip') {
			node.frame = -1;
			props = { movieClipProperties: { playing: node.playing, frame: -1, color: node.color } };
		} else if (node.id === 'instance' && node.kind === 'component') {
			node.instanceProperties = { extensionType: 'Slider', value: Number.NaN, min: 0, max: 1 };
			props = { componentInstanceProperties: node.instanceProperties };
		} else continue;
		operations.push({ kind: 'setDisplayNodeProps', selector: { ...selector, displayNodeId: node.id }, props });
		fields.push(Object.keys(props)[0]!);
		expectedProjectPaths.push(
			'packages[0].resources[1].component.displayList[' +
				index +
				']' +
				(node.kind === 'component' ? '.instanceProperties' : ''),
		);
	}
	const invalidBaseline = structuredClone(invalid);
	t.deepEqual(
		validateUamProject(invalid).map(({ code, path }) => ({ code, path })),
		expectedProjectPaths.map((path) => ({ code: 'invalid_uam', path })),
	);
	const operationBaseline = structuredClone(operations);
	// A non-finite number is structural for transactions, so it is reported at its field and stops the batch.
	const structural = operations.findIndex(
		(operation) => operation.kind === 'setDisplayNodeProps' && operation.props.componentInstanceProperties,
	);
	t.deepEqual(
		validateTransactionSupport(project, operations).map(({ code, path }) => ({ code, path })),
		[
			{
				code: 'invalid_display_node_payload',
				path: 'operations[' + structural + '].props.componentInstanceProperties.value',
			},
		],
	);
	const semantic = operations.filter((_, index) => index !== structural);
	const issues = validateTransactionSupport(project, semantic);
	t.deepEqual(
		issues.map(({ code, path }) => ({ code, path })),
		fields
			.filter((_, index) => index !== structural)
			.map((field, index) => ({
				code: 'invalid_display_node_payload',
				path: 'operations[' + index + '].props.' + field,
			})),
	);
	for (const batch of [operations, [...operations, ...documentRoute]]) {
		t.throws(() => applyUamTransaction(project, batch), { instanceOf: UamTransactionError });
	}
	t.deepEqual(project, baseline);
	t.deepEqual(invalid, invalidBaseline);
	t.deepEqual(operations, operationBaseline);
});

test('property rule leaves distinguish missing fields, explicit defaults and extension snapshots', (t) => {
	const text = createDefaultUamPlainTextProperties();
	const image = { color: '#ffffff', flip: 0, fillMethod: 0, fillOrigin: 0, fillClockwise: true, fillAmount: 100 };
	const instance = { extensionType: 'Slider', value: 0, min: 0, max: 1 };
	const override = { target: 'label', propertyId: 0, value: '' };
	const baseline = structuredClone({ text, image, instance, override });
	t.true(isValidUamTextProperties(text, 'text'));
	t.true(isValidUamTextProperties(text, 'textInput'));
	t.false(isValidUamTextProperties(text, 'richText'));
	t.false(isValidUamTextProperties({ ...text, strokeSize: 0 }, 'text'));
	t.true(isValidUamTextProperties({ ...text, strokeColor: '#ffffff00', strokeSize: 0 }, 'text'));
	t.true(isValidUamImageProperties(image));
	t.false(isValidUamImageProperties({ ...image, fillAmount: 1 }));
	t.true(isValidUamImageProperties({ ...image, fillMethod: 1, fillAmount: 0 }));
	t.true(isValidUamComponentInstanceProperties(instance));
	t.false(isValidUamComponentInstanceProperties({ ...instance, max: undefined }));
	t.false(isValidUamComponentInstanceProperties({ ...instance, extra: true }));
	t.true(isValidUamComponentInstanceProperties({ extensionType: 'ScrollBar' }));
	t.false(isValidUamComponentInstanceProperties(null));
	t.true(isValidUamComponentPropertyOverride(override));
	t.false(isValidUamComponentPropertyOverride({ ...override, target: '' }));
	t.deepEqual({ text, image, instance, override }, baseline);
});

const host = { packageId: 'A', componentResourceId: 'cmp001' };
const icon = { packageId: 'B', resourceId: 'icon' };
const imageSelector = { ...host, displayNodeId: 'n0' };
const retarget: UamTransactionOperation = {
	kind: 'setDisplayNodeProps',
	selector: imageSelector,
	props: { resource: icon },
};
const mixedRoute: UamTransactionOperation[] = [
	{
		kind: 'addController',
		selector: { ...host, controllerName: 'probe' },
		controller: createControllerModel('probe'),
	},
	{ kind: 'removeController', selector: { ...host, controllerName: 'probe' } },
];

function foreignImageProject() {
	const project = createSupportedProject();
	const owner = project.packages[0]!;
	owner.id = 'A';
	const local = owner.resources[0]!;
	const component = owner.resources[1]!;
	if (local.kind !== 'image' || component.kind !== 'component') throw new Error('Missing host');
	Object.assign(local, {
		id: 'icon',
		name: 'local',
		fileName: 'local.png',
		sourcePath: '/images/local.png',
		exported: false,
	});
	const node = component.component.displayList[0]!;
	if (node.kind !== 'image') throw new Error('Missing image');
	node.resource = { resourceId: 'icon' };
	node.fileName = 'images/local.png';
	const target: typeof local = {
		...structuredClone(local),
		name: 'blue',
		fileName: 'blue.png',
		sourcePath: '/images/blue.png',
		exported: true,
	};
	const shared = { ...structuredClone(owner), id: 'B', name: 'Shared', resources: [target] };
	project.packages.push(shared);
	const attach: UamTransactionOperation = {
		kind: 'attachDisplayNode',
		selector: host,
		atIndex: 2,
		node: { ...structuredClone(node), id: 'remote', resource: icon, fileName: 'images/blue.png' },
	};
	return { project, owner, shared, target, component, attach, node };
}

function hostImages(project: ReturnType<typeof createSupportedProject>) {
	const resource = project.packages.find((pkg) => pkg.id === 'A')!.resources.find((item) => item.id === 'cmp001');
	if (resource?.kind !== 'component') throw new Error('Missing host');
	return resource.component.displayList.filter((node) => node.kind === 'image');
}

test('foreign image with local id collision', (t) => {
	const { project, attach, target, shared } = foreignImageProject();
	shared.resources = [];
	delete target.sourcePath;
	const original = structuredClone(project);
	for (const route of [[], mixedRoute]) {
		const operations: UamTransactionOperation[] = [
			attach,
			{ kind: 'addResource', selector: { packageId: 'B' }, resource: target },
			...route,
		];
		t.is(canApplyOperationsInUam(operations), route.length === 0);
		const attached = applyUamTransaction(project, operations);
		const node = hostImages(attached)[1]!;
		t.is(node.resource.packageId, 'B');
		t.is(node.resource.resourceId, 'icon');
		t.deepEqual(validateTransactionSupport(attached), []);
		t.deepEqual(validateUamReferences(attached), []);
		const changed = applyUamTransaction(attached, [retarget, ...route]);
		t.deepEqual(hostImages(changed)[0]!.resource, icon);
		t.is(hostImages(changed)[0]!.fileName, 'images/blue.png');
		const inverse = applyUamTransaction(changed, [
			{ kind: 'setDisplayNodeProps', selector: imageSelector, props: { resource: { resourceId: 'icon' } } },
			...route,
		]);
		t.deepEqual(hostImages(inverse), hostImages(attached));
		t.deepEqual(project, original);
	}
});

test('foreign image final projection rejects missing, private, wrong-kind and pixel-hit targets atomically', (t) => {
	for (const failure of ['missing', 'private', 'wrong kind', 'pixel hit', 'missing image', 'wrong hint']) {
		const { project, component, target, attach, shared } = foreignImageProject();
		if (failure === 'missing') project.packages.pop();
		if (failure === 'private') target.exported = false;
		if (failure === 'wrong kind') project.packages[1]!.resources = [{ ...structuredClone(component), id: 'icon' }];
		if (failure === 'pixel hit') component.component.properties.hitTest = 'remote';
		if (failure === 'missing image') shared.resources = [];
		if (failure === 'wrong hint' && attach.node.kind === 'image') attach.node.fileName = 'images/local.png';
		const original = structuredClone(project);
		const nativeRoute: UamTransactionOperation[] = [
			{
				kind: 'addResource',
				selector: { packageId: 'A' },
				resource: { ...target, id: 'other', name: 'other', fileName: 'other.png', sourcePath: undefined },
			},
		];
		for (const route of [nativeRoute, mixedRoute]) {
			const operations = [attach, ...route];
			t.is(canApplyOperationsInUam(operations), route === nativeRoute);
			const error = t.throws(
				() => applyUamTransaction(project, operations),
				{ instanceOf: UamTransactionError },
				failure,
			)!;
			t.is(error.issues?.[0]?.code, 'invalid_resource_reference');
			t.regex(error.message, /B\/icon/);
			t.deepEqual(project, original);
		}
	}
});

test('foreign image export and retarget use final state in native and mixed batches', (t) => {
	const { project, target } = foreignImageProject();
	target.exported = false;
	for (const route of [[], mixedRoute]) {
		const result = applyUamTransaction(project, [
			retarget,
			{ kind: 'setResourceExported', selector: icon, exported: true },
			...route,
		]);
		const original = structuredClone(result);
		for (const operation of [
			{ kind: 'setResourceExported', selector: icon, exported: false },
			{ kind: 'removeResource', selector: icon },
			{
				kind: 'setDisplayNodeProps',
				selector: imageSelector,
				props: { resource: { packageId: 'missing', resourceId: 'icon' } },
			},
			{ kind: 'setDisplayNodeProps', selector: imageSelector, props: { resource: { resourceId: '' } } },
			{ kind: 'setDisplayNodeProps', selector: { ...host, displayNodeId: 'n1' }, props: { resource: icon } },
		] satisfies UamTransactionOperation[]) {
			t.throws(() => applyUamTransaction(result, [operation, ...route]), { instanceOf: UamTransactionError });
			t.deepEqual(result, original);
		}
	}
});

test('foreign image rename changes only matching package-qualified hints', (t) => {
	const { project, attach } = foreignImageProject();
	const renamed = applyUamTransaction(project, [
		attach,
		{ kind: 'renameResource', selector: icon, newName: 'renamed' },
	]);
	t.deepEqual(
		hostImages(renamed).map((node) => node.fileName),
		['images/local.png', 'images/renamed.png'],
	);
	t.deepEqual(hostImages(renamed)[1]!.resource, icon);
	t.deepEqual(validateUamReferences(renamed), []);
});

test('foreign image resolves variants by target package branch order and rejects incompatible slots', (t) => {
	const { project, component, shared, owner, target } = foreignImageProject();
	project.branches = ['dark', 'light'];
	owner.branchNames = ['dark', 'light'];
	component.branch = 'dark';
	shared.branchNames = ['light', 'dark'];
	const variant = { ...structuredClone(target), id: 'night', branch: 'dark' };
	shared.resources.push(variant);
	target.branchItemIds = ['', 'night'];
	for (const route of [[], mixedRoute]) {
		const base = applyUamTransaction(project, [retarget, ...route]);
		t.deepEqual(hostImages(base)[0]!.resource, icon);
		const explicit = applyUamTransaction(project, [
			{
				kind: 'setDisplayNodeProps',
				selector: imageSelector,
				props: { resource: { packageId: 'B', resourceId: 'night' } },
			},
			...route,
		]);
		t.is(hostImages(explicit)[0]!.resource.resourceId, 'night');
		for (const invalid of [
			['night', ''],
			['', 'missing'],
		]) {
			target.branchItemIds = invalid;
			t.throws(() => applyUamTransaction(project, [retarget, ...route]), { instanceOf: UamTransactionError });
		}
		target.branchItemIds = ['', 'night'];
		shared.resources.push({ ...structuredClone(variant), id: 'ambiguous' });
		t.throws(() => applyUamTransaction(project, [retarget, ...route]), { message: /branch mapping/ });
		shared.resources.pop();
		component.branch = 'light';
		t.throws(
			() =>
				applyUamTransaction(project, [
					{
						kind: 'setDisplayNodeProps',
						selector: imageSelector,
						props: { resource: { packageId: 'B', resourceId: 'night' } },
					},
					...route,
				]),
			{ instanceOf: UamTransactionError },
		);
		component.branch = 'dark';
	}
});

test('foreign image validation exempts only untouched pre-existing local gaps', (t) => {
	const { project, node } = foreignImageProject();
	node.resource = { resourceId: 'missing' };
	const unrelated: UamTransactionOperation = {
		kind: 'setDisplayNodeProps',
		selector: { ...host, displayNodeId: 'n1' },
		props: { text: 'Changed' },
	};
	for (const route of [[], mixedRoute]) {
		t.notThrows(() => applyUamTransaction(project, [unrelated, ...route]));
		t.throws(
			() =>
				applyUamTransaction(project, [
					{ kind: 'setDisplayNodeProps', selector: imageSelector, props: { visible: false } },
					...route,
				]),
			{ message: /A\/missing/ },
		);
		t.throws(
			() =>
				applyUamTransaction(project, [
					{
						kind: 'setDisplayNodeProps',
						selector: imageSelector,
						props: { resource: { resourceId: 'new-gap' } },
					},
					...route,
				]),
			{ message: /A\/new-gap/ },
		);
		node.resource.packageId = 'B';
		t.throws(() => applyUamTransaction(project, [unrelated, ...route]), { message: /B\/missing/ });
		delete node.resource.packageId;
	}
	t.true(validateUamReferences(project).some((issue) => issue.code === 'dangling_resource_reference'));
});

test('foreign image legacy hint is not identity, but a new conflicting hint is rejected', (t) => {
	const { project, node, attach } = foreignImageProject();
	node.resource = icon;
	node.fileName = 'old-folder/blue.png';
	t.deepEqual(validateUamReferences(project), []);
	t.deepEqual(validateTransactionSupport(project), []);
	for (const route of [[], mixedRoute]) {
		const edited = applyUamTransaction(project, [
			{ kind: 'setDisplayNodeProps', selector: imageSelector, props: { visible: false } },
			...route,
		]);
		t.is(hostImages(edited)[0]!.fileName, 'old-folder/blue.png');
		if (attach.node.kind !== 'image') throw new Error('Missing image');
		attach.node.fileName = 'old-folder/blue.png';
		t.throws(() => applyUamTransaction(project, [attach, ...route]), { message: /fileName/ });
	}
	t.throws(
		() => applyUamTransaction(project, [attach, { kind: 'renameResource', selector: icon, newName: 'renamed' }]),
		{ message: /fileName/ },
	);
	delete node.fileName;
	const renamed = applyUamTransaction(project, [{ kind: 'renameResource', selector: icon, newName: 'renamed' }]);
	t.false('fileName' in hostImages(renamed)[0]!);
});

test('foreign image rename refuses to strand a name-based URL', (t) => {
	const { project, component, node } = foreignImageProject();
	node.resource = icon;
	node.fileName = 'images/blue.png';
	component.component.properties.designImage = 'ui://Shared/blue';
	const original = structuredClone(project);
	t.throws(() => applyUamTransaction(project, [{ kind: 'renameResource', selector: icon, newName: 'renamed' }]), {
		message: /ui:\/\/Shared\/blue/,
	});
	t.deepEqual(project, original);
});

test('foreign image input rejects incomplete references and unknown fields without mutation', (t) => {
	const { project } = foreignImageProject();
	const original = structuredClone(project);
	for (const resource of [
		{ packageId: 'B' },
		{ packageId: '', resourceId: 'icon' },
		{ ...icon, fileName: 'local.png' },
		{ ...icon, resourceId: 1 },
	]) {
		const operation = {
			kind: 'setDisplayNodeProps',
			selector: imageSelector,
			props: { resource },
		} as UamTransactionOperation;
		t.throws(() => applyUamTransaction(project, [operation]), { instanceOf: UamTransactionError });
		t.deepEqual(project, original);
	}
});

test('foreign image implicit slots reject private and ambiguous variants before reload', (t) => {
	for (const branchItemIds of [[], ['']]) {
		const { project, shared, target, node } = foreignImageProject();
		project.branches = ['dark'];
		shared.branchNames = ['dark'];
		target.branchItemIds = branchItemIds;
		node.resource = icon;
		node.fileName = 'images/blue.png';
		const variant = { ...structuredClone(target), id: 'night', branch: 'dark', branchItemIds: [], exported: false };
		delete variant.sourcePath;
		const add: UamTransactionOperation = { kind: 'addResource', selector: { packageId: 'B' }, resource: variant };
		const original = structuredClone(project);
		for (const route of [[], mixedRoute]) {
			t.throws(() => applyUamTransaction(project, [add, ...route]), { message: /B\/icon.*branch mapping/ });
			t.deepEqual(project, original);
		}
		variant.exported = true;
		const valid = applyUamTransaction(project, [add]);
		t.deepEqual(validateUamReferences(valid), []);
		t.deepEqual(project, original);
		shared.resources.push(variant, { ...variant, id: 'another' });
		t.regex(validateUamReferences(project)[0]!.message, /branch mapping/);
	}
});

const renameBlue: UamTransactionOperation = { kind: 'renameResource', selector: icon, newName: 'renamed' };
function behaviorImageProject(url: string) {
	const { project, component, node } = foreignImageProject();
	component.component.controllers.push(createControllerModel());
	const transition = createTransitionModel();
	Object.assign(transition.items[0]!, { actionType: 15, tween: false, startValue: [url], endValue: [] });
	const gear = createNonLookGears().find((item) => item.kind === 'icon')!;
	gear.states = [];
	gear.defaultValue = { icon: url };
	const gearSelector = { ...imageSelector, kind: 'icon' as const, controllerName: 'state' };
	const transitionSelector = { ...host, transitionName: transition.name };
	return { project, component, node, gear, gearSelector, transition, transitionSelector };
}

test('foreign image rename validates repaired transition and gear URLs on the final batch', (t) => {
	const { project, component, node, gear, transition, gearSelector, transitionSelector } =
		behaviorImageProject('ui://Shared/blue');
	component.component.transitions.push(transition);
	node.gears.push(gear);
	const repaired = behaviorImageProject('ui://Shared/renamed');
	const operations: UamTransactionOperation[] = [
		{ kind: 'updateGear', selector: gearSelector, gear: repaired.gear },
		renameBlue,
		{ kind: 'updateTransition', selector: transitionSelector, transition: repaired.transition },
	];
	const original = structuredClone(project);
	t.deepEqual(validateTransactionSupport(project, operations), []);
	const edited = applyUamTransaction(project, operations);
	t.deepEqual(validateUamReferences(edited), []);
	t.like(hostImages(edited)[0]!.gears[0], { defaultValue: { icon: 'ui://Shared/renamed' } });
	const result = edited.packages[0]!.resources[1]!;
	if (result.kind !== 'component') throw new Error('Missing host');
	t.deepEqual(result.component.transitions[0]!.items[0]!.startValue, ['ui://Shared/renamed']);
	const removed = applyUamTransaction(project, [
		renameBlue,
		{ kind: 'removeTransition', selector: transitionSelector },
		{ kind: 'removeGear', selector: gearSelector },
	]);
	t.deepEqual(validateUamReferences(removed), []);
	t.deepEqual(project, original);
});

test('foreign image rename rejects newly stranded transition and gear URLs atomically', (t) => {
	const { project, transition, gear, gearSelector, transitionSelector } = behaviorImageProject('ui://Shared/blue');
	const original = structuredClone(project);
	for (const op of [
		{ kind: 'addTransition', selector: transitionSelector, transition },
		{ kind: 'addGear', selector: gearSelector, gear },
	] satisfies UamTransactionOperation[]) {
		t.throws(() => applyUamTransaction(project, [renameBlue, op]), { message: /ui:\/\/Shared\/blue/ });
		t.deepEqual(project, original);
	}
});

test('foreign image retarget cannot rewrite a replacement with the same node id', (t) => {
	const { project, node, target } = foreignImageProject();
	const original = structuredClone(project);
	const nativeRoute: UamTransactionOperation[] = [
		{
			kind: 'addResource',
			selector: { packageId: 'A' },
			resource: { ...target, id: 'extra', sourcePath: undefined },
		},
	];
	for (const route of [nativeRoute, mixedRoute]) {
		const operations: UamTransactionOperation[] = [
			retarget,
			{ kind: 'detachDisplayNode', selector: imageSelector },
			{ kind: 'attachDisplayNode', selector: host, atIndex: 0, node: { ...node, resource: icon } },
			...route,
		];
		t.is(canApplyOperationsInUam(operations), route === nativeRoute);
		t.throws(() => applyUamTransaction(project, operations), { message: /fileName/ });
		t.deepEqual(project, original);
	}
});

test('foreign image safeguards do not inherit a missing-local exemption across component or package replacement', (t) => {
	const { project, node, component, owner } = foreignImageProject();
	owner.publish = createLifecyclePackage().publish;
	node.resource = { resourceId: 'missing' };
	const original = structuredClone(project);
	const replacements: UamTransactionOperation[][] = [
		[
			{ kind: 'detachDisplayNode', selector: imageSelector },
			{ kind: 'attachDisplayNode', selector: host, atIndex: 0, node },
		],
		[
			{ kind: 'removeComponent', selector: host },
			{ kind: 'addComponent', selector: { packageId: 'A' }, component, atIndex: 1 },
		],
		[
			{ kind: 'removePackage', selector: { packageId: 'A' } },
			{ kind: 'addPackage', package: owner, atIndex: 0 },
		],
	];
	for (const operations of replacements) {
		t.throws(() => applyUamTransaction(project, operations), { message: /A\/missing/ });
		// Lifecycle replacements cannot enter the Document executor, even in mixed batches.
		const mixed = [...operations, ...mixedRoute];
		if (operations[0]!.kind !== 'detachDisplayNode')
			t.is(validateTransactionSupport(project, mixed)[0]?.code, 'unsupported_operation_batch');
		t.throws(() => applyUamTransaction(project, mixed), { instanceOf: UamTransactionError });
		t.deepEqual(project, original);
	}
	node.resource = icon;
	node.fileName = 'legacy-folder/blue.png';
	const legacy = structuredClone(project);
	for (const operations of replacements) {
		t.throws(() => applyUamTransaction(project, operations), { message: /fileName/ });
		t.deepEqual(project, legacy);
	}
});

test('foreign image implicit branches use the reopened image names, not snapshot labels', (t) => {
	const { project, shared, target, node } = foreignImageProject();
	project.branches = ['dark'];
	shared.branchNames = ['dark'];
	target.branchItemIds = [''];
	node.resource = icon;
	node.fileName = 'images/blue.png';
	const variant = {
		...structuredClone(target),
		id: 'night',
		branch: 'dark',
		name: 'different',
		branchItemIds: [],
		exported: false,
	};
	delete variant.sourcePath;
	const add: UamTransactionOperation = { kind: 'addResource', selector: { packageId: 'B' }, resource: variant };
	for (const baseLabel of ['blue', 'other']) {
		target.name = baseLabel;
		const original = structuredClone(project);
		for (const route of [[], mixedRoute]) {
			t.throws(() => applyUamTransaction(project, [add, ...route]), { message: /B\/icon.*branch mapping/ });
			t.deepEqual(project, original);
		}
	}
	// Matching labels alone do not introduce a branch link on reopen.
	variant.name = target.name;
	variant.fileName = 'other.png';
	for (const route of [[], mixedRoute])
		t.deepEqual(validateUamReferences(applyUamTransaction(project, [add, ...route])), []);
});

test('foreign image rename projects component and binary asset names for mixed behavior URLs', (t) => {
	const { project, transition, transitionSelector, gear, gearSelector } =
		behaviorImageProject('ui://Shared/NewPanel');
	transition.items.push({
		...transition.items[0]!,
		name: 'play',
		actionType: TransitionActionType.Sound,
		startValue: ['ui://Shared/Chime', '100'],
	});
	const shared = project.packages[1]!;
	shared.resources.push(createLifecycleComponent('panel', 'Panel'), {
		kind: 'sound',
		id: 'tone',
		name: 'Tone',
		file: 'Tone.wav',
		path: '/',
		exported: true,
		favorite: false,
		branch: '',
		branchItemIds: [],
		sourceBytes: new Uint8Array([1, 2]),
		sourcePath: '/Tone.wav',
	});
	const operations: UamTransactionOperation[] = [
		renameBlue,
		{ kind: 'renameResource', selector: { packageId: 'B', resourceId: 'panel' }, newName: 'NewPanel' },
		{ kind: 'addTransition', selector: transitionSelector, transition },
		{ kind: 'addGear', selector: gearSelector, gear },
		{ kind: 'renameResource', selector: { packageId: 'B', resourceId: 'tone' }, newName: 'Chime.mp3' },
	];
	const original = structuredClone(project);
	t.deepEqual(validateTransactionSupport(project, operations), []);
	const edited = applyUamTransaction(project, operations);
	t.deepEqual(validateUamReferences(edited), []);
	t.like(edited.packages[1]!.resources[1], { name: 'NewPanel' });
	t.like(edited.packages[1]!.resources[2], { name: 'Chime', file: 'Chime.mp3' });
	transition.items[0]!.startValue = ['ui://Shared/Panel'];
	t.throws(() => applyUamTransaction(project, operations), { message: /ui:\/\/Shared\/Panel/ });
	t.deepEqual(project, original);
});

const away: UamTransactionOperation = { kind: 'moveComponent', selector: host, toPackageId: 'C', toIndex: 0 };
const back: UamTransactionOperation = {
	kind: 'moveComponent',
	selector: { ...host, packageId: 'C' },
	toPackageId: 'A',
	toIndex: 1,
};

test('foreign image retarget follows the surviving component across moves and a round trip', (t) => {
	const { project, node } = foreignImageProject();
	project.packages.push(createLifecyclePackage('C'));
	const original = structuredClone(project);
	const inTransit: UamTransactionOperation = {
		kind: 'setDisplayNodeProps',
		selector: { ...imageSelector, packageId: 'C' },
		props: { resource: icon },
	};
	for (const [destination, operations] of [
		['A', [retarget, away, back]],
		['A', [away, inTransit, back]],
		['C', [retarget, away]],
	] satisfies [string, UamTransactionOperation[]][]) {
		const edited = applyUamTransaction(project, operations);
		const owner = edited.packages.find((pkg) => pkg.id === destination)!;
		const result = owner.resources.find((res) => res.id === host.componentResourceId)!;
		if (result.kind !== 'component') throw new Error('Missing host');
		t.like(result.component.displayList[0], { resource: icon, fileName: 'images/blue.png' });
		t.deepEqual(validateUamReferences(edited), []);
		t.deepEqual(project, original);
	}
	node.resource = icon;
	node.fileName = 'legacy/blue.png';
	t.is(hostImages(applyUamTransaction(project, [away, back]))[0]!.fileName, 'legacy/blue.png');
});

test('foreign image retarget cannot transfer to a replacement during a component round trip', (t) => {
	const { project, node } = foreignImageProject();
	project.packages.push(createLifecyclePackage('C'));
	const original = structuredClone(project);
	const operations: UamTransactionOperation[] = [
		retarget,
		away,
		{ kind: 'detachDisplayNode', selector: { ...imageSelector, packageId: 'C' } },
		{
			kind: 'attachDisplayNode',
			selector: { ...host, packageId: 'C' },
			atIndex: 0,
			node: { ...node, resource: icon },
		},
		back,
	];
	t.throws(() => applyUamTransaction(project, operations), { message: /fileName/ });
	t.deepEqual(project, original);
});

test('foreign image incoming component keeps its own history rather than the previous occupant’s', (t) => {
	const { project, component } = foreignImageProject();
	const incoming = structuredClone(component);
	const image = incoming.component.displayList[0]!;
	if (image.kind !== 'image') throw new Error('Missing incoming image');
	image.resource = icon;
	image.fileName = 'legacy/blue.png';
	project.packages.push({ ...createLifecyclePackage('C'), resources: [incoming] });
	const operations: UamTransactionOperation[] = [retarget, { kind: 'removeComponent', selector: host }, back];
	const original = structuredClone(project);
	t.is(hostImages(applyUamTransaction(project, operations))[0]!.fileName, 'legacy/blue.png');
	t.deepEqual(project, original);
	image.resource = { resourceId: 'missing' };
	t.throws(() => applyUamTransaction(project, operations), { message: /A\/missing/ });
});

test('foreign image move does not carry a local gap exemption into a recreated owner package', (t) => {
	const { project, node } = foreignImageProject();
	node.resource = { resourceId: 'missing' };
	project.packages.push(createLifecyclePackage('C'));
	const original = structuredClone(project);
	const operations: UamTransactionOperation[] = [
		away,
		{ kind: 'removePackage', selector: { packageId: 'A' } },
		{ kind: 'addPackage', package: createLifecyclePackage('A', 'Main'), atIndex: 0 },
		{ ...back, toIndex: 0 },
	];
	t.throws(() => applyUamTransaction(project, operations), { message: /A\/missing/ });
	t.deepEqual(project, original);
});

test('mixed image renames cannot rebind or make an unchanged name URL ambiguous', (t) => {
	const { project, shared, target, component, node } = foreignImageProject();
	node.resource = icon;
	node.fileName = 'images/blue.png';
	component.component.properties.designImage = 'ui://Shared/blue';
	shared.resources.push({
		...structuredClone(target),
		id: 'two',
		name: 'red',
		fileName: 'red.png',
		sourcePath: '/images/red.png',
	});
	const swap: UamTransactionOperation[] = [
		{ kind: 'renameResource', selector: icon, newName: 'red' },
		{ kind: 'renameResource', selector: { ...icon, resourceId: 'two' }, newName: 'blue' },
	];
	const before = structuredClone(project);
	t.throws(() => applyUamTransaction(project, swap), { message: /ui:\/\/Shared\/blue/ });
	t.deepEqual(project, before);
	const updated = applyUamTransaction(project, [
		...swap,
		{
			kind: 'setComponentProps',
			selector: host,
			props: { properties: { ...component.component.properties, designImage: 'ui://Shared/red' } },
		},
	]);
	t.is(hostImages(updated)[0]!.fileName, 'images/red.png');
	t.like(updated.packages[0]!.resources[1], { component: { properties: { designImage: 'ui://Shared/red' } } });
	t.deepEqual(validateUamReferences(updated), []);
	component.component.properties.designImage = 'ui://B/icon';
	t.throws(
		() =>
			applyUamTransaction(project, [
				{ kind: 'renameResource', selector: { ...icon, resourceId: 'two' }, newName: 'icon' },
			]),
		{ message: /ui:\/\/B\/icon/ },
	);
	t.notThrows(() => applyUamTransaction(project, swap));
});

test('direct moveResource keeps enabled high-resolution slots on the final batch and exact inverse', (t) => {
	const { project, shared, target } = foreignImageProject();
	const unrelated = project.packages[0]!.resources[0]!;
	if (unrelated.kind !== 'image') throw new Error('Missing unrelated image');
	unrelated.sourceBytes = null;
	project.settings.publish = { includeHighResolution: 1 };
	target.sourceBytes = new Uint8Array([1]);
	shared.resources.push({
		...structuredClone(target),
		id: 'double',
		name: 'blue@2x',
		fileName: 'blue@2x.png',
		sourcePath: '/images/blue@2x.png',
	});
	const move = (resourceId: string, toPath = '/moved/') => ({
		kind: 'moveResource' as const,
		selector: { packageId: 'B', resourceId },
		toPath,
	});
	const original = structuredClone(project);
	for (const ordered of [
		['icon', 'double'],
		['double', 'icon'],
	]) {
		t.throws(() => applyUamTransaction(project, [move(ordered[0]!)]), { message: /high-resolution/i });
		const moved = applyUamTransaction(
			project,
			ordered.map((id) => move(id)),
		);
		t.deepEqual(
			moved.packages[1]!.resources.map((r) => r.path),
			['/moved/', '/moved/'],
		);
		const restored = applyUamTransaction(
			moved,
			ordered.map((id) => move(id, target.path)),
		);
		t.deepEqual(restored.packages[1]!.resources, applyUamTransaction(project, []).packages[1]!.resources);
	}
	t.deepEqual(project, original);
	shared.resources[1]!.path = '/moved/';
	t.throws(() => applyUamTransaction(project, [move('icon')]), { message: /high-resolution/i });
	project.settings.publish.includeHighResolution = 2;
	t.notThrows(() => applyUamTransaction(project, [move('icon')]));
});

for (const behavior of ['gear', 'transition']) {
	test(`sibling removal cannot hide an unchanged ${behavior} URL during an image name swap`, (t) => {
		const { project, component, transition, node, gear } = behaviorImageProject('ui://Shared/blue');
		const shared = project.packages[1]!;
		const blue = shared.resources[0]!;
		if (blue.kind !== 'image') throw new Error('Missing blue image');
		shared.resources.push({ ...blue, id: 'two', name: 'red', fileName: 'red.png', sourcePath: '/images/red.png' });
		const operations: UamTransactionOperation[] = [];
		if (behavior === 'gear') {
			node.gears.push(createLookGear(), gear);
			operations.push({
				kind: 'removeGear',
				selector: { ...imageSelector, kind: 'look', controllerName: 'state' },
			});
		} else {
			component.component.transitions.push({ ...createTransitionModel(), name: 'other' }, transition);
			operations.push({ kind: 'removeTransition', selector: { ...host, transitionName: 'other' } });
		}
		t.notThrows(() => applyUamTransaction(project, operations));
		operations.push(
			{ kind: 'renameResource', selector: icon, newName: 'red' },
			{ kind: 'renameResource', selector: { ...icon, resourceId: 'two' }, newName: 'blue' },
		);
		const before = structuredClone(project);
		t.throws(() => applyUamTransaction(project, operations), { message: /ui:\/\/Shared\/blue/ });
		t.deepEqual(project, before);
	});
}

for (const kind of ['addGear', 'addLookGear'] as const)
	test(`${kind} inserts in XML order without reordering existing gears on both routes`, (t) => {
		const project = parityProject();
		const gears = (model: typeof project) => {
			const owner = model.packages[0].resources.find((r) => r.id === selector.componentResourceId);
			if (owner?.kind !== 'component') throw new Error('Missing parity component');
			return owner.component.displayList.find((n) => n.id === 'n1')!.gears;
		};
		const siblings = createNonLookGears();
		const original = ['xy', 'text', 'color'].map((k) => siblings.find((g) => g.kind === k)!);
		gears(project).splice(0, 1, ...original);
		const target = { ...selector, displayNodeId: 'n1', controllerName: 'state', kind: 'look' as const };
		const edit = { kind, selector: target, gear: createLookGear() } satisfies UamTransactionOperation;
		t.deepEqual(validateTransactionSupport(project, [edit]), []);
		for (const apply of [applyUamNativeOperations, applyUamTransaction]) {
			const result = apply(project, [edit]);
			t.deepEqual(gears(result), [original[0], edit.gear, ...original.slice(1)]);
			const restored = apply(result, [{ kind: 'removeGear', selector: target }]);
			t.deepEqual(gears(restored), original);
			t.deepEqual(apply(restored, [edit]), result);
		}
	});
