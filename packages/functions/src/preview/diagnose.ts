import type { FrameEvidence, PreviewNode, PreviewQuad, PreviewRegion } from './contracts.js';

export interface LayoutPolicy {
	/** Node names allowed to extend beyond a clipping region. Never exempts input. */
	allowedClips: string[];
	/** Explicitly required clicks; an omitted selector applies to every page/frame. */
	targets: { node: string; page?: Record<string, string>; frame?: number }[];
}

export interface LayoutIssue extends Pick<FrameEvidence, 'page' | 'frame' | 'viewport'> {
	code: 'clipped' | 'text_truncated' | 'text_overflow' | 'hit_blocked' | 'hit_unverified' | 'occlusion_unknown';
	node: string;
	observed: unknown;
	expected: unknown;
	severity: 'warning' | 'error';
}

type Point = PreviewQuad[number];
function area(points: Point[]) {
	return (
		points.reduce((sum, [x, y], i) => {
			const [u, v] = points[(i + 1) % points.length];
			return sum + x * v - y * u;
		}, 0) / 2
	);
}

// Intersect convex transformed rectangles without mistaking their axis-aligned bounds for visible pixels.
function intersect(subject: Point[], clip: Point[]): Point[] {
	const sign = Math.sign(area(clip));
	if (!sign) return [];
	let result = subject;
	for (let i = 0; i < clip.length && result.length; i++) {
		const [x, y] = clip[i],
			[u, v] = clip[(i + 1) % clip.length];
		const side = ([a, b]: Point) => sign * ((u - x) * (b - y) - (v - y) * (a - x));
		const input = result;
		result = [];
		let prev = input[input.length - 1];
		for (const next of input) {
			const a = side(prev),
				b = side(next);
			const wasInside = a >= 0,
				isInside = b >= 0;
			if (wasInside !== isInside) {
				const t = a / (a - b);
				result.push([prev[0] + t * (next[0] - prev[0]), prev[1] + t * (next[1] - prev[1])]);
			}
			if (isInside) result.push(next);
			prev = next;
		}
	}
	return result;
}

/** Intersect measured stage-space regions, including each region's own clip chain. */
export function visiblePolygon([width, height]: [number, number], ...regions: Pick<PreviewRegion, 'quad' | 'clips'>[]) {
	let polygon: Point[] = [
		[0, 0],
		[width, 0],
		[width, height],
		[0, height],
	];
	for (const { quad, clips } of regions) {
		polygon = clips.reduce<Point[]>(intersect, intersect(polygon, quad));
		if (!(area(polygon) > 0)) return [];
	}
	return polygon;
}

/** A nonempty nested title must have positive local metrics and four distinct convex corners. */
export function measuredLabel(measurement: PreviewNode['measurement']) {
	if (!measurement?.label) return;
	const { width, height, textWidth, textHeight, label } = measurement;
	if (![width, height, textWidth, textHeight].every((n) => Number.isFinite(n) && n > 0)) return;
	const { quad } = label;
	const sign = Math.sign(area(quad));
	if (quad.length === 4 && quad.every((point, i) => sign * area([point, quad[(i + 1) % 4], quad[(i + 2) % 4]]) > 0))
		return label;
}

/** A transparent intro still requires measured label geometry, but not visible text pixels. */
export function hasMeasuredLabel(viewport: FrameEvidence['viewport'], panel: PreviewNode, button: PreviewNode) {
	const label = measuredLabel(button.measurement);
	return (
		!!label &&
		button.visible &&
		button.alpha > 0 &&
		(panel.alpha === 0 || visiblePolygon(viewport, panel, button, label).length > 0)
	);
}

export function diagnoseFrames(frames: FrameEvidence[], policy: LayoutPolicy): LayoutIssue[] {
	const issues: LayoutIssue[] = [];
	for (const { page, frame, viewport, nodes, click } of frames) {
		function report(
			node: string,
			code: LayoutIssue['code'],
			severity: LayoutIssue['severity'],
			observed: unknown,
			expected: unknown,
		) {
			issues.push({ node, code, severity, page, frame, viewport, observed, expected });
		}
		function visibleRegion(name: string, { quad, clips, masked }: PreviewRegion, part: 'node' | 'label') {
			const region = visiblePolygon(viewport, { quad, clips });
			const visible = Math.abs(area(region)),
				full = Math.abs(area(quad));
			if (visible + 0.001 < full && !policy.allowedClips.includes(name))
				report(name, 'clipped', 'warning', part === 'label' ? { part, area: visible } : { area: visible }, {
					area: full,
				});
			if (!visible) return;
			if (masked)
				report(
					name,
					'occlusion_unknown',
					'warning',
					part === 'label' ? { part, mask: true } : 'mask',
					'verified visible region',
				);
			return region;
		}
		const regions = new Map<string, Point[]>();
		for (const node of nodes) {
			if (!nodes[0].visible || !nodes[0].alpha || !node.visible || !node.alpha) continue;
			const { name, measurement } = node;
			const region = visibleRegion(name, node, 'node');
			if (region) regions.set(name, region);
			if (measurement && (measurement.label ? visibleRegion(name, measurement.label, 'label') : region)) {
				const { width, height, textWidth, textHeight, overflow } = measurement;
				if ((textWidth > width || textHeight > height) && overflow !== 'shrink' && overflow !== 'scroll') {
					const truncated = overflow === 'hidden' || overflow === 'ellipsis';
					report(
						name,
						truncated ? 'text_truncated' : 'text_overflow',
						truncated ? 'error' : 'warning',
						{ textWidth, textHeight, overflow },
						{ width, height },
					);
				}
			}
		}
		for (const target of policy.targets) {
			if (
				(target.frame !== undefined && target.frame !== frame) ||
				Object.entries(target.page ?? {}).some(([key, value]) => page[key] !== value)
			)
				continue;
			const name = target.node;
			const node = nodes.find((item) => item.name === name);
			const expected = { target: name, trusted: true, count: 1, receivers: [name] };
			if (!node || click.target !== name || !click.trusted) {
				report(name, 'hit_unverified', 'error', click, expected);
				continue;
			}
			if (click.count !== 1 || click.receivers.length !== 1 || click.receivers[0] !== name) {
				report(name, 'hit_blocked', 'error', click, expected);
				continue;
			}
			const region = regions.get(name);
			if (!region) continue;
			for (const other of nodes.slice(1)) {
				const above = regions.get(other.name);
				if (
					above &&
					other.touchable &&
					other.order > node.order &&
					Math.abs(area(intersect(region, above))) > 0.001
				)
					report(name, 'occlusion_unknown', 'warning', { overlap: other.name }, 'verified visible region');
			}
		}
	}
	return issues;
}
