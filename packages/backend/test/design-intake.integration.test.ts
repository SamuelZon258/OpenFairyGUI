import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { prepareAssets, findReuse, type DesignLayer, type DesignInput, type AssetOffer } from '@openfairygui/functions';
import test, { type ExecutionContext } from 'ava';
import {
	grantDesign,
	createNodeBackendRuntime,
	prepareDesign,
	readPreparedAsset,
	readAuthoringIndex,
	type DesignHost,
	type DesignSource,
	type DesignPermission,
} from '../src/node.js';
import { authorFixture, liveTree } from './authoring-host.js';

const sum = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const pixels = Uint8Array.of(21, 56, 130, 255);
const icon: AssetOffer = {
	asset: 'gold',
	source: 'slice',
	version: 's2',
	digest: sum(pixels),
	width: 1,
	height: 1,
	access: [],
};
const layer: DesignLayer = { id: 'badge', parentId: null, bounds: [0, 0, 1, 1], confidence: 1, version: 'r3' };
function fixture(kind: DesignInput['kind'] = 'screenshot', layers: DesignLayer[] = [layer]) {
	const input: DesignInput = { kind, sourceId: 'example' };
	const version = { version: 'r3', digest: sum('example') };
	const calls: string[] = [];
	const provider: NonNullable<DesignSource['provider']> = {
		async inspect() {
			return { ...version };
		},
		async read() {
			calls.push('read');
			return layers;
		},
		async acquire(offer) {
			calls.push(offer.source);
			return { version: offer.version, pixels, width: 1, height: 1 };
		},
	};
	const source: DesignSource = {
		input,
		provider,
		manifest: {
			...version,
			unit: 'project-px',
			effects: [],
			access: [],
			assets: [],
			fonts: [],
			offers: [],
			availableFonts: [],
		},
	};
	const host: DesignHost = { sources: new Map([[input.sourceId, source]]) };
	let live = true;
	function grant(...permissions: DesignPermission[]) {
		grantDesign(source, permissions, () => live);
	}
	return {
		source,
		provider,
		version,
		host,
		calls,
		grant,
		revoke: () => {
			live = false;
		},
		run: () => prepareDesign(input, host),
	};
}

test('all questions before edit: independent manifest gaps precede charged reads and uploads', async (t) => {
	const f = fixture('lanhu');
	Object.assign(f.source.manifest, { assets: ['gold'], fonts: ['Missing'], access: ['upload', 'cost'] });
	f.grant();
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => b.code).sort(), [
		'asset_missing',
		'cost_approval',
		'font_missing',
		'upload_approval',
	]);
	t.is(result.status, 'blocked');
	f.grant('upload', 'cost');
	t.is((await f.run()).status, 'blocked');
	t.deepEqual(f.calls, []);
});

test('free structured investigation adds layer gaps and checks all offers before the first acquisition', async (t) => {
	const f = fixture('intent', [
		{ ...layer, asset: 'gold', style: { font: 'Missing' } },
		{ ...layer, id: 'second', asset: 'absent' },
	]);
	f.source.manifest.offers = [{ ...icon, access: ['cost', 'upload'] }];
	f.grant();
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => b.code).sort(), [
		'asset_missing',
		'cost_approval',
		'font_missing',
		'upload_approval',
	]);
	t.deepEqual(f.calls, ['read']);
	t.deepEqual(result.assets, []);
});

test('stale design, missing provider, grant revocation and unparseable inputs yield no invented layers', async (t) => {
	for (const change of [
		'version',
		'digest',
		'revoked',
		'replaced',
		'missing',
		'changed',
		'throws',
		'no grant',
		'other id',
	]) {
		const f = fixture('lanhu');
		if (change === 'missing') delete f.source.provider;
		if (change === 'throws')
			f.provider.read = async () => {
				throw new Error('private-token');
			};
		if (change !== 'no grant') f.grant();
		if (change === 'version') f.version.version = 'r4';
		if (change === 'digest') f.version.digest = sum('other');
		if (change === 'revoked') f.revoke();
		if (change === 'replaced') f.source.provider = { ...f.provider };
		if (change === 'changed') f.source.manifest.access = ['cost'];
		if (change === 'other id') f.source.input.sourceId = 'other';
		const result = await f.run();
		t.is(result.status, 'blocked', change);
		t.deepEqual(result.layers, []);
		t.false(JSON.stringify(result).includes('private-token'));
		t.deepEqual(f.calls, []);
	}
});

