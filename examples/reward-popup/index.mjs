import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { AlignType, AutoSizeType, Document, GraphType, ProjectType } from '@openfairygui/core';
import { NodeIO } from '@openfairygui/core/node';
import { composePopup, findReuse, suggestScale9 } from '@openfairygui/functions';
import {
	grantDesign,
	prepareDesign,
	readAuthoringIndex,
	readPreparedAsset,
	resolveReuse,
	stageAuthoring,
} from '@openfairygui/backend/node';

const digest = (data) => createHash('sha256').update(data).digest('hex');
const io = new NodeIO();
const shapes = { frame: [80, 60], cell: [64, 64], check: [20, 20] };
async function seed(file) {
	const doc = new Document();
	doc.getRoot()
		.setProjectId('popup-example')
		.setProjectType(ProjectType.Unity)
		.setVersion('3.0')
		.setSettings({ common: {}, adaptation: {}, publish: {} });
	const pkg = doc.createPackage('Main').setId('main0001');
	const shared = doc.createPackage('Common').setId('other001');
	const button = doc
		.createComponent('Action')
		.setId('button')
		.setPath('/')
		.setSize(140, 40)
		.setExtensionType('Button')
		.setOpaque(true)
		.setExported(true);
	button.addChild(
		doc
			.createGGraph('plate')
			.setId('plate')
			.setGraphType(GraphType.Rect)
			.setFillColor('#267451')
			.setLineSize(0)
			.setSize(140, 40)
			.setTouchable(false),
	);
	button.addChild(
		doc
			.createGTextField('title')
			.setId('text')
			.setText('领取奖励')
			.setSize(140, 28)
			.setXY(0, 6)
			.setAutoSize(AutoSizeType.None)
			.setColor('#FFFFFF')
			.setStrokeColor('#225577')
			.setStrokeSize(2)
			.setAlign(AlignType.Center)
			.setFontSize(18)
			.setTouchable(false),
	);
	shared.addResource(button);
	for (const [id, [width, height]] of Object.entries(shapes)) {
		const rgba = Buffer.alloc(width * height * 4);
		for (let y = 0; y < height; y++)
			for (let x = 0; x < width; x++) {
				const edge = x < 8 || x >= 68 || y < 6 || y >= 56;
				const ink = Math.abs(y - (x < 7 ? x + 6 : 20 - x)) <= 1;
				rgba.writeUInt32BE(
					id === 'frame'
						? edge
							? 0x9b734aff
							: 0xfff5dfff
						: id === 'cell'
							? Math.abs(x - 32) + Math.abs(y - 32) < 22
								? 0xffcd46ff
								: 0x422a12ff
							: ink
								? 0x207050ff
								: 0,
					4 * (y * width + x),
				);
			}
		const png = await sharp(rgba, { raw: { width, height, channels: 4 } })
			.png()
			.toBuffer();
		pkg.addResource(
			doc
				.createImageResource(id)
				.setId(id)
				.setFileName(`${id}.png`)
				.setPath('/')
				.setWidth(width)
				.setHeight(height)
				.setSourceData(doc.createBuffer().setData(png)),
		);
	}
	await io.writeProject(doc, file);
}

function layer(id, bounds, asset) {
	return { id, parentId: 'root', bounds, ...(asset && { asset }), version: 'one', confidence: 1 };
}
const layers = [
	{ ...layer('root', [0, 0, 300, 200]), parentId: null },
	layer('bg', [0, 0, 300, 200], 'frame'),
	layer('a', [38, 22, 64, 64], 'cell'),
	layer('b', [118, 22, 64, 64], 'cell'),
	layer('c', [198, 22, 64, 64], 'cell'),
	{ ...layer('action', [80, 115, 140, 40]), style: { color: '#eeeeee' } },
	layer('mark', [240, 115, 20, 20], 'check'),
];

