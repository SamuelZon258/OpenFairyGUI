import { ButtonMode } from '@openfairygui/core';
import type { DesignReuse, PreparedAsset } from './assets.js';
import { checkDesignLayers, designId, type DesignLayer } from './design.js';
import { findReuse, type Candidate } from './find-reuse.js';
import { scale9 } from './images.js';
import type { ProjectIndex, ResourceIdentity } from './index-project.js';
import { pixel } from './layout.js';
import { blocker } from './resolve.js';
import { array, record, type AuthorRequest, type Blocker } from './types.js';

type Insets = [number, number, number, number];
/** Deliberately narrow: three solid bands per axis, every center edge distinct. No best-fit thresholds. */
export function suggestScale9(
	pixels: Uint8Array,
	width: number,
	height: number,
): { insets: Insets | null; reason: string } {
	if (
		!(pixels instanceof Uint8Array) ||
		!pixel(width) ||
		!pixel(height) ||
		width < 3 ||
		height < 3 ||
		pixels.length !== width * height * 4
	)
		return { insets: null, reason: 'Expected complete RGBA8 rows and a positive interior.' };
	const xs = new Set<number>(),
		ys = new Set<number>();
	const differs = (i: number, j: number) =>
		pixels[i] !== pixels[j] || pixels[i + 1] !== pixels[j + 1] || pixels[i + 2] !== pixels[j + 2];
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			if (pixels[i + 3] !== 255)
				return { insets: null, reason: 'Transparent or blended boundaries require review.' };
			if (x && differs(i, i - 4)) xs.add(x);
			if (y && differs(i, i - 4 * width)) ys.add(y);
			if (xs.size > 2 || ys.size > 2) return { insets: null, reason: 'Multiple borders or texture changes.' };
		}
	const [left, right] = [...xs].sort((a, b) => a - b),
		[top, bottom] = [...ys].sort((a, b) => a - b);
	const center = (top * width + left) * 4;
	if (
		xs.size !== 2 ||
		ys.size !== 2 ||
		right - left < 2 ||
		bottom - top < 2 ||
		![center - 4, center - 4 * width, 4 * (top * width + right), 4 * (bottom * width + left)].every((i) =>
			differs(i, center),
		)
	)
		return { insets: null, reason: 'No uniquely bounded solid center.' };
	return {
		insets: [left, top, width - right, height - bottom],
		reason: 'One opaque rectangular center with four distinct boundaries.',
	};
}

