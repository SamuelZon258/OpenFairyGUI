import { isDeepStrictEqual } from 'node:util';
import type { Document, Package, Sprite, FontResource, ImageResource } from '@openfairygui/core';
import { parseFnt } from '@openfairygui/core/project-io';
import { NodeIO } from '@openfairygui/core/node';
import { liftDocumentToUamProject, type UamPackage } from '@openfairygui/core/uam';
import { extractJtaFrames } from '../../atlas/jta.js';
import { looseOutputName } from '../../publish/external-resources.js';
import type { PublishPlan } from '../../publish/impact.js';
import { resolvePublishFileName, resolvePublishOptions } from '../../publish/options.js';
import {
	collectPackagePublishContext,
	collectPublishedFiles,
	getPublishedSkeletonDependencyImageIds,
} from '../../publish/package-context.js';
import { collectPackageResourceReferences, visitComponentReferences } from '../../publish/resource-references.js';
import { componentFacts, expectedComponent } from './runtime-component.js';
import type { Artifacts } from './inspect-output.js';
import { hash } from './run-publisher.js';

function check(value: unknown): asserts value {
	if (!value) throw new Error('Package evidence mismatch');
}

// Decode exactly the bytes whose digest was checked, without reopening an output path.
class OutputIO extends NodeIO {
	constructor(private readonly bytes: Uint8Array) {
		super();
	}
	protected override createFileSystem() {
		return { ...super.createFileSystem(), readFileRaw: async () => this.bytes };
	}
}

async function pixels(bytes: Uint8Array, page?: string, rgbOnly = false) {
	const { default: sharp } = await import('sharp');
	const image = sharp(bytes, { failOn: 'warning' });
	if (page) {
		const metadata = await image.metadata();
		check(
			(/\.png$/i.test(page) && metadata.format === 'png') ||
				(/\.jpe?g$/i.test(page) && metadata.format === 'jpeg'),
		);
		check((metadata.pages ?? 1) === 1 && (!rgbOnly || metadata.channels === 3));
	}
	const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	check(info.channels === 4 && info.width > 0 && info.height > 0);
	return { data, width: info.width, height: info.height };
}

async function spritePixels(sprite: Sprite, page: Awaited<ReturnType<typeof pixels>>, bytes: Uint8Array) {
	const source = await pixels(bytes);
	const left = sprite.getRectX(),
		top = sprite.getRectY(),
		width = sprite.getRectWidth(),
		height = sprite.getRectHeight();
	const rotated = sprite.getRotated();
	const dx = sprite.getOffsetX(),
		dy = sprite.getOffsetY();
	check(
		left >= 0 && top >= 0 && width > 0 && height > 0 && left + width <= page.width && top + height <= page.height,
	);
	check(source.width === sprite.getOriginalWidth() && source.height === sprite.getOriginalHeight());
	check(
		dx >= 0 &&
			dy >= 0 &&
			dx + (rotated ? height : width) <= source.width &&
			dy + (rotated ? width : height) <= source.height,
	);
	const restored = Buffer.alloc(source.data.length);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const offset = ((y + top) * page.width + left + x) * 4;
			const target = ((dy + (rotated ? x : y)) * source.width + dx + (rotated ? height - 1 - y : x)) * 4;
			restored.writeUInt32LE(page.data.readUInt32LE(offset), target);
		}
	check(restored.equals(source.data));
	return hash(restored);
}

