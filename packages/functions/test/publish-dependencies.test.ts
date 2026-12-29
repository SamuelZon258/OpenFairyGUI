import test from 'ava';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {
	applyUamTransaction,
	Document,
	GearType,
	TransitionActionType,
	liftDocumentToUamProject,
	materializeUamProject,
} from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { getFixturePath } from '@openfairygui/test-utils';
import sharpImplementation from 'sharp';
import { collectPackageResourceReferences } from '../src/publish/resource-references.js';
import { publish, type AtlasRasterBackend } from '../src/index.js';

const sharp = sharpImplementation as typeof sharpImplementation & AtlasRasterBackend;

function createFs() {
	return {
		async readFileRaw(filePath: string): Promise<Uint8Array> {
			const data = await fs.readFile(filePath);
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		},
		async writeFileRaw(filePath: string, data: Uint8Array): Promise<void> {
			await fs.mkdir(path.dirname(filePath), { recursive: true });
			await fs.writeFile(filePath, data);
		},
		async mkdir(dirPath: string): Promise<void> {
			await fs.mkdir(dirPath, { recursive: true });
		},
		join(...paths: string[]): string {
			return path.join(...paths);
		},
	};
}

function readUtfString(bytes: Uint8Array, state: { pos: number }): string {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const len = view.getUint16(state.pos, false);
	state.pos += 2;
	const value = Buffer.from(bytes.subarray(state.pos, state.pos + len)).toString('utf8');
	state.pos += len;
	return value;
}

function readStringRef(dataView: DataView, strings: string[], pos: number): { value: string | null; nextPos: number } {
	const index = dataView.getUint16(pos, false);
	if (index === 65534) return { value: null, nextPos: pos + 2 };
	if (index === 65533) return { value: '', nextPos: pos + 2 };
	return { value: strings[index] ?? null, nextPos: pos + 2 };
}

function parseDependencies(bytes: Uint8Array): Array<{ id: string | null; name: string | null }> {
	const state = { pos: 0 };
	state.pos += 4;
	state.pos += 4;
	state.pos += 1;
	readUtfString(bytes, state);
	readUtfString(bytes, state);
	state.pos += 20;

	const data = bytes.subarray(state.pos);
	const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const offsets = [];
	let pos = 2;
	for (let i = 0; i < 6; i += 1) {
		offsets.push(dataView.getInt32(pos, false));
		pos += 4;
	}

	const stringTableOffset = offsets[4];
	const stringCount = dataView.getInt32(stringTableOffset, false);
	let stringPos = stringTableOffset + 4;
	const strings: string[] = [];
	for (let i = 0; i < stringCount; i += 1) {
		const len = dataView.getUint16(stringPos, false);
		stringPos += 2;
		strings.push(Buffer.from(data.subarray(stringPos, stringPos + len)).toString('utf8'));
		stringPos += len;
	}

	pos = offsets[0];
	const dependencyCount = dataView.getInt16(pos, false);
	pos += 2;
	const dependencies = [];
	for (let i = 0; i < dependencyCount; i += 1) {
		const idRef = readStringRef(dataView, strings, pos);
		pos = idRef.nextPos;
		const nameRef = readStringRef(dataView, strings, pos);
		pos = nameRef.nextPos;
		dependencies.push({ id: idRef.value, name: nameRef.value });
	}
	return dependencies;
}

function parseItemIds(bytes: Uint8Array): string[] {
	const state = { pos: 0 };
	state.pos += 4;
	state.pos += 4;
	state.pos += 1;
	readUtfString(bytes, state);
	readUtfString(bytes, state);
	state.pos += 20;

	const data = bytes.subarray(state.pos);
	const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const offsets = [];
	let pos = 2;
	for (let i = 0; i < 6; i += 1) {
		offsets.push(dataView.getInt32(pos, false));
		pos += 4;
	}

	const stringTableOffset = offsets[4];
	const stringCount = dataView.getInt32(stringTableOffset, false);
	let stringPos = stringTableOffset + 4;
	const strings: string[] = [];
	for (let i = 0; i < stringCount; i += 1) {
		const len = dataView.getUint16(stringPos, false);
		stringPos += 2;
		strings.push(Buffer.from(data.subarray(stringPos, stringPos + len)).toString('utf8'));
		stringPos += len;
	}

	pos = offsets[1];
	const itemCount = dataView.getInt16(pos, false);
	pos += 2;
	const itemIds: string[] = [];
	for (let i = 0; i < itemCount; i += 1) {
		const nextOffset = dataView.getInt32(pos, false);
		pos += 4;
		const nextPos = nextOffset + pos;
		pos += 1;
		const idRef = readStringRef(dataView, strings, pos);
		pos = nextPos;
		if (idRef.value) itemIds.push(idRef.value);
	}
	return itemIds;
}