test('project pixels, finite geometry, confidence, version, graph, effects and metadata are mandatory', async (t) => {
	for (const layers of [
		[],
		[layer, layer],
		[{ ...layer, parentId: 'missing' }],
		[
			{ ...layer, parentId: 'b' },
			{ ...layer, id: 'b', parentId: layer.id },
		],
		[{ ...layer, version: 'r4' }],
		[{ ...layer, confidence: 1.1 }],
		[{ ...layer, bounds: [0, 0, 0, 2] }],
		[{ ...layer, bounds: [0, NaN, 1, 1] }],
		[{ ...layer, style: { shadow: 'soft' } }],
		[{ ...layer, text: 'https://user:password@example.com' }],
		[{ ...layer, asset: '../secret' }],
		[{ ...layer, private: 'hidden' }],
	]) {
		const f = fixture('psd', layers as DesignLayer[]);
		f.grant();
		const result = await f.run();
		t.is(result.status, 'blocked', JSON.stringify(layers));
		t.deepEqual(result.layers, []);
	}
	const f = fixture();
	f.source.manifest.unit = 'pt';
	f.source.manifest.effects = ['blur', 'stroke'];
	f.grant();
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => b.code).sort(), [
		'unit_unknown',
		'unsupported_effect',
		'unsupported_effect',
	]);
	t.deepEqual(f.calls, []);
});

test('staged asset refs bind authorized host, immutable bytes and fresh source; wrong content never escapes', async (t) => {
	for (const change of ['ok', 'version', 'bytes', 'dimensions', 'revocation', 'swap', 'stale']) {
		const f = fixture('intent', [{ ...layer, asset: 'gold' }]);
		f.source.manifest.offers = [{ ...icon, source: 'library' }, icon];
		f.provider.acquire = async (offer) => {
			t.is(offer.source, 'slice');
			if (change === 'revocation') f.revoke();
			if (change === 'swap') f.provider.read = async () => [];
			if (change === 'stale') f.version.digest = sum('stale');
			return {
				version: change === 'version' ? 's3' : offer.version,
				pixels: change === 'bytes' ? new Uint8Array(4) : pixels,
				width: 1,
				height: change === 'dimensions' ? 2 : 1,
			};
		};
		f.grant();
		const result = await f.run();
		if (change !== 'ok') {
			t.is(result.status, 'blocked', change);
			t.deepEqual(result.assets, []);
			continue;
		}
		t.is(result.status, 'prepared', JSON.stringify(result));
		const ref = result.layers[0].asset!;
		t.deepEqual(result.assets, [{ ref, source: 'slice', digest: sum(pixels), width: 1, height: 1 }]);
		const copy = await readPreparedAsset(ref, f.host);
		t.deepEqual(copy, pixels);
		copy.fill(0);
		t.deepEqual(await readPreparedAsset(ref, f.host), pixels);
		await t.throwsAsync(readPreparedAsset(ref, { ...f.host }));
		f.revoke();
		await t.throwsAsync(readPreparedAsset(ref, f.host));
	}
});

test('T1 project component must resolve with the selected query before read and after preparation; no edits', async (t) => {
	const { host, root } = await authorFixture(t);
	const projectHost = { ...host, branch: '' };
	const query = { targetPackageId: 'bag00001', purpose: 'component' } as const;
	const [{ key, identity }] = findReuse(await readAuthoringIndex(root, projectHost), query);
	const f = fixture('component');
	f.grant();
	t.is((await f.run()).status, 'blocked');
	f.source.project = { projectPath: root, host: projectHost };
	f.source.manifest.component = { query, selection: { key, identity } };
	const before = await liveTree(root);
	f.grant();
	t.is((await f.run()).status, 'prepared');
	t.deepEqual(await liveTree(root), before);
	const original = f.provider.read;
	f.provider.read = async (...args) => {
		await fs.appendFile(path.join(root, 'assets/Bag/Panel.xml'), ' ');
		return original(...args);
	};
	f.grant();
	t.is((await f.run()).status, 'blocked');
	f.grant();
	t.is((await f.run()).status, 'blocked');
	t.deepEqual(f.calls, ['read', 'read']);
});