async function inspectAtlases(
	pkg: Package,
	prefix: string,
	sprites: Map<string, Uint8Array>,
	artifacts: Artifacts,
	splitAlpha: boolean,
) {
	const ids = new Set<string>();
	for (const atlas of pkg.listAtlases()) {
		const path = `${prefix}_${atlas.getFile()}`;
		const bytes = artifacts.claim('atlas', path, pkg.getName());
		check(atlas.getName() && !ids.has(atlas.getName()) && !pkg.getResourceById(atlas.getName()));
		ids.add(atlas.getName());
		const page = await pixels(bytes, path, splitAlpha);
		check(page.width === atlas.getWidth() && page.height === atlas.getHeight() && atlas.listSprites().length);
		if (splitAlpha) {
			const sidecar = path.replace(/(\.[^.]+)$/, '!a$1');
			const alpha = await pixels(artifacts.claim('atlas', sidecar, pkg.getName()), sidecar, true);
			check(alpha.width === page.width && alpha.height === page.height);
			for (let i = 0; i < alpha.data.length; i += 4) {
				check(alpha.data[i] === alpha.data[i + 1] && alpha.data[i] === alpha.data[i + 2]);
				page.data[i + 3] = alpha.data[i];
			}
		}
		const entries = [];
		for (const sprite of atlas.listSprites()) {
			const id = sprite.getItemId();
			const source = sprites.get(id);
			check(source && sprites.delete(id));
			entries.push({ id, pixels: await spritePixels(sprite, page, source) });
		}
		artifacts.facts.atlases.push({ path, width: page.width, height: page.height, sprites: entries });
	}
	check(!sprites.size);
}

