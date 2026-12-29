import type { UamImageResource, UamImageResourceProperties, UamProject } from '@openfairygui/core/uam';
import { blocker, resolveResource } from './resolve.js';
import { array, tuple, type EditPlan, type Patch } from './types.js';

// Unity Image.cs gridTileIndice in row-major order: -1,0,-1,2,4,3,-1,1,-1.
const regions = ['top', 'bottom', 'left', 'right', 'center'];

/** Pixel insets from left, top, right, bottom. Only straight edges and center can tile. */
export function scale9(
	size: [number, number],
	insets: [number, number, number, number],
	tiles: string[],
): Pick<UamImageResourceProperties, 'scale9Grid' | 'scaleOption' | 'tileGridIndice'> {
	if (
		!tuple(size, 2) ||
		!tuple(insets, 4) ||
		![...size, ...insets].every((n) => Number.isInteger(n) && n >= 0 && n <= 2147483647) ||
		!array(tiles)
	)
		throw new RangeError('Use known integer pixel dimensions, non-negative insets and named tiles.');
	const [left, top, right, bottom] = insets;
	const width = size[0] - left - right,
		height = size[1] - top - bottom;
	if (width <= 0 || height <= 0) throw new RangeError('Leave a positive center width and height within the image.');
	let tileGridIndice = 0;
	for (const tile of tiles) {
		const bit = regions.indexOf(tile);
		if (bit < 0) throw new RangeError('Tile only top, bottom, left, right or center.');
		tileGridIndice |= 1 << bit;
	}
	return { scaleOption: 1, scale9Grid: [left, top, width, height], tileGridIndice };
}

export function appendImages(project: UamProject, patches: Patch[], plan: EditPlan) {
	const seen = new Set<UamImageResource>();
	for (const patch of patches) {
		if (patch.kind !== 'scale9') continue;
		const result = resolveResource(project, patch.target);
		if ('code' in result) {
			plan.blockers.push(result);
			continue;
		}
		const { pkg, resource } = result;
		if (resource.kind !== 'image')
			plan.blockers.push(blocker('kind_mismatch', patch.target, 'Choose an image resource.'));
		else if (!patch.scope)
			plan.blockers.push(
				blocker('shared_scope', patch.target, 'Confirm resource scope or choose an isolated image.'),
			);
		else if (patch.scope === 'instance')
			plan.blockers.push(
				blocker(
					'instance_scope',
					patch.target,
					'Nine-slice requires an isolated image or explicit resource scope.',
				),
			);
		else if (seen.has(resource))
			plan.blockers.push(blocker('intent_conflict', patch.target, 'Specify nine-slice once per image.'));
		else {
			seen.add(resource);
			const size = resource.dimensions;
			if (!size || size.width <= 0 || size.height <= 0) {
				plan.blockers.push(blocker('image_size', patch.target, 'Provide the actual image dimensions.'));
				continue;
			}
			try {
				const update = scale9([size.width, size.height], patch.insets, patch.tiles);
				const current = resource.image;
				if (
					current.scaleOption === 1 &&
					current.tileGridIndice === update.tileGridIndice &&
					update.scale9Grid!.every((v, i) => v === current.scale9Grid?.[i])
				)
					continue;
				plan.operations.push({
					kind: 'setImageResourceProps',
					selector: { packageId: pkg.id, resourceId: resource.id },
					props: { ...current, ...update },
				});
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				plan.blockers.push(blocker('invalid_property', patch.target, error.message));
			}
		}
	}
}