test('read-only provider failure preserves independent known gaps; paid read never runs', async (t) => {
	const f = fixture();
	f.source.manifest.assets = ['absent'];
	f.source.manifest.fonts = ['Missing'];
	f.provider.read = async () => {
		throw new Error('private token');
	};
	f.grant();
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => b.code).sort(), ['asset_missing', 'font_missing', 'provider_unavailable']);
	t.false(JSON.stringify(result).includes('private token'));
});

test('nonvisual agent: offline screenshot segmentation, sanitized Lanhu response and minimal PSD have independent expected geometry', async (t) => {
	const screenshot = {
		segments: [
			{ key: 'box', rect: [12, 8, 40, 32], score: 0.92 },
			{ key: 'text', owner: 'box', rect: [14, 10, 20, 12], score: 0.8, words: 'Hi' },
		],
	};
	const lanhu = {
		revision: 'r3',
		artboard: {
			children: [{ uid: 'title', x: 3, y: 8, w: 78, h: 22, content: 'Example', family: 'M+ 1p', ptPx: 14 }],
		},
	};
	// Synthetic PSD v1: RGB, 8-bit, 1x1. One normal layer “Dot”, three raw channels and flattened composite.
	const psd = Buffer.from(
		'3842505300010000000000000003000000010000000100080003' +
			'0000000000000000' +
			'000000540000004c0001' +
			'00000000000000000000000100000001' +
			'0003000000000003000100000003000200000003' +
			'3842494d6e6f726dff0000000000000c000000000000000003446f74' +
			'00001500003800008200' +
			'00000000' +
			'0000153882',
		'hex',
	);
	for (const kind of ['screenshot', 'lanhu', 'psd'] as const) {
		const f = fixture(kind);
		f.version.digest = f.source.manifest.digest = sum(
			kind === 'psd' ? psd : JSON.stringify(kind === 'lanhu' ? lanhu : screenshot),
		);
		f.source.manifest.availableFonts = ['M+ 1p'];
		f.provider.read = async (input, grant) => {
			t.deepEqual(grant.permissions, []);
			t.true(grant.current());
			if (input.kind === 'screenshot')
				return screenshot.segments.map((s) => ({
					id: s.key,
					parentId: s.owner ?? null,
					bounds: s.rect as DesignLayer['bounds'],
					confidence: s.score,
					version: grant.version,
					...(s.words && { text: s.words }),
				}));
			if (input.kind === 'lanhu')
				return lanhu.artboard.children.map((item) => ({
					id: item.uid,
					parentId: null,
					bounds: [item.x, item.y, item.w, item.h],
					text: item.content,
					style: { font: item.family, fontSize: item.ptPx },
					confidence: 1,
					version: lanhu.revision,
				}));
			t.is(psd.toString('ascii', 0, 4), '8BPS');
			t.is(psd.readUInt16BE(4), 1);
			const layerInfo = 38 + 4;
			t.is(psd.readUInt16BE(layerInfo), 1);
			const start = layerInfo + 2,
				top = psd.readInt32BE(start),
				left = psd.readInt32BE(start + 4);
			const name = start + 16 + 2 + 6 * psd.readUInt16BE(start + 16) + 12 + 4 + 8;
			const composite = 38 + psd.readUInt32BE(34);
			t.deepEqual([...psd.subarray(composite)], [0, 0, 21, 56, 130]);
			return [
				{
					id: psd.toString('ascii', name + 1, name + 1 + psd[name]),
					parentId: null,
					bounds: [left, top, psd.readInt32BE(start + 12) - left, psd.readInt32BE(start + 8) - top],
					confidence: 1,
					version: grant.version,
				},
			];
		};
		f.grant();
		const result = await f.run();
		t.is(result.status, 'prepared', JSON.stringify(result));
		if (kind === 'screenshot')
			t.deepEqual(result.layers, [
				{ id: 'box', parentId: null, bounds: [12, 8, 40, 32], confidence: 0.92, version: 'r3' },
				{ id: 'text', parentId: 'box', bounds: [14, 10, 20, 12], text: 'Hi', confidence: 0.8, version: 'r3' },
			]);
		if (kind === 'lanhu')
			t.deepEqual(result.layers, [
				{
					id: 'title',
					parentId: null,
					bounds: [3, 8, 78, 22],
					text: 'Example',
					style: { font: 'M+ 1p', fontSize: 14 },
					confidence: 1,
					version: 'r3',
				},
			]);
		if (kind === 'psd')
			t.deepEqual(result.layers, [
				{ id: 'Dot', parentId: null, bounds: [0, 0, 1, 1], confidence: 1, version: 'r3' },
			]);
	}
});

