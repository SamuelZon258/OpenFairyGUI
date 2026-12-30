import {
	checkDesignLayers,
	designApprovals,
	designFont,
	designId,
	designQuestion,
	type DesignLayer,
	type DesignPermission,
} from './design.js';
import { findReuse, type Candidate, type ReuseQuery } from './find-reuse.js';
import type { ProjectIndex } from './index-project.js';
import { array, record, type Blocker } from './types.js';

export interface DesignReuse {
	query: ReuseQuery;
	selection: Pick<Candidate, 'key' | 'identity'>;
}
const order = ['project', 'slice', 'library', 'generated', 'placeholder'] as const;
export interface AssetOffer {
	asset: string;
	source: (typeof order)[number];
	version: string;
	/** SHA-256 of decoded RGBA8. May be unknown only for newly generated content. */
	digest?: string;
	width: number;
	height: number;
	access: DesignPermission[];
	reuse?: DesignReuse;
}
export interface PreparedAsset {
	ref: string;
	digest: string;
	width: number;
	height: number;
	source: AssetOffer['source'];
}
export interface AssetInventory {
	/** Requirements known before an optional paid design read. */
	assets: string[];
	fonts: string[];
	availableFonts: string[];
	offers: AssetOffer[];
}
export interface AssetGrants extends AssetInventory {
	/** Expected source version, if already pinned by a design host. */
	version?: string;
	permissions: readonly DesignPermission[];
	/** Host verifies current authority, identity, actual bytes and dimensions in private staging. */
	stage?(offer: AssetOffer, access: DesignPermission[]): Promise<PreparedAsset>;
}
function projectImage(offer: AssetOffer, index?: ProjectIndex) {
	if (!index || !record(offer.reuse)) return false;
	const { query, selection } = offer.reuse;
	if (!record(query) || !record(selection)) return false;
	const { identity, key } = selection;
	return (
		record(key) &&
		record(identity) &&
		query.purpose === 'image' &&
		key.branch === index.key.branch &&
		key.projectId === index.key.projectId &&
		key.digest === index.key.digest &&
		findReuse(index, query).some(
			(item) =>
				item.usable &&
				item.identity.packageId === identity.packageId &&
				item.identity.resourceId === identity.resourceId &&
				item.identity.branch === identity.branch &&
				item.size?.[0] === offer.width &&
				item.size[1] === offer.height,
		)
	);
}

/** No staging during discovery. A higher-priority ambiguous or stale choice cannot silently fall back. */
export function inspectAssets(layers: DesignLayer[], index: ProjectIndex | undefined, grants: AssetGrants) {
	const blockers: Blocker[] = [];
	const selected: { offer: AssetOffer; access: DesignPermission[] }[] = [];
	const assets = new Set(grants.assets),
		fonts = new Set(grants.fonts);
	const catalog = new Map<string, AssetOffer[]>();
	for (const offer of grants.offers) {
		const items = catalog.get(offer.asset) ?? [];
		items.push(offer);
		catalog.set(offer.asset, items);
	}
	for (const layer of layers) {
		if (layer.asset !== undefined) assets.add(layer.asset);
		if (record(layer.style) && typeof layer.style.font === 'string') fonts.add(layer.style.font);
	}
	for (const font of fonts)
		if (!designFont(font) || !grants.availableFonts.includes(font))
			blockers.push(
				designQuestion(
					'font_missing',
					designFont(font) ? font : 'font',
					'Supply the exact font or confirm a replacement.',
				),
			);
	let total = 0;
	for (const asset of assets) {
		const offers = catalog.get(asset) ?? [];
		const source = order.find((source) => offers.some((item) => item.source === source));
		const choices = offers.filter((item) => item.source === source);
		if (!designId(asset) || !source || !choices.length) {
			blockers.push(
				designQuestion(
					'asset_missing',
					designId(asset) ? asset : 'asset',
					'Provide a project selection, slice or approved source.',
				),
			);
			continue;
		}
		const [offer] = choices;
		// Tied offers share their source kind, but not necessarily their explicit permissions.
		let access = [...offer.access];
		if (choices.length > 1) {
			blockers.push(designQuestion('asset_ambiguous', asset, 'Choose one exact source.'));
			access = [...new Set(access)].filter((permission) =>
				choices.every((choice) => choice.access.includes(permission)),
			);
		}
		if (source === 'generated') access.push('generate');
		if (source === 'placeholder') access.push('placeholder');
		blockers.push(...designApprovals(access, grants.permissions, asset));
		if (choices.length > 1) continue;
		const { width, height, digest } = offer;
		if (
			!designId(offer.version) ||
			![width, height].every((x) => Number.isSafeInteger(x) && x > 0) ||
			(digest === undefined
				? !['generated', 'placeholder'].includes(source)
				: typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
		)
			blockers.push(
				designQuestion('asset_invalid', asset, 'Pin the expected version, dimensions and content digest.'),
			);
		if (source === 'project' && !projectImage(offer, index))
			blockers.push(
				designQuestion('reuse_unavailable', asset, 'Resolve an exact compatible current project image.'),
			);
		if (!grants.stage)
			blockers.push(designQuestion('asset_unavailable', asset, 'Bind a private staging provider.'));
		selected.push({ offer, access });
		total += width * height * 4;
	}
	if (total > 16 * 1024 * 1024)
		blockers.push(designQuestion('asset_budget', 'assets', 'Reduce staged RGBA8 content to 16 MiB.'));
	return { selected, blockers };
}
export async function prepareAssets(
	layers: DesignLayer[],
	index: ProjectIndex | undefined,
	grants: AssetGrants,
): Promise<{ assets: PreparedAsset[]; blockers: Blocker[] }> {
	const errors = checkDesignLayers(layers, grants.version);
	if (errors.length) {
		const visible = array(layers) ? layers.filter((layer) => record(layer)) : [];
		return { assets: [], blockers: [...errors, ...inspectAssets(visible, index, grants).blockers] };
	}
	const { selected, blockers } = inspectAssets(layers, index, grants);
	const assets: PreparedAsset[] = [];
	if (blockers.length) return { assets, blockers };
	for (const { offer, access } of selected) {
		try {
			const { ref, digest, width, height, source } = await grants.stage!(structuredClone(offer), access);
			if (
				!designId(ref) ||
				assets.some((item) => item.ref === ref) ||
				typeof digest !== 'string' ||
				!/^[a-f0-9]{64}$/.test(digest) ||
				(offer.digest !== undefined && offer.digest !== digest) ||
				width !== offer.width ||
				height !== offer.height ||
				source !== offer.source
			)
				throw new Error();
			assets.push({ ref, digest, width, height, source });
		} catch {
			return {
				assets: [],
				blockers: [
					designQuestion(
						'asset_changed',
						offer.asset,
						'Verify availability, content and live authorization before retrying.',
					),
				],
			};
		}
	}
	return { assets, blockers };
}