test('publish: nullable and pipe Text/Icon states retain dependencies and icon atlas resources', async (t) => {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main0001');
	const common = doc.createPackage('Common').setId('common01');
	common.addResource(
		doc.createImageResource('remote.png').setId('remote').setWidth(8).setHeight(8).setExported(true),
	);
	for (const id of ['used', 'fallback', 'unused'])
		main.addResource(doc.createImageResource(`${id}.png`).setId(id).setPath('/').setWidth(8).setHeight(8));
	const component = doc.createComponent('Host').setId('host').setSize(100, 100).setExported(true);
	main.addResource(component);
	const controller = doc.createController('state');
	for (const id of ['0', '1', '2', '3', '4']) controller.addPage(doc.createControllerPage(id).setId(id));
	component.addController(controller);
	const textValues = { '0': null, '1': '', '2': '-', '3': 'A|<img src="ui://common01remote">' };
	const iconValues = { '0': null, '1': '', '2': '-', '3': 'ui://main0001used', '4': 'A|B' };
	const text = doc.createGTextField('text').setId('text');
	text.addGear(
		doc
			.createGear()
			.setGearType(GearType.Text)
			.setController(controller)
			.setPages('0,1,2,3,4')
			.setPageValues(textValues)
			.setDefaultValue(''),
	);
	component.addChild(text);
	const icon = doc.createGLoader('icon').setId('icon');
	icon.addGear(
		doc
			.createGear()
			.setGearType(GearType.Icon)
			.setController(controller)
			.setPages('0,1,2,3,4')
			.setPageValues(iconValues)
			.setDefaultValue('ui://main0001fallback'),
	);
	component.addChild(icon);
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-publish-text-gears-'));
	t.teardown(() => fs.rm(tmpDir, { recursive: true, force: true }));
	const basePath = path.join(tmpDir, 'assets');
	await fs.mkdir(path.join(basePath, 'Main'), { recursive: true });
	const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff0000' } })
		.png()
		.toBuffer();
	for (const id of ['used', 'fallback']) await fs.writeFile(path.join(basePath, 'Main', `${id}.png`), png);
	await doc.transform(
		publish({
			output: tmpDir,
			packages: ['Main'],
			basePath,
			fileExtension: 'fui',
			compressed: false,
			encoder: sharp,
			fs: createFs(),
			codeGeneration: false,
		}),
	);
	const binaryPath = path.join(tmpDir, 'Main.fui');
	const bytes = await fs.readFile(binaryPath);
	t.deepEqual(parseDependencies(bytes), [{ id: 'common01', name: 'Common' }]);
	const resourceIds = parseItemIds(bytes);
	t.true(resourceIds.includes('used'));
	t.true(resourceIds.includes('fallback'));
	t.false(resourceIds.includes('unused'));
	t.deepEqual(
		main
			.listAtlases()
			.flatMap((atlas) => atlas.listSprites().map((sprite) => sprite.getItemId()))
			.sort(),
		['fallback', 'used'],
	);
	const decoded = (await new NodeIO().readBinary(binaryPath)).getRoot().getPackage('Main')!.getComponent('Host')!;
	t.deepEqual(decoded.listChildren()[0]!.listGears()[0]!.getPageValues(), {
		'1': '',
		'2': '-',
		'3': textValues['3'],
	});
	t.deepEqual(decoded.listChildren()[1]!.listGears()[0]!.getPageValues(), {
		'1': '',
		'2': '-',
		'3': iconValues['3'],
		'4': 'A|B',
	});
});