test('design access and each generated or placeholder asset require separate explicit decisions', async (t) => {
	for (const source of ['generated', 'placeholder'] as const) {
		const f = fixture('lanhu', [{ ...layer, asset: 'gold' }]);
		Object.assign(f.source.manifest, {
			access: ['network'],
			assets: ['gold'],
			offers: [{ asset: 'gold', source, access: ['cost', 'upload'], version: 'new', width: 1, height: 1 }],
		});
		const permission = source === 'generated' ? 'generate' : 'placeholder';
		f.grant();
		t.deepEqual(
			(await f.run()).blockers.map((b) => b.code).sort(),
			['network_approval', 'upload_approval', 'cost_approval', `${permission}_approval`].sort(),
		);
		f.grant('network', 'upload', 'cost');
		t.is((await f.run()).status, 'blocked');
		t.deepEqual(f.calls, []);
		f.grant('network', 'upload', 'cost', permission);
		const result = await f.run();
		t.is(result.status, 'prepared');
		t.deepEqual(f.calls, ['read', source]);
		t.is(result.assets[0].digest, sum(pixels));
		t.is(result.assets[0].source, source);
	}
});

test('multi-asset revocation and source drift stop the next provider call; no partial refs', async (t) => {
	for (const change of ['grant', 'digest', 'callback', 'manifest']) {
		const f = fixture('screenshot', [
			{ ...layer, asset: 'gold' },
			{ ...layer, id: 'other', asset: 'silver' },
		]);
		f.source.manifest.offers = [icon, { ...icon, asset: 'silver', access: ['cost'] }];
		const acquire = f.provider.acquire!;
		f.provider.acquire = async (offer, grant) => {
			const result = await acquire(offer, grant);
			if (change === 'grant') f.revoke();
			if (change === 'digest') f.version.digest = sum('other');
			if (change === 'callback') f.provider.acquire = acquire;
			if (change === 'manifest') f.source.manifest.fonts = ['Changed'];
			return result;
		};
		f.grant('cost');
		const result = await f.run();
		t.is(result.status, 'blocked');
		t.deepEqual(result.assets, []);
		t.deepEqual(f.calls, ['read', 'slice']);
	}
});

async function projectImage(t: ExecutionContext) {
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
		'base64',
	);
	const { host, root } = await authorFixture(t, 'native', 'none', (doc) => {
		doc.getRoot()
			.listPackages()[0]
			.addResource(
				doc
					.createImageResource('dot.png')
					.setId('img')
					.setPath('/')
					.setFileName('dot.png')
					.setWidth(1)
					.setHeight(1)
					.setSourceData(doc.createBuffer().setData(png)),
			);
	});
	const projectHost = { ...host, branch: '' };
	const query = { targetPackageId: 'bag00001', purpose: 'image' } as const;
	const [{ key, identity, shared }] = findReuse(await readAuthoringIndex(root, projectHost), query);
	return { root, projectHost, query, key, identity, shared };
}

test('one stale project selection blocks the batch without invalidating independent aliases', async (t) => {
	const { root, projectHost, query, key, identity } = await projectImage(t);
	for (const stale of ['first', 'second']) {
		const f = fixture();
		f.source.project = { projectPath: root, host: projectHost };
		f.source.manifest.assets = ['first', 'second'];
		f.source.manifest.offers = f.source.manifest.assets.map((asset) => ({
			...icon,
			asset,
			source: 'project',
			reuse: { query, selection: { identity, key: asset === stale ? { ...key, digest: 'expired' } : key } },
		}));
		f.grant();
		const result = await f.run();
		t.is(result.status, 'blocked');
		t.deepEqual(result.layers, []);
		t.deepEqual(result.assets, []);
		t.deepEqual(f.calls, []);
		t.deepEqual(
			result.blockers.map((b) => `${b.code}:${b.target}`),
			[`reuse_unavailable:${stale}`],
		);
	}
});