// Only this newly generated, isolated fixture is in scope. No provider, project or path supplied by the caller.
export async function createRewardPopup(parent = tmpdir()) {
	const workspace = await realpath(await mkdtemp(path.join(parent, 'ofgui-popup-')));
	const root = path.join(workspace, 'source');
	await mkdir(root);
	const file = path.join(root, 'Demo.fairy');
	await seed(file);
	const host = {
		allowedProjectRoots: [root],
		permissionId: 'example',
		branch: '',
		privateRoot: path.join(workspace, 'drafts'),
	};
	const index = await readAuthoringIndex(file, host);
	const packageId = 'main0001';
	function choose(resourceId, source, purpose) {
		const query = { targetPackageId: packageId, purpose };
		const candidates = findReuse(index, query).filter(
			(item) => item.identity.packageId === source && item.identity.resourceId === resourceId && item.usable,
		);
		assert.equal(candidates.length, 1);
		const { key, identity } = candidates[0];
		return { query, selection: { key, identity } };
	}
	const button = choose('button', 'other001', 'component');
	const offers = [];
	async function decode(asset) {
		assert(Object.hasOwn(shapes, asset));
		return sharp(path.join(root, 'assets', 'Main', `${asset}.png`))
			.ensureAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
	}
	for (const [asset, [width, height]] of Object.entries(shapes)) {
		const reuse = choose(asset, packageId, 'image');
		await resolveReuse(file, host, reuse.query, reuse.selection);
		const { data } = await decode(asset);
		offers.push({
			asset,
			width,
			height,
			version: 'one',
			source: 'project',
			access: [],
			digest: digest(data),
			reuse,
		});
	}
	const input = { kind: 'intent', sourceId: 'example' };
	const pin = () => ({ version: 'one', digest: digest(JSON.stringify(layers)) });
	const source = {
		input,
		project: { projectPath: file, host },
		manifest: {
			...pin(),
			unit: 'project-px',
			component: button,
			offers,
			effects: [],
			access: [],
			assets: [],
			fonts: [],
			availableFonts: [],
		},
		provider: {
			async inspect() {
				return pin();
			},
			async read() {
				return structuredClone(layers);
			},
			async acquire({ asset, version }) {
				const { data, info } = await decode(asset);
				return { version, width: info.width, height: info.height, pixels: data };
			},
		},
	};
	const design = { sources: new Map([[input.sourceId, source]]) };
	let active = true;
	grantDesign(source, [], () => active);
	const prepared = await prepareDesign(input, design);
	assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.blockers));
	const images = [];
	for (const offer of offers) {
		const id = layers.find((l) => l.asset === offer.asset).id;
		const ref = prepared.layers.find((l) => l.id === id).asset;
		const asset = prepared.assets.find((a) => a.ref === ref);
		assert.equal(asset.digest, offer.digest);
		images.push({ ref, digest: offer.digest, reuse: offer.reuse });
	}
	const frame = images.find((i) => i.reuse.selection.identity.resourceId === 'frame');
	const { insets, reason } = suggestScale9(await readPreparedAsset(frame.ref, design), 80, 60);
	assert.deepEqual(insets, [8, 6, 12, 4], reason);
	// Independent resource-scope decision: this fixture owns the entire tree, has no external users,
	// and only its private frame may change. Neither the design grant nor the suggestion implies this.
	const { identity } = frame.reuse.selection;
	assert.deepEqual(identity, { packageId, resourceId: 'frame', branch: '' });
	const approved = await resolveReuse(file, host, frame.reuse.query, frame.reuse.selection);
	assert.equal(approved.exported, false);
	assert.equal(approved.referenceCount, 0);
	const popup = {
		packageId,
		name: 'RewardPopup',
		exported: true,
		button,
		images,
		roles: { background: 'bg', slots: ['a', 'b', 'c'], claimButton: 'action', claimedMark: 'mark' },
		grid: { scope: 'resource', identity, insets, ref: frame.ref, digest: frame.digest },
	};
	const [rootLayer, ...rest] = prepared.layers;
	const { request, blockers } = composePopup([{ ...rootLayer, popup }, ...rest], prepared.assets, index);
	assert.deepEqual(blockers, []);
	for (const image of images) assert.equal(digest(await readPreparedAsset(image.ref, design)), image.digest);
	assert.deepEqual((await readAuthoringIndex(file, host)).key, index.key);
	const draft = await stageAuthoring(file, { ...request, mode: 'draft' }, host);
	// Never present a draft from a different input as the approved candidate.
	assert.equal(digest(await readPreparedAsset(frame.ref, design)), frame.digest);
	active = false;
	assert.ok(draft.projectPath, JSON.stringify(draft.blockers));
	return { workspace, sourcePath: file, projectPath: draft.projectPath, request };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const { projectPath } = await createRewardPopup();
	console.log(JSON.stringify({ projectPath, status: 'staged' }));
}