test('publish: dependency block includes cross-package component instance refs', async (t) => {
	const doc = new Document();
	doc.getRoot().setProjectId('proj-deps').setProjectType(3).setVersion('3.0');

	const commonPkg = doc.createPackage('Common');
	commonPkg.setId('common01');
	const commonRes = doc.createComponent('SharedButton');
	commonRes.setId('shared01').setPath('/components/');
	commonPkg.addResource(commonRes);

	const mainPkg = doc.createPackage('Main');
	mainPkg.setId('main0001');
	mainPkg.setPublishName('Main');

	const mainRes = doc.createComponent('Entry');
	mainRes.setId('entry001').setExported(true).setPath('/pages/');
	const child = doc.createGComponent('shared');
	child.setId('child001');
	child.setSrc('shared01');
	child.setPackageId('common01');
	mainRes.addChild(child);
	mainPkg.addResource(mainRes);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-pub-deps-'));

	try {
		await doc.transform(
			publish({
				output: tmpDir,
				packages: ['Main'],
				fs: createFs(),
			}),
		);

		const bytes = await fs.readFile(path.join(tmpDir, 'Main.bin'));
		const dependencies = parseDependencies(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
		t.deepEqual(
			dependencies,
			[{ id: 'common01', name: 'Common' }],
			'published binary keeps external package dependency from component pkg refs',
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('publish: component instance button sound refs keep local sound items', async (t) => {
	const doc = new Document();
	doc.getRoot().setProjectId('proj-button-sound').setProjectType(3).setVersion('3.0');

	const pkg = doc.createPackage('Main');
	pkg.setId('main0001');
	pkg.setPublishName('Main');

	const sound = doc.createSoundResource('tap.wav');
	sound.setId('snd001').setPath('/audio/').setFile('tap.wav');
	pkg.addResource(sound);

	const listItem = doc.createComponent('ListItem');
	listItem.setId('cmp001').setPath('/components/');
	pkg.addResource(listItem);

	const mainRes = doc.createComponent('Entry');
	mainRes.setId('entry002').setExported(true).setPath('/pages/');
	const child = doc.createGComponent('button');
	child.setId('child002');
	child.setSrc('cmp001');
	child.setInstanceExtType('Button');
	child.setInstanceTitle('Play');
	child.setInstanceSound('ui://main0001snd001');
	mainRes.addChild(child);
	pkg.addResource(mainRes);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-pub-button-sound-'));

	try {
		const basePath = path.join(tmpDir, 'assets');
		const sourceSound = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
		const sourceSoundPath = path.join(basePath, 'Main', 'audio', 'tap.wav');
		await fs.mkdir(path.dirname(sourceSoundPath), { recursive: true });
		await fs.writeFile(sourceSoundPath, sourceSound);

		await doc.transform(
			publish({
				output: tmpDir,
				packages: ['Main'],
				basePath,
				fs: createFs(),
			}),
		);

		const bytes = await fs.readFile(path.join(tmpDir, 'Main.bin'));
		const items = parseDependencies(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
		t.deepEqual(items, [], 'local sound reference does not create package dependency');
		t.true(
			parseItemIds(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).includes('snd001'),
			'published binary keeps referenced sound item',
		);
		t.deepEqual(
			[...(await fs.readFile(path.join(tmpDir, 'Main_snd001.wav')))],
			[...sourceSound],
			'published local sound is copied alongside the package binary',
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('publish: component instance button sound refs keep cross-package dependencies', async (t) => {
	const doc = new Document();
	doc.getRoot().setProjectId('proj-button-sound-dependency').setProjectType(3).setVersion('3.0');

	const audioPkg = doc.createPackage('Audio');
	audioPkg.setId('audio001');
	const sound = doc.createSoundResource('tap.wav');
	sound.setId('tap001').setPath('/audio/').setFile('tap.wav');
	audioPkg.addResource(sound);

	const mainPkg = doc.createPackage('Main');
	mainPkg.setId('main0001');
	mainPkg.setPublishName('Main');

	const buttonDefinition = doc.createComponent('ButtonDefinition');
	buttonDefinition.setId('cmp001').setPath('/components/');
	mainPkg.addResource(buttonDefinition);

	const mainRes = doc.createComponent('Entry');
	mainRes.setId('entry003').setExported(true).setPath('/pages/');
	const child = doc.createGComponent('button');
	child.setId('child003');
	child.setSrc('cmp001');
	child.setInstanceExtType('Button');
	child.setInstanceSound('ui://audio001tap001');
	mainRes.addChild(child);
	mainPkg.addResource(mainRes);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-pub-button-sound-dependency-'));

	try {
		await doc.transform(
			publish({
				output: tmpDir,
				packages: ['Main'],
				fs: createFs(),
			}),
		);

		const bytes = await fs.readFile(path.join(tmpDir, 'Main.bin'));
		t.deepEqual(
			parseDependencies(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
			[{ id: 'audio001', name: 'Audio' }],
			'instance sound UI URL creates the referenced package dependency',
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('publish: stage sounds keep local resources and cross-package dependencies', async (t) => {
	const sourceSound = await fs.readFile(
		getFixturePath('FairyGUI-unity', 'UIProject', 'assets', 'Basics', 'sound', 'click.wav'),
	);
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-pub-stage-sounds-'));
	try {
		for (const setter of ['setAddedToStageSound', 'setRemovedFromStageSound'] as const) {
			const doc = new Document();
			const main = doc.createPackage('Main').setId('main0001');
			const audio = doc.createPackage('Audio').setId('audio001');
			main.addResource(doc.createSoundResource('local').setId('local').setPath('/').setFile('click.wav'));
			main.addResource(doc.createSoundResource('unused').setId('unused').setPath('/').setFile('unused.wav'));
			audio.addResource(
				doc.createSoundResource('remote').setId('remote').setPath('/').setFile('click.wav').setExported(true),
			);
			const localHost = doc.createComponent('LocalHost').setId('localHost').setExported(true);
			localHost[setter]('ui://main0001local');
			main.addResource(localHost);
			const remoteHost = doc.createComponent('RemoteHost').setId('remoteHost').setExported(true);
			remoteHost[setter]('ui://audio001remote');
			main.addResource(remoteHost);
			const output = path.join(tmpDir, setter);
			const basePath = path.join(output, 'assets');
			for (const name of ['Main', 'Audio']) {
				await fs.mkdir(path.join(basePath, name), { recursive: true });
				await fs.writeFile(path.join(basePath, name, 'click.wav'), sourceSound);
			}
			await doc.transform(
				publish({
					output,
					basePath,
					fileExtension: 'fui',
					compressed: false,
					fs: createFs(),
					codeGeneration: false,
				}),
			);
			const mainBytes = await fs.readFile(path.join(output, 'Main.fui'));
			const audioBytes = await fs.readFile(path.join(output, 'Audio.fui'));
			t.deepEqual(parseDependencies(mainBytes), [{ id: 'audio001', name: 'Audio' }], setter);
			t.deepEqual(parseDependencies(audioBytes), [], 'audio package does not acquire a reverse dependency');
			t.deepEqual(parseItemIds(mainBytes).sort(), ['local', 'localHost', 'remoteHost'].sort(), setter);
			t.deepEqual(parseItemIds(audioBytes), ['remote'], setter);
			t.deepEqual(await fs.readFile(path.join(output, 'Main_local.wav')), sourceSound);
			t.deepEqual(await fs.readFile(path.join(output, 'Audio_remote.wav')), sourceSound);
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('publish: dependency block follows project package order instead of package id order', async (t) => {
	const doc = new Document();
	doc.getRoot().setProjectId('proj-deps-order').setProjectType(3).setVersion('3.0');

	const commercePkg = doc.createPackage('Commerce');
	commercePkg.setId('suospotn');
	const commerceRes = doc.createComponent('CommerceCard');
	commerceRes.setId('commerce01').setPath('/components/');
	commercePkg.addResource(commerceRes);

	const commonPkg = doc.createPackage('Common');
	commonPkg.setId('unttpy9g');
	const commonRes = doc.createComponent('CommonDialog');
	commonRes.setId('common01').setPath('/components/');
	commonPkg.addResource(commonRes);

	const sidePanelPkg = doc.createPackage('SidePanelTutorial');
	sidePanelPkg.setId('yy0eqg3d');
	const sidePanelRes = doc.createComponent('SidePanel');
	sidePanelRes.setId('side001').setPath('/components/');
	sidePanelPkg.addResource(sidePanelRes);

	const fontsPkg = doc.createPackage('fonts');
	fontsPkg.setId('i9k1a6m7');
	const fontRes = doc.createFontResource('BitmapFont');
	fontRes.setId('font001').setPath('/fonts/').setFileName('BitmapFont.fnt');
	fontsPkg.addResource(fontRes);

	const uiKitPkg = doc.createPackage('uikit');
	uiKitPkg.setId('zom0ouwz');
	const uiKitRes = doc.createComponent('PrimaryButton');
	uiKitRes.setId('uikit01').setPath('/components/');
	uiKitPkg.addResource(uiKitRes);

	const mainPkg = doc.createPackage('Main');
	mainPkg.setId('main0001');
	mainPkg.setPublishName('Main');

	const mainRes = doc.createComponent('Entry');
	mainRes.setId('entry003').setExported(true).setPath('/pages/');

	const title = doc.createGTextField('title');
	title.setId('text001');
	title.setFont('ui://i9k1a6m7font001');
	mainRes.addChild(title);

	const commerceChild = doc.createGComponent('commerce');
	commerceChild.setId('child003').setSrc('commerce01').setPackageId('suospotn');
	mainRes.addChild(commerceChild);

	const commonChild = doc.createGComponent('common');
	commonChild.setId('child004').setSrc('common01').setPackageId('unttpy9g');
	mainRes.addChild(commonChild);

	const sidePanelChild = doc.createGComponent('side-panel');
	sidePanelChild.setId('child005').setSrc('side001').setPackageId('yy0eqg3d');
	mainRes.addChild(sidePanelChild);

	const uiKitChild = doc.createGComponent('uikit');
	uiKitChild.setId('child006').setSrc('uikit01').setPackageId('zom0ouwz');
	mainRes.addChild(uiKitChild);

	mainPkg.addResource(mainRes);

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfairygui-pub-deps-order-'));

	try {
		await doc.transform(
			publish({
				output: tmpDir,
				packages: ['Main'],
				fs: createFs(),
			}),
		);

		const bytes = await fs.readFile(path.join(tmpDir, 'Main.bin'));
		const dependencies = parseDependencies(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
		t.deepEqual(
			dependencies.map((entry) => entry.name),
			['Commerce', 'Common', 'SidePanelTutorial', 'fonts', 'uikit'],
			'dependencies keep root package order instead of sorting by package id',
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

async function publishForeignImage(output: string, localExported: boolean) {
	const basePath = path.join(output, 'assets');
	const doc = new Document();
	for (const [id, name, background] of [
		['A', 'Main', '#ff0000'],
		['B', 'Shared', '#0000ff'],
	] as const) {
		const pkg = doc.createPackage(name).setId(id);
		pkg.addResource(
			doc
				.createImageResource('icon')
				.setId('icon')
				.setPath('/')
				.setFileName('icon.png')
				.setWidth(8)
				.setHeight(8)
				.setExported(id !== 'A' || localExported),
		);
		await fs.mkdir(path.join(basePath, name), { recursive: true });
		await sharp({ create: { width: 8, height: 8, channels: 4, background } })
			.png()
			.toFile(path.join(basePath, name, 'icon.png'));
	}
	const host = doc.createComponent('Host').setId('host').setSize(8, 8).setExported(true);
	host.addChild(doc.createGImage('image').setId('n0').setSrc('icon').setSize(8, 8));
	doc.getRoot().getPackageById('A')!.addResource(host);
	const edited = applyUamTransaction(liftDocumentToUamProject(doc), [
		{
			kind: 'setDisplayNodeProps',
			selector: { packageId: 'A', componentResourceId: 'host', displayNodeId: 'n0' },
			props: { resource: { packageId: 'B', resourceId: 'icon' } },
		},
	]);
	await materializeUamProject(edited).transform(
		publish({
			output,
			packages: ['Main', 'Shared'],
			basePath,
			fileExtension: 'fui',
			compressed: false,
			encoder: sharp,
			fs: createFs(),
			codeGeneration: false,
		}),
	);
}

test('foreign image publish reads blue pixels from the referenced package despite a red local icon', async (t) => {
	const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-foreign-image-'));
	t.teardown(() => fs.rm(output, { recursive: true, force: true }));
	await publishForeignImage(output, true);
	const mainFile = path.join(output, 'Main.fui');
	t.deepEqual(parseDependencies(await fs.readFile(mainFile)), [{ id: 'B', name: 'Shared' }]);
	const main = (await new NodeIO().readBinary(mainFile)).getRoot().getPackageById('A')!;
	const image = main.getComponent('Host')!.getChildById('n0') as ReturnType<Document['createGImage']>;
	t.is(image.getSrc(), 'icon');
	t.is(image.getPackageId(), 'B');
	const dependency = main.listDependencies().find((item) => item.getId() === image.getPackageId())!;
	const foreign = (await new NodeIO().readBinary(path.join(output, `${dependency.getName()}.fui`)))
		.getRoot()
		.getPackageById(image.getPackageId())!;
	t.deepEqual(await publishedPixel(output, main, image.getSrc()), [255, 0, 0, 255]);
	t.deepEqual(await publishedPixel(output, foreign, image.getSrc()), [0, 0, 255, 255]);
});

test('foreign image publish omits an unused colliding local item and atlas sprite', async (t) => {
	const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unreferenced-local-'));
	t.teardown(() => fs.rm(output, { recursive: true, force: true }));
	await publishForeignImage(output, false);
	const mainFile = path.join(output, 'Main.fui');
	const bytes = await fs.readFile(mainFile);
	t.deepEqual(parseDependencies(bytes), [{ id: 'B', name: 'Shared' }]);
	t.false(parseItemIds(bytes).includes('icon'));
	const main = (await new NodeIO().readBinary(mainFile)).getRoot().getPackageById('A')!;
	t.false(main.listAtlases().some((atlas) => atlas.listSprites().some((sprite) => sprite.getItemId() === 'icon')));
	t.false((await fs.readdir(output)).some((name) => name.startsWith('Main_atlas')));
	const foreign = (await new NodeIO().readBinary(path.join(output, 'Shared.fui'))).getRoot().getPackageById('B')!;
	t.deepEqual(await publishedPixel(output, foreign, 'icon'), [0, 0, 255, 255]);
});

async function publishedPixel(output: string, pkg: ReturnType<Document['createPackage']>, id: string) {
	const atlas = pkg.listAtlases().find((entry) => entry.listSprites().some((sprite) => sprite.getItemId() === id))!;
	const sprite = atlas.listSprites().find((entry) => entry.getItemId() === id)!;
	const bytes = await sharp(path.join(output, `${pkg.getName()}_${atlas.getFile()}`))
		.extract({ left: sprite.getRectX(), top: sprite.getRectY(), width: 1, height: 1 })
		.ensureAlpha()
		.raw()
		.toBuffer();
	return [...bytes];
}

test('foreign image variants use the target package id and pixels in merged and retained publishes', async (t) => {
	const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-foreign-variants-'));
	t.teardown(() => fs.rm(temp, { recursive: true, force: true }));
	const doc = new Document();
	doc.getRoot().addBranch('dark');
	for (const [name, id, baseId, color] of [
		['Main', 'A', 'local', '#ff0000'],
		['Shared', 'B', 'icon', '#0000ff'],
	] as const) {
		const pkg = doc.createPackage(name).setId(id).setBranchNames(['dark']);
		for (const branch of ['', 'dark']) {
			pkg.addResource(
				doc
					.createImageResource('icon')
					.setId(branch ? 'night' : baseId)
					.setBranch(branch)
					.setPath('/')
					.setFileName('icon.png')
					.setWidth(8)
					.setHeight(8)
					.setExported(true),
			);
			const folder = path.join(temp, branch ? 'assets_dark' : 'assets', name);
			await fs.mkdir(folder, { recursive: true });
			await sharp({ create: { width: 8, height: 8, channels: 4, background: branch ? color : '#00ff00' } })
				.png()
				.toFile(path.join(folder, 'icon.png'));
		}
	}
	const host = doc.createComponent('Host').setId('host').setSize(8, 8).setBranch('dark').setExported(true);
	host.addChild(doc.createGImage('image').setId('n0').setSrc('night').setSize(8, 8));
	host.addChild(doc.createGImage('local').setId('n1').setSrc('night').setSize(8, 8));
	host.addChild(doc.createGImage('base').setId('n2').setPackageId('B').setSrc('icon').setSize(8, 8));
	doc.getRoot().getPackageById('A')!.addResource(host);
	const edited = applyUamTransaction(liftDocumentToUamProject(doc), [
		{
			kind: 'setDisplayNodeProps',
			selector: { packageId: 'A', componentResourceId: 'host', displayNodeId: 'n0' },
			props: { resource: { packageId: 'B', resourceId: 'night' } },
		},
	]);
	for (const merged of [false, true]) {
		const output = path.join(temp, merged ? 'merged' : 'retained');
		const source = materializeUamProject(edited);
		source.getRoot().setSettings({ publish: { branchProcessing: merged ? 1 : 0 } });
		const options = {
			output,
			basePath: path.join(temp, 'assets'),
			branch: 'dark',
			fileExtension: 'fui',
			compressed: false,
			encoder: sharp,
			fs: createFs(),
			codeGeneration: false,
		};
		await source.transform(publish(options));
		const mainFile = path.join(output, 'Main.fui');
		t.deepEqual(parseDependencies(await fs.readFile(mainFile)), [{ id: 'B', name: 'Shared' }]);
		const main = (await new NodeIO().readBinary(mainFile)).getRoot().getPackageById('A')!;
		const component = main.getResourceById('host') as ReturnType<Document['createComponent']>;
		const image = component.getChildById('n0') as ReturnType<Document['createGImage']>;
		const local = component.getChildById('n1') as ReturnType<Document['createGImage']>;
		t.is(image.getPackageId(), 'B');
		t.is(image.getSrc(), merged ? 'icon' : 'night');
		t.is(local.getSrc(), merged ? 'local' : 'night');
		const foreignFile = path.join(output, 'Shared.fui');
		const foreign = (await new NodeIO().readBinary(foreignFile)).getRoot().getPackageById(image.getPackageId())!;
		t.is(parseItemIds(await fs.readFile(foreignFile)).includes('night'), !merged);
		t.deepEqual(await publishedPixel(output, main, local.getSrc()), [255, 0, 0, 255]);
		t.deepEqual(await publishedPixel(output, foreign, image.getSrc()), [0, 0, 255, 255]);
		const base = component.getChildById('n2') as ReturnType<Document['createGImage']>;
		t.is(base.getPackageId(), 'B');
		t.is(base.getSrc(), 'icon');
		t.deepEqual(await publishedPixel(output, foreign, base.getSrc()), merged ? [0, 0, 255, 255] : [0, 255, 0, 255]);
		if (merged) {
			const single = path.join(temp, 'single');
			await source.transform(publish({ ...options, output: single, packages: ['Main'] }));
			const result = (await new NodeIO().readBinary(path.join(single, 'Main.fui')))
				.getRoot()
				.getPackageById('A')!;
			const selectedHost = result.getResourceById('host') as ReturnType<Document['createComponent']>;
			t.is((selectedHost.getChildById('n0') as ReturnType<Document['createGImage']>).getSrc(), 'icon');
			t.false((await fs.readdir(single)).includes('Shared.fui'));
		}
	}
});

test('foreign image unresolved merged mapping fails before any package writes', async (t) => {
	const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-unresolved-variant-'));
	t.teardown(() => fs.rm(output, { recursive: true, force: true }));
	const doc = new Document();
	doc.getRoot()
		.addBranch('dark')
		.setSettings({ publish: { branchProcessing: 1 } });
	doc.createPackage('First').setId('first');
	const host = doc.createComponent('Host').setId('host').setExported(true);
	host.addChild(doc.createGImage('ref').setId('n0').setPackageId('B').setSrc('night'));
	doc.createPackage('Main').setId('A').addResource(host);
	doc.createPackage('Shared')
		.setId('B')
		.setBranchNames(['dark'])
		.addResource(doc.createImageResource('icon').setId('night').setBranch('dark').setExported(true));
	await t.throwsAsync(doc.transform(publish({ output, fs: createFs(), codeGeneration: false })), {
		message: /B\/night/,
	});
	t.deepEqual(await fs.readdir(output), []);
});

test('URL-only migration resolves the rewritten Loader package name in the native dependency block', async (t) => {
	const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-url-only-'));
	t.teardown(() => fs.rm(output, { recursive: true, force: true }));
	const doc = new Document();
	doc.getRoot().setProjectType(0);
	const pkg = doc.createPackage('Main').setId('main0001');
	doc.createPackage('Shared').setId('shared01');
	pkg.addResource(
		doc
			.createImageResource('icon')
			.setId('art')
			.setFileName('icon.png')
			.setWidth(8)
			.setHeight(8)
			.setPath('/')
			.setExported(true),
	);
	const host = doc.createComponent('Host').setId('host').setSize(8, 8).setExported(true);
	host.addChild(doc.createGLoader('image').setId('n0').setUrl('ui://Main/icon').setSize(8, 8));
	pkg.addResource(host);
	const project = liftDocumentToUamProject(doc);
	const image = project.packages[0]!.resources[0]!;
	if (image.kind !== 'image') throw new Error('Missing image');
	image.sourceBytes = new Uint8Array(
		await sharp({ create: { width: 8, height: 8, channels: 4, background: '#0000ff' } })
			.png()
			.toBuffer(),
	);
	const moved = applyUamTransaction(project, [
		{
			kind: 'relocateResource',
			selector: { packageId: 'main0001', resourceId: 'art' },
			destination: { packageId: 'shared01', path: '/' },
		},
	]);
	const published = materializeUamProject(moved);
	const loader = published.getRoot().getPackage('Main')!.getComponent('Host')!.getChildById('n0') as ReturnType<
		Document['createGLoader']
	>;
	t.is(loader.getUrl(), 'ui://Shared/icon');
	await published.transform(
		publish({
			output,
			packages: ['Main'],
			fileExtension: 'fui',
			compressed: false,
			encoder: sharp,
			fs: createFs(),
			codeGeneration: false,
		}),
	);
	t.deepEqual(parseDependencies(await fs.readFile(path.join(output, 'Main.fui'))), [
		{ id: 'shared01', name: 'Shared' },
	]);
});

test('publish: compound Text Gear URLs select local items and foreign dependencies independently', async (t) => {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main0001');
	doc.createPackage('Common')
		.setId('common01')
		.addResource(doc.createImageResource('remote.png').setId('remote').setWidth(8).setHeight(8).setExported(true));
	for (const [id, name] of [
		['used', 'used'],
		['unused', 'icon'],
		['exact', 'icon[1]'],
	] as const)
		main.addResource(doc.createImageResource(`${name}.png`).setId(id).setPath('/').setWidth(8).setHeight(8));
	const component = doc.createComponent('Host').setId('host').setSize(100, 100).setExported(true);
	main.addResource(component);
	const controller = doc.createController('state');
	controller.addPage(doc.createControllerPage('active').setId('0'));
	component.addController(controller);
	const text = doc.createGTextField('text').setId('text');
	text.addGear(
		doc
			.createGear()
			.setGearType(GearType.Text)
			.setController(controller)
			.setPages('0')
			.setPageValues({ '0': 'ui://main0001used[img]ui://common01remote[/img]' }),
	);
	component.addChild(text);
	const icon = doc.createGLoader('icon').setId('icon');
	icon.addGear(
		doc
			.createGear()
			.setGearType(GearType.Icon)
			.setController(controller)
			.setPages('0')
			.setPageValues({ '0': 'ui://Main/icon[1]' }),
	);
	component.addChild(icon);
	const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-compound-gear-'));
	t.teardown(() => fs.rm(output, { recursive: true, force: true }));
	const basePath = path.join(output, 'assets');
	await fs.mkdir(path.join(basePath, 'Main'), { recursive: true });
	await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff0000' } })
		.png()
		.toFile(path.join(basePath, 'Main', 'used.png'));
	await fs.copyFile(path.join(basePath, 'Main', 'used.png'), path.join(basePath, 'Main', 'icon[1].png'));
	await doc.transform(
		publish({
			output,
			packages: ['Main'],
			basePath,
			fileExtension: 'fui',
			compressed: false,
			encoder: sharp,
			fs: createFs(),
			codeGeneration: false,
		}),
	);
	const bytes = await fs.readFile(path.join(output, 'Main.fui'));
	t.deepEqual(parseDependencies(bytes), [{ id: 'common01', name: 'Common' }]);
	const ids = parseItemIds(bytes);
	t.true(ids.includes('used'));
	t.true(ids.includes('exact'));
	t.false(ids.includes('unused'));
	t.deepEqual(
		main
			.listAtlases()
			.flatMap((atlas) => atlas.listSprites().map((sprite) => sprite.getItemId()))
			.sort(),
		['exact', 'used'],
	);
});

for (const owner of ['component', 'list item', 'transition']) {
	test(`publish: ${owner} Icon override alone selects the full bracketed resource name`, async (t) => {
		const doc = new Document();
		const main = doc.createPackage('Main').setId('main0001');
		const output = await fs.mkdtemp(path.join(os.tmpdir(), 'ofgui-icon-override-'));
		t.teardown(() => fs.rm(output, { recursive: true, force: true }));
		const basePath = path.join(output, 'assets');
		await fs.mkdir(path.join(basePath, 'Main'), { recursive: true });
		for (const [id, name] of [
			['unused', 'icon'],
			['exact', 'icon[1]'],
		] as const) {
			main.addResource(doc.createImageResource(`${name}.png`).setId(id).setPath('/').setWidth(8).setHeight(8));
			await sharp({ create: { width: 8, height: 8, channels: 4, background: '#ff0000' } })
				.png()
				.toFile(path.join(basePath, 'Main', `${name}.png`));
		}
		const item = doc.createComponent('Item').setId('item').setSize(8, 8);
		item.addChild(doc.createGLoader('icon').setId('icon'));
		main.addResource(item);
		const host = doc.createComponent('Host').setId('host').setSize(100, 100).setExported(true);
		main.addResource(host);
		const propertyOverrides = [{ target: 'icon', propertyId: 1, value: 'ui://Main/icon[1]' }];
		if (owner === 'transition') {
			host.addChild(doc.createGLoader('icon').setId('loader'));
			host.addTransition(
				doc
					.createTransition('show')
					.addItem(
						doc
							.createTransitionItem()
							.setActionType(TransitionActionType.Icon)
							.setTargetId('loader')
							.setStartValue(['ui://Main/icon[1]']),
					),
			);
		} else if (owner === 'component') {
			host.addChild(
				doc
					.createGComponent('instance')
					.setId('instance')
					.setSrc('item')
					.setPropertyOverrides(propertyOverrides),
			);
		} else {
			host.addChild(
				doc
					.createGList('list')
					.setId('list')
					.setListItems([
						{
							url: 'ui://main0001item',
							title: null,
							icon: null,
							name: null,
							selectedTitle: null,
							selectedIcon: null,
							level: 0,
							isFolder: null,
							propertyOverrides,
						},
					]),
			);
		}
		await doc.transform(
			publish({
				output,
				packages: ['Main'],
				basePath,
				fileExtension: 'fui',
				compressed: false,
				encoder: sharp,
				fs: createFs(),
				codeGeneration: false,
			}),
		);
		const ids = parseItemIds(await fs.readFile(path.join(output, 'Main.fui')));
		t.deepEqual(
			ids.filter((id) => id === 'exact' || id === 'unused'),
			['exact'],
		);
		t.deepEqual(
			main.listAtlases().flatMap((atlas) => atlas.listSprites().map((sprite) => sprite.getItemId())),
			['exact'],
		);
	});
}

test('publish: transition Sound and Icon preserve exact URL endpoints while Text scans embedded URLs', (t) => {
	const doc = new Document();
	const main = doc.createPackage('Main').setId('main0001');
	const host = doc.createComponent('Host').setId('host').setExported(true);
	main.addResource(host);
	for (const [id, name] of [
		['wrong', 'tap'],
		['audio', 'tap[1]'],
	])
		main.addResource(
			doc
				.createSoundResource(name)
				.setId(id)
				.setFile(name + '.wav'),
		);
	for (const [id, name] of [
		['prefix', 'icon'],
		['first', 'icon[1]'],
		['second', 'icon[2]'],
		['rich', 'rich'],
	])
		main.addResource(doc.createImageResource(name).setId(id));
	const timeline = doc.createTransition('show');
	host.addTransition(timeline);
	timeline.addItem(
		doc.createTransitionItem().setActionType(TransitionActionType.Sound).setStartValue(['ui://Main/tap[1]', '80']),
	);
	timeline.addItem(
		doc
			.createTransitionItem()
			.setActionType(TransitionActionType.Icon)
			.setTween(true)
			.setStartValue(['ui://Main/icon[1]'])
			.setEndValue(['ui://Main/icon[2]']),
	);
	timeline.addItem(
		doc
			.createTransitionItem()
			.setActionType(TransitionActionType.Text)
			.setStartValue(['[img]ui://Main/rich[/img]']),
	);
	t.deepEqual([...collectPackageResourceReferences(main, doc).localResourceIds].sort(), [
		'audio',
		'first',
		'rich',
		'second',
	]);
});