test('malformed project reuse keeps independent font and alias questions without staging', async (t) => {
	const { root, projectHost, query, key, identity } = await projectImage(t);
	const selection = { key, identity };
	for (const malformed of [
		{ query, selection: { identity } },
		{ query, selection: { key } },
		{ query },
		{ selection },
	]) {
		const f = fixture();
		f.source.project = { projectPath: root, host: projectHost };
		f.source.manifest.assets = ['first', 'second'];
		f.source.manifest.fonts = ['Missing'];
		f.source.manifest.offers = [
			{ ...icon, asset: 'first', source: 'project', reuse: { query, selection } },
			{ ...icon, asset: 'second', source: 'project', reuse: malformed as unknown as AssetOffer['reuse'] },
		];
		f.grant();
		const result = await f.run();
		t.is(result.status, 'blocked');
		t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
			'font_missing:Missing',
			'reuse_unavailable:second',
		]);
		t.deepEqual(result.assets, []);
		t.deepEqual(result.layers, []);
		t.deepEqual(f.calls, []);
	}
});

test('T1 project image wins over slice, never permits mutation and is revalidated on staged use', async (t) => {
	const { root, projectHost, query, key, identity, shared } = await projectImage(t);
	t.false(shared);
	const f = fixture('screenshot', [{ ...layer, asset: 'gold' }]);
	f.source.project = { projectPath: root, host: projectHost };
	const black = Uint8Array.of(0, 0, 0, 255);
	f.source.manifest.offers = [
		icon,
		{ ...icon, digest: sum(black), source: 'project', reuse: { query, selection: { key, identity } } },
	];
	f.provider.acquire = async (offer) => {
		f.calls.push(offer.source);
		return { pixels: black, version: offer.version, width: 1, height: 1 };
	};
	const before = await liveTree(root);
	f.grant();
	const result = await f.run();
	t.is(result.status, 'prepared', JSON.stringify(result));
	t.deepEqual(f.calls, ['read', 'project']);
	t.deepEqual(await liveTree(root), before);
	const { ref } = result.assets[0];
	t.deepEqual(await readPreparedAsset(ref, f.host), black);
	await fs.appendFile(path.join(root, 'assets/Bag/Panel.xml'), ' ');
	await t.throwsAsync(readPreparedAsset(ref, f.host));
	t.is((await f.run()).status, 'blocked');
	t.false(f.calls.includes('slice'));
});

test('live project authority revoked during a source probe stops even a preapproved paid read', async (t) => {
	const { host, root } = await authorFixture(t);
	const projectHost = { ...host, branch: '' };
	const query = { targetPackageId: 'bag00001', purpose: 'component' } as const;
	const [{ key, identity }] = findReuse(await readAuthoringIndex(root, projectHost), query);
	const f = fixture('component');
	f.source.project = { projectPath: root, host: projectHost };
	f.source.manifest.component = { query, selection: { key, identity } };
	f.source.manifest.access = ['cost'];
	f.provider.inspect = async () => {
		projectHost.permissionId = 'revoked';
		return f.version;
	};
	f.grant('cost');
	t.is((await f.run()).status, 'blocked');
	t.deepEqual(f.calls, []);
});

test('unsupported style and unrelated missing or paid assets surface in one free investigation', async (t) => {
	const f = fixture('intent', [
		{ ...layer, style: { shadow: 'strong' } },
		{ ...layer, id: 'a', asset: 'absent' },
		{ ...layer, id: 'b', asset: 'gold' },
	]);
	f.source.manifest.offers = [{ ...icon, access: ['upload', 'cost'] }];
	f.grant();
	t.deepEqual((await f.run()).blockers.map((item) => item.code).sort(), [
		'asset_missing',
		'cost_approval',
		'unsupported_effect',
		'upload_approval',
	]);
	t.deepEqual(f.calls, ['read']);
});

test('prepareAssets refuses malformed layers, oversized or ambiguous offers before staging; shared aliases acquire once', async (t) => {
	const calls: string[] = [];
	const inventory = {
		assets: [],
		fonts: [],
		availableFonts: [],
		offers: [icon],
		permissions: [],
		async stage(offer: AssetOffer) {
			calls.push(offer.asset);
			return { ref: 'handle', source: offer.source, digest: sum(pixels), width: 1, height: 1 };
		},
	};
	const first = { ...layer, asset: 'gold' };
	for (const [layers, offers] of [
		[[first, first], [icon]],
		[[first], [icon, icon]],
		[[first], [{ ...icon, width: 5_000_000 }]],
	] as const) {
		const result = await prepareAssets([...layers], undefined, { ...inventory, offers: [...offers] });
		t.true(result.blockers.length > 0);
		t.deepEqual(result.assets, []);
	}
	t.deepEqual(calls, []);
	const valid = await prepareAssets([first, { ...first, id: 'other' }], undefined, inventory);
	t.is(valid.assets.length, 1);
	t.deepEqual(calls, ['gold']);
});