function fontSource(font: FontResource) {
	const bytes = font.getSourceData()?.getData();
	check(bytes?.length);
	return parseFnt(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function checkFont(original: FontResource, actual: FontResource, ids: Map<string, string>) {
	const expected = fontSource(original);
	for (const glyph of expected.glyphs) if (glyph.img) glyph.img = ids.get(glyph.img) ?? glyph.img;
	check(
		expected.glyphs.length &&
			isDeepStrictEqual(expected, {
				hasFace: actual.getTtf(),
				colored: actual.getTint(),
				resizable: actual.getAutoScale(),
				hasChannel: actual.getHasChannel(),
				fontSize: actual.getFontSize(),
				xadvance: actual.getXAdvance(),
				lineHeight: actual.getLineHeight(),
				glyphs: actual.listGlyphs().map((g) => ({
					charId: g.getCharId(),
					img: g.getImg() || null,
					x: g.getX(),
					y: g.getY(),
					xoffset: g.getXOffset(),
					yoffset: g.getYOffset(),
					width: g.getWidth(),
					height: g.getHeight(),
					xadvance: g.getAdvance(),
					channel: g.getChannel(),
				})),
			}),
	);
}

async function checkPixelMask(image: ImageResource, bytes: Uint8Array, required: boolean, plan: PublishPlan) {
	const mask = image.getPixelHitTestData();
	if (!required) return check(mask === null);
	// Only native has a known sampling contract. Recompute from candidate bytes, never the atlas or writer state.
	check(plan.profile.publisher === 'native' && mask && mask.scaleDenominator === 2);
	const { default: sharp } = await import('sharp');
	const source = sharp(bytes, { failOn: 'warning' });
	const metadata = await source.metadata();
	check(metadata.width && metadata.height);
	const width = Math.max(1, Math.floor(metadata.width / 2));
	const height = Math.max(1, Math.floor(metadata.height / 2));
	check(mask.pixelWidth === width && mask.pixels.length === Math.ceil((width * height) / 8));
	const alpha = await source
		.ensureAlpha()
		.resize(width, height, { fit: 'fill' })
		.extractChannel('alpha')
		.raw()
		.toBuffer();
	check(alpha.length === width * height);
	for (let bit = 0; bit < mask.pixels.length * 8; bit++) {
		const opaque = bit < alpha.length && alpha[bit] > 10;
		check(Boolean(mask.pixels[bit >> 3] & (1 << (bit % 8))) === opaque);
	}
}

function checkMovie(
	sourceId: string,
	bytes: Uint8Array,
	resource: UamPackage['resources'][number],
	sprites: Map<string, Uint8Array>,
) {
	check(resource.kind === 'movieClip');
	const { frames, meta } = extractJtaFrames(bytes);
	const clip = resource.movieClip;
	check(clip.interval === meta.interval && clip.repeatDelay === meta.repeatDelay && clip.swing === meta.swing);
	check(resource.dimensions.width === meta.width && resource.dimensions.height === meta.height);
	const first = new Map<number, string>();
	const expected = meta.frames.map(({ textureIndex, offsetX, offsetY, width, height, addDelay }, index) => {
		if (textureIndex >= 0 && !first.has(textureIndex)) {
			const id = `${sourceId}_${index}`;
			check(!sprites.has(id) && frames[textureIndex]);
			sprites.set(id, frames[textureIndex]);
			first.set(textureIndex, id);
		}
		return {
			rectX: offsetX,
			rectY: offsetY,
			rectWidth: width,
			rectHeight: height,
			addDelay,
			spriteId: first.get(textureIndex) ?? '',
		};
	});
	check(isDeepStrictEqual(expected, clip.frames));
}

export async function inspectPackage(
	document: Document,
	pkg: Package,
	source: UamPackage,
	plan: PublishPlan,
	artifacts: Artifacts,
) {
	const root = document.getRoot();
	const settings = root.getSettings().publish;
	const prefix = pkg.getPublishName() || pkg.getName();
	const binary = resolvePublishFileName(prefix, resolvePublishOptions(document).fileExtension);
	const selection = collectPackagePublishContext(
		pkg,
		{
			projectType: root.getProjectType(),
			includeBranches: (settings?.branchProcessing ?? 0) === 0,
			activeBranch: plan.profile.branch,
			includeHighResolution: settings?.includeHighResolution ?? 0,
		},
		(font) => [font.getTextureId(), ...fontSource(font).glyphs.map((g) => g.img || '')],
	);
	const context = {
		...selection,
		publishedFiles: collectPublishedFiles(pkg, root.getProjectType(), selection.effectiveResourceIds),
	};
	const looseImages = getPublishedSkeletonDependencyImageIds(pkg, context.exportedResourceIds);
	const dependencies = collectPackageResourceReferences(pkg, document).packageIds;
	const bytes = artifacts.claim('resource', binary, pkg.getName());
	const decoded = await new OutputIO(bytes).readBinary(binary, { strictReferences: true });
	const actual = decoded.getRoot().listPackages()[0];
	check(actual.getName() === pkg.getName() && actual.getId() === pkg.getId());
	check(isDeepStrictEqual(selection.includeBranches ? pkg.listBranchNames() : [], actual.listBranchNames()));
	for (const dep of actual.listDependencies())
		check(dependencies.delete(dep.getId()) && root.getPackageById(dep.getId())?.getName() === dep.getName());
	check(!dependencies.size);
	const model = liftDocumentToUamProject(decoded).packages[0];
	artifacts.facts.packages.push({
		id: model.id,
		name: model.name,
		resources: model.resources.map(({ id, name, kind, exported }) => ({ id, name, kind, exported })),
	});
	const pending = new Map(model.resources.map((r) => [r.id, r]));
	check(pending.size === model.resources.length);
	const destinations = new Map(plan.resources.map(({ packageId, sourceId, id }) => [`${packageId}/${sourceId}`, id]));
	const expected = plan.resources.filter((r) => r.packageId === pkg.getId());
	check(
		expected.length === pending.size &&
			expected.every(({ sourceId, id }) => pending.has(id) && context.effectiveResourceIds.get(sourceId) === id),
	);
	for (const resource of model.resources) {
		for (const [index, id] of resource.branchItemIds.entries())
			if (id) check(pending.get(id)?.branch === model.branchNames[index] && model.branchNames[index]);
	}
	for (const component of actual.listComponents())
		visitComponentReferences(document, actual, component, (packageId, id) =>
			artifacts.references.push({ packageId, id, foreign: packageId !== model.id }),
		);
	const sprites = new Map<string, Uint8Array>();
	const inputs = new Set(plan.atlasInputs.filter((key) => key.startsWith(pkg.getId() + '/')));
	for (const item of source.resources) {
		const id = context.effectiveResourceIds.get(item.id);
		if (!id) continue;
		const output = pending.get(id);
		check(
			output &&
				pending.delete(id) &&
				item.kind === output.kind &&
				item.name === output.name &&
				item.path === output.path &&
				item.exported === output.exported,
		);
		check(
			output.branch === (selection.includeBranches ? item.branch : '') &&
				isDeepStrictEqual(
					output.branchItemIds,
					selection.includeBranches && item.branchItemIds.some(Boolean) ? item.branchItemIds : [],
				),
		);
		if (item.kind === 'component') {
			check(
				output.kind === 'component' &&
					isDeepStrictEqual(
						expectedComponent(item.component, pkg.getId(), destinations),
						componentFacts(output.component),
					),
			);
			continue;
		}
		const original = pkg.getResourceById(item.id)!;
		const published = actual.getResourceById(id)!;
		const loose = looseOutputName(pkg, original, context, looseImages);
		check(item.sourceBytes?.length);
		if (published.propertyType === 'ImageResource')
			await checkPixelMask(published, item.sourceBytes, context.pixelHitTestImageIds.delete(item.id), plan);
		if (original.propertyType === 'SpineResource' || original.propertyType === 'DragonBonesResource') {
			check(
				published.propertyType === original.propertyType &&
					published.getWidth() === original.getWidth() &&
					published.getHeight() === original.getHeight() &&
					published.getAnchorX() === Math.fround(original.getAnchorX()) &&
					published.getAnchorY() === Math.fround(original.getAnchorY()),
			);
		}
		if (loose) {
			check(artifacts.claim('resource', loose, pkg.getName()).equals(item.sourceBytes));
			if ('getPublishedFile' in published) {
				const file = published.getPublishedFile();
				check(
					file &&
						(item.kind === 'spine' || item.kind === 'dragonBones' ? file : `${prefix}_${file}`) === loose,
				);
			}
			continue;
		}
		if (original.propertyType === 'FontResource') {
			check(published.propertyType === 'FontResource');
			checkFont(original, published, context.effectiveResourceIds);
			const texture = original.getTextureId();
			if (texture) {
				const image = pkg.getResourceById(texture);
				check(image?.propertyType === 'ImageResource');
				const bytes = image.getSourceData()?.getData();
				check(bytes?.length && !sprites.has(id));
				sprites.set(id, bytes);
			}
			continue;
		}
		check(item.kind === 'image' || item.kind === 'movieClip');
		check(inputs.delete(`${pkg.getId()}/${item.id}`));
		check(
			'getHighResolutionItemIds' in published &&
				isDeepStrictEqual(
					published.getHighResolutionItemIds(),
					context.highResolutionItemIds.get(item.id) ?? [],
				),
		);
		if (item.kind === 'movieClip') {
			check(output.kind === 'movieClip' && output.movieClip.smoothing === item.movieClip.smoothing);
			checkMovie(item.id, item.sourceBytes, output, sprites);
		} else {
			check(output.kind === 'image' && !sprites.has(id));
			const { width, height } = await pixels(item.sourceBytes);
			check(output.dimensions?.width === width && output.dimensions.height === height);
			check(
				item.image.scaleOption === output.image.scaleOption &&
					isDeepStrictEqual(item.image.scale9Grid, output.image.scale9Grid) &&
					item.image.smoothing === output.image.smoothing &&
					item.image.tileGridIndice === output.image.tileGridIndice,
			);
			sprites.set(id, item.sourceBytes);
		}
	}
	check(!pending.size && !inputs.size && !context.pixelHitTestImageIds.size);
	const atlas = pkg.getSourceAtlasSettings();
	const splitAlpha =
		plan.profile.target === 'Unity' &&
		(atlas.extractAlpha || (atlas.useGlobal && settings?.atlasSetting?.extractAlpha === true));
	await inspectAtlases(actual, prefix, sprites, artifacts, splitAlpha);
}