/** Supplied by a trusted host after intake. Never a provider-supplied permission or a commit grant. */
export interface PopupBinding {
	packageId: string;
	name: string;
	/** Required for an existing component and, on replay, the previously confirmed native children. */
	resourceId?: string;
	exported?: boolean;
	childIds?: Record<string, string>;
	roles: { background: string; slots: [string, string, string]; claimButton: string; claimedMark: string };
	button: DesignReuse;
	images: { ref: string; digest: string; reuse: DesignReuse }[];
	grid?: { scope: 'resource'; ref: string; digest: string; identity: ResourceIdentity; insets: Insets };
}
export interface PopupLayer extends DesignLayer {
	popup?: PopupBinding;
}
function same(a: ResourceIdentity, b: ResourceIdentity) {
	return a?.packageId === b.packageId && a.resourceId === b.resourceId && a.branch === b.branch;
}
function selected(index: ProjectIndex, packageId: string, reuse: DesignReuse) {
	const { query, selection } = reuse;
	if (
		!record(query) ||
		!record(selection) ||
		!record(selection.key) ||
		!record(selection.identity) ||
		query.targetPackageId !== packageId ||
		selection.key.projectId !== index.key.projectId ||
		selection.key.branch !== index.key.branch ||
		selection.key.digest !== index.key.digest
	)
		return;
	const choices = findReuse(index, query).filter((c) => same(selection.identity, c.identity));
	if (
		choices.length === 1 &&
		choices[0].usable &&
		!choices[0].identity.branch &&
		!/[\\/]/.test(choices[0].identity.packageId + choices[0].referenceId)
	)
		return choices[0];
}
const url = (candidate: Candidate) => `ui://${candidate.identity.packageId}${candidate.referenceId}`;
const names = ['background', 'slot1', 'slot2', 'slot3', 'claimButton', 'claimedMark'];
/** One explicit base-branch reward preset. Resolve only approved identities, never the first similar match. */
export function composePopup(
	layers: PopupLayer[],
	assets: PreparedAsset[],
	index: ProjectIndex,
): { request: AuthorRequest; blockers: Blocker[] } {
	const blockers: Blocker[] = [];
	const stop = () => ({ request: { component: '' }, blockers });
	const invalid = (target: string) =>
		blockers.push(
			blocker('invalid_popup', target, 'Confirm a complete, compatible role mapping and project-pixel geometry.'),
		);
	if (!array(layers) || !layers.every((l) => record(l)) || !array(assets) || !assets.every((a) => record(a))) {
		invalid('design');
		return stop();
	}
	const roots = layers.filter((l) => l.parentId === null);
	const root = roots[0];
	const binding = root?.popup;
	if (
		roots.length !== 1 ||
		!record(binding, [
			'packageId',
			'name',
			'resourceId',
			'exported',
			'childIds',
			'roles',
			'button',
			'images',
			'grid',
		]) ||
		!record(binding.roles, ['background', 'slots', 'claimButton', 'claimedMark']) ||
		(binding.grid !== undefined &&
			(!record(binding.grid, ['scope', 'ref', 'digest', 'identity', 'insets']) ||
				!record(binding.grid.identity))) ||
		(binding.childIds !== undefined && !record(binding.childIds, names)) ||
		!array(binding.roles.slots) ||
		binding.roles.slots.length !== 3 ||
		!array(binding.images) ||
		!binding.images.every((i) => record(i) && record(i.reuse)) ||
		!record(binding.button)
	) {
		invalid('popup');
		return stop();
	}
	const { popup: _, ...plain } = root;
	blockers.push(...checkDesignLayers(layers.map((l) => (l === root ? plain : l))));
	if (blockers.length) return stop();
	const { roles, packageId, name, resourceId, childIds, grid, images } = binding;
	const ids = [roles.background, ...roles.slots, roles.claimButton, roles.claimedMark];
	if (
		layers.length !== 7 ||
		new Set(ids).size !== 6 ||
		layers.some((l) => l !== root && (l.parentId !== root.id || !ids.includes(l.id)))
	) {
		invalid('roles');
		return stop();
	}
	const [bg, a, b, c, button, mark] = ids.map((id) => layers.find((l) => l.id === id)!);
	const [, , width, height] = root.bounds;
	if (
		index.key.branch ||
		!designId(name) ||
		root.asset ||
		root.bounds[0] ||
		root.bounds[1] ||
		!pixel(width) ||
		!pixel(height)
	)
		invalid(root.id);
	for (const layer of layers) {
		const [x, y, w, h] = layer.bounds;
		if (
			x < 0 ||
			y < 0 ||
			x + w > width ||
			y + h > height ||
			layer.confidence !== 1 ||
			(layer !== button && (layer.style || layer.text !== undefined))
		)
			invalid(layer.id);
	}
	const pkg = index.packages.find((p) => p.id === packageId);
	if (!pkg || /[\\/]/.test(pkg.name) || index.packages.filter((p) => p.name === pkg.name).length !== 1)
		invalid('package');
	const matches = index.resources.filter(
		(r) => r.identity.packageId === packageId && r.name === name && /^\/*$/.test(r.path),
	);
	const panel = matches.at(0);
	if (
		('exported' in binding && typeof binding.exported !== 'boolean') ||
		(panel && binding.exported !== undefined && binding.exported !== panel.exported) ||
		matches.length > 1 ||
		(!panel && pkg?.occupiedRootNames.includes(name)) ||
		panel?.identity.resourceId !== resourceId ||
		(panel &&
			(panel.kind !== 'component' ||
				/[\\/]/.test(packageId + panel.referenceId) ||
				panel.restrictions.length ||
				panel.size?.[0] !== width ||
				panel.size[1] !== height))
	)
		blockers.push(
			blocker(
				'intent_conflict',
				name,
				'Select the exact compatible root or a vacant path.',
				matches.map((m) => m.identity.resourceId),
			),
		);
	const existing = panel && index.components.find((s) => same(s.identity, panel.identity));
	if (panel && (!existing || existing.extensionType)) invalid(name);
	const controllers = existing?.controllers.filter((c) => c.name === 'rewardState') ?? [];
	const state = controllers[0];
	if (state) {
		const { pages, homePageType, homePage } = state;
		// The published home policy, not the editor selection, determines the initial page.
		const home =
			homePageType === 'default'
				? pages[0]
				: homePageType === 'specific'
					? pages.find((p) => p.id === homePage)
					: undefined;
		if (
			controllers.length !== 1 ||
			pages.length !== 3 ||
			pages.some((p) => !p.id) ||
			new Set(pages.map((p) => p.id)).size !== 3 ||
			!['Locked', 'Claimable', 'Claimed'].every((name) => pages.some((p) => p.name === name)) ||
			home?.name !== 'Locked'
		)
			blockers.push(
				blocker(
					'intent_conflict',
					'rewardState',
					'Confirm exactly Locked, Claimable and Claimed, with Locked as the published home page.',
				),
			);
	}
	const claim = selected(index, packageId, binding.button);
	const title =
		claim &&
		index.components
			.find((s) => same(s.identity, claim.identity))
			?.children.find((child) => child.name === 'title');
	const color = button.style?.color;
	if (
		!claim ||
		claim.kind !== 'component' ||
		claim.buttonMode !== ButtonMode.Common ||
		!claim.capabilities.includes('title') ||
		!claim.capabilities.includes('titleColor') ||
		!title?.unrestrictedDisplay ||
		existing?.children.some((child) => child.name === 'claimButton' && !child.unrestrictedDisplay) ||
		claim.size?.[0] !== button.bounds[2] ||
		claim.size[1] !== button.bounds[3] ||
		button.asset ||
		typeof color !== 'string' ||
		!/^#[a-f0-9]{6}$/i.test(color) ||
		Object.keys(button.style!).length !== 1
	)
		invalid(button.id);
	const pixels: { identity: ResourceIdentity; asset: PreparedAsset }[] = [];
	function image(layer: DesignLayer) {
		const matches = assets.filter((asset) => asset.ref === layer.asset),
			bindings = images.filter((i) => i.ref === layer.asset);
		const asset = matches[0],
			choice = bindings[0];
		const candidate = choice && selected(index, packageId, choice.reuse);
		if (
			!layer.asset ||
			matches.length !== 1 ||
			bindings.length !== 1 ||
			asset.source !== 'project' ||
			asset.digest !== choice.digest ||
			!/^[a-f0-9]{64}$/.test(asset.digest) ||
			!candidate ||
			candidate.kind !== 'image' ||
			candidate.size?.[0] !== asset.width ||
			candidate.size[1] !== asset.height ||
			(layer !== bg && (asset.width !== layer.bounds[2] || asset.height !== layer.bounds[3]))
		) {
			invalid(layer.id);
			return;
		}
		const prior = pixels.find((p) => same(p.identity, candidate.identity))?.asset;
		if (prior && (prior.digest !== asset.digest || prior.width !== asset.width || prior.height !== asset.height)) {
			invalid(layer.id);
			return;
		}
		pixels.push({ identity: candidate.identity, asset });
		return candidate;
	}
	const [background, first, second, third, marker] = [bg, a, b, c, mark].map(image);
	const gap = b.bounds[0] - a.bounds[0] - a.bounds[2];
	if (
		!first ||
		!second ||
		!third ||
		!same(first.identity, second.identity) ||
		!same(first.identity, third.identity) ||
		gap < 0 ||
		c.bounds[0] - b.bounds[0] !== gap + a.bounds[2] ||
		a.bounds[0] !== width - c.bounds[0] - c.bounds[2] ||
		b.bounds[1] !== a.bounds[1] ||
		c.bounds[1] !== a.bounds[1]
	)
		invalid('slots');
	if (bg.bounds.some((n, i) => n !== root.bounds[i])) invalid(bg.id);
	if (!grid || grid.scope !== 'resource')
		blockers.push(
			blocker(
				'shared_scope',
				bg.id,
				'Audit impact and approve this exact resource grid, or choose an isolated image.',
				background ? [url(background)] : [],
			),
		);
	else if (
		!background ||
		grid.ref !== bg.asset ||
		grid.digest !== assets.find((i) => i.ref === grid.ref)?.digest ||
		!same(grid.identity, background.identity)
	)
		invalid(bg.id);
	else
		try {
			scale9(background.size!, grid.insets, ['center']);
		} catch {
			invalid(bg.id);
		}
	const children = existing?.children ?? [];
	const ordered = children.filter((child) => names.includes(child.name));
	if (children.length || childIds) {
		const resources = [background, first, second, third, claim, marker];
		if (
			!childIds ||
			names.some((n, i) => {
				const matches = children.filter((child) => child.name === n),
					node = matches[0],
					resource = resources[i];
				return (
					matches.length !== 1 ||
					ordered[i] !== node ||
					!node.id ||
					children.filter((child) => child.id === node.id).length !== 1 ||
					node.id !== childIds[n] ||
					(resource &&
						(node.kind !== resource.kind ||
							node.packageId !== resource.identity.packageId ||
							node.resourceId !== resource.referenceId))
				);
			})
		)
			invalid('childIds');
	}
	if (blockers.length || !pkg || !grid || !background || !first || !claim || !marker || typeof color !== 'string')
		return stop();
	const position = ([x, y]: DesignLayer['bounds']) => ({ x, y });
	const page = (title: string, enabled: boolean, claimed = false) => ({
		'@claimButton.title': title,
		'@claimButton.titleColor': color,
		'@claimButton.grayed': !enabled,
		'@claimButton.touchable': enabled,
		'@claimedMark.visible': claimed,
	});
	const tween = { target: 'self', duration: '0.4s', ease: 'QuadOut' };
	return {
		blockers,
		request: {
			component: panel ? `ui://${packageId}${panel.referenceId}` : `${pkg.name}/${name}`,
			...(!panel && {
				create: {
					size: [width, height],
					...(binding.exported !== undefined && { exported: binding.exported }),
				},
			}),
			children: [
				{ name: 'background', kind: 'image', resource: url(background), initial: { size: { width, height } } },
				{
					name: 'slot',
					kind: 'image',
					resource: url(first),
					repeat: 3,
					layout: { axis: 'row', mode: 'responsive', anchor: 'center', gap, crossOffset: a.bounds[1] },
				},
				{
					name: 'claimButton',
					kind: 'component',
					resource: url(claim),
					initial: { position: position(button.bounds) },
				},
				{
					name: 'claimedMark',
					kind: 'image',
					resource: url(marker),
					initial: { position: position(mark.bounds) },
				},
			],
			patch: [
				{
					kind: 'scale9',
					scope: 'resource',
					target: url(background),
					insets: [...grid.insets],
					tiles: ['center'],
				},
			],
			states: {
				rewardState: {
					Locked: page('未达成', false),
					Claimable: page(button.text ?? '领取奖励', true),
					Claimed: page('已领取', false, true),
				},
			},
			transitions: {
				intro: { ...tween, alpha: [0, 1], offsetY: [24, 0] },
				outro: { ...tween, alpha: [1, 0], offsetY: [0, 24] },
			},
		},
	};
}