test('private stage evicts complete batches and old references cannot cross reapproval', async (t) => {
	const f = fixture('intent', [{ ...layer, asset: 'gold' }]);
	f.source.manifest.offers = [icon];
	f.grant();
	const first = (await f.run()).assets[0].ref;
	for (let n = 0; n < 15; n++) await f.run();
	t.deepEqual(await readPreparedAsset(first, f.host), pixels);
	const last = (await f.run()).assets[0].ref;
	await t.throwsAsync(readPreparedAsset(first, f.host));
	t.deepEqual(await readPreparedAsset(last, f.host), pixels);
	f.grant();
	await t.throwsAsync(readPreparedAsset(last, f.host));
});

test('invalid provider data and malformed manifest cannot run getters or grant undeclared access', async (t) => {
	let reads = 0;
	const unsafe = {
		...layer,
		get asset() {
			reads++;
			return 'gold';
		},
	};
	const result = await prepareAssets([unsafe], undefined, {
		assets: [],
		fonts: [],
		availableFonts: [],
		offers: [],
		permissions: [],
	});
	t.true(result.blockers.length > 0);
	t.is(reads, 0);
	const f = fixture();
	f.source.manifest.access = null as never;
	f.grant();
	t.is((await f.run()).status, 'blocked');
	t.deepEqual(f.calls, []);
});

for (const boundary of ['read', 'acquire', 'release'] as const) {
	test(`source drift during project validation stops ${boundary} and the final probe respects revocation`, async (t) => {
		const { host, root } = await authorFixture(t);
		const projectHost = { ...host, branch: '' };
		const query = { targetPackageId: 'bag00001', purpose: 'component' } as const;
		const [{ key, identity }] = findReuse(await readAuthoringIndex(root, projectHost), query);
		for (const fault of ['digest', 'revoke']) {
			const f = fixture('component', [{ ...layer, asset: 'gold' }]);
			f.source.manifest.component = { query, selection: { key, identity } };
			f.source.manifest.access = ['cost'];
			f.source.manifest.offers = [{ ...icon, access: ['cost'] }];
			let releasing = false,
				changed = false;
			f.source.project = {
				projectPath: root,
				host: {
					...projectHost,
					createRuntime(options) {
						if (boundary === 'read' || (boundary === 'acquire' && f.calls.includes('read')) || releasing) {
							changed = true;
							if (fault === 'digest') f.version.digest = sum('changed during validation');
						}
						return createNodeBackendRuntime(options);
					},
				},
			};
			f.provider.inspect = async () => {
				if (changed && fault === 'revoke') f.revoke();
				return { ...f.version };
			};
			f.grant('cost');
			const result = await f.run();
			if (boundary === 'release') {
				t.is(result.status, 'prepared');
				releasing = true;
				await t.throwsAsync(readPreparedAsset(result.assets[0].ref, f.host), {
					message: 'Prepared asset unavailable',
				});
				t.deepEqual(f.calls, ['read', 'slice']);
			} else {
				t.is(result.status, 'blocked');
				t.deepEqual(result.assets, []);
				t.deepEqual(f.calls, boundary === 'read' ? [] : ['read']);
			}
			t.true(changed);
		}
	});
}

test('free read preserves known questions on revocation during read without exposing layers or acquiring assets', async (t) => {
	const f = fixture();
	f.source.manifest.assets = ['absent'];
	f.source.manifest.fonts = ['Missing'];
	f.source.manifest.offers = [icon];
	f.provider.read = async () => {
		f.calls.push('read');
		f.revoke();
		return [{ ...layer, asset: 'gold' }];
	};
	f.grant();
	const result = await f.run();
	t.is(result.status, 'blocked');
	t.deepEqual(result.layers, []);
	t.deepEqual(result.assets, []);
	t.deepEqual(f.calls, ['read']);
	t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
		'asset_missing:absent',
		'font_missing:Missing',
		'stale_design:design',
	]);
});

test('free read preserves missing asset and font questions when the final source probe detects project-time drift', async (t) => {
	const { host, root } = await authorFixture(t);
	const projectHost = { ...host, branch: '' };
	const query = { targetPackageId: 'bag00001', purpose: 'component' } as const;
	const [{ key, identity }] = findReuse(await readAuthoringIndex(root, projectHost), query);
	const f = fixture('component');
	f.source.manifest.component = { query, selection: { key, identity } };
	f.source.manifest.assets = ['absent'];
	f.source.manifest.fonts = ['Missing'];
	f.source.project = {
		projectPath: root,
		host: {
			...projectHost,
			createRuntime(options) {
				f.version.digest = sum('changed during validation');
				return createNodeBackendRuntime(options);
			},
		},
	};
	f.grant();
	const result = await f.run();
	t.is(result.status, 'blocked');
	t.deepEqual(result.layers, []);
	t.deepEqual(result.assets, []);
	t.deepEqual(f.calls, []);
	t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
		'asset_missing:absent',
		'font_missing:Missing',
		'stale_design:design',
	]);
});

for (const reason of ['stale', 'revoked']) {
	test(`${reason} binding surveys only current requirements without permissions or provider actions`, async (t) => {
		const f = fixture('lanhu');
		f.provider.inspect = async () => {
			f.calls.push('inspect');
			return f.version;
		};
		const requirements = {
			assets: ['gold', 'silver'],
			fonts: ['Missing'],
			access: ['cost', 'upload'],
			offers: [{ ...icon, asset: 'silver', access: ['network'] }],
		};
		if (reason === 'revoked') Object.assign(f.source.manifest, requirements);
		f.grant('cost', 'upload', 'network');
		if (reason === 'revoked') f.revoke();
		else Object.assign(f.source.manifest, requirements);
		const result = await f.run();
		t.is(result.status, 'blocked');
		t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
			'asset_missing:gold',
			'cost_approval:design',
			'design_approval:design',
			'font_missing:Missing',
			'network_approval:silver',
			'upload_approval:design',
		]);
		t.deepEqual(f.calls, []);
	});
}

test('ambiguous highest priority offers ask only unavoidable explicit and implicit approvals', async (t) => {
	const f = fixture('intent');
	f.source.manifest.assets = ['coin', 'frame', 'marker'];
	f.source.manifest.offers = [
		{ ...icon, asset: 'coin', source: 'library', access: ['cost', 'upload', 'network'] },
		{ ...icon, asset: 'coin', source: 'library', version: 'other', access: ['upload', 'cost'] },
		{ ...icon, asset: 'coin', source: 'generated' },
		{ ...icon, asset: 'frame', source: 'generated', access: ['network'] },
		{ ...icon, asset: 'frame', source: 'generated', version: 'other', access: ['cost'] },
		{ ...icon, asset: 'marker', source: 'placeholder' },
		{ ...icon, asset: 'marker', source: 'placeholder', version: 'other' },
	];
	f.grant();
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
		'asset_ambiguous:coin',
		'asset_ambiguous:frame',
		'asset_ambiguous:marker',
		'cost_approval:coin',
		'generate_approval:frame',
		'placeholder_approval:marker',
		'upload_approval:coin',
	]);
	f.grant('cost', 'upload', 'generate', 'placeholder');
	t.deepEqual(
		(await f.run()).blockers.map((b) => b.code),
		Array(3).fill('asset_ambiguous'),
	);
	t.deepEqual(f.calls, ['read', 'read']);
});

test('invalid records preserve independent diagnostics on both sides without traversing a broken forest', async (t) => {
	const f = fixture('psd', [
		{ ...layer, style: { shadow: 'soft' }, asset: 'gold' },
		layer,
		{ ...layer, id: 'bad', bounds: [0, 0, 0, 1] },
		{ ...layer, id: 'last', parentId: 'bad', version: 'r4', style: { glow: 1 } },
	]);
	f.source.manifest.offers = [{ ...icon, access: ['cost'] }];
	f.grant('cost');
	const result = await f.run();
	t.deepEqual(result.blockers.map((b) => `${b.code}:${b.target}`).sort(), [
		'invalid_layers:design',
		'stale_design:last',
		'unsupported_effect:badge',
		'unsupported_effect:last',
	]);
	t.deepEqual(f.calls, ['read']);
	t.deepEqual(result.assets, []);
});
