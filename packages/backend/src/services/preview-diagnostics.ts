import { diagnoseFrames, type FrameEvidence, type PreviewNode } from '@openfairygui/functions/node';
import type { PreviewIndex } from '../runtime/authoring.js';
import { hash } from './authoring-storage.js';
import { ensure } from './commit-storage.js';

type Issue = PreviewIndex['issues'][number];
export class PreviewLimit extends Error {}

function selector(value: string) {
	ensure(typeof value === 'string');
	return value !== 'self' && /^[\p{L}\p{N}_#-]{1,64}$/u.test(value) ? value : `sha256:${hash(value)}`;
}
function summary(value: unknown) {
	if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
	if (value === undefined) return 'missing';
	ensure(typeof value === 'string');
	return `sha256:${hash(value)}`;
}

/** Never spread a runtime object or arbitrary T2 observed/expected data across the public boundary. */
export function indexFrame(index: PreviewIndex, item: FrameEvidence, id: string, page: number) {
	const { viewport, frame, pngDigest, nodes, click } = item;
	const image = index.images.length;
	index.images.push({
		id,
		page,
		viewport,
		frame,
		pngDigest,
		nodes: nodes.map(({ name, x, y, width, height, visible, alpha, touchable, grayed }, i) => ({
			selector: i ? selector(name) : 'self',
			bounds: [x, y, width, height],
			visible,
			alpha,
			touchable,
			grayed,
		})),
	});
	function add(issue: Issue) {
		if (index.issues.length >= 256) throw new PreviewLimit();
		index.issues.push(issue);
	}
	const missing = new Set<string>();
	function lookup(name: string) {
		const node = nodes.find((n) => n.name === name);
		if (!node && !missing.has(name)) {
			missing.add(name);
			add({
				image,
				node: 0,
				code: 'state_mismatch',
				severity: 'error',
				reason: 'missing_node',
				expected: selector(name),
				observed: false,
			});
		}
		return node;
	}
	function mismatch(node: PreviewNode, reason: string, observed: unknown, expected: unknown) {
		if (observed === expected) return;
		add({
			image,
			node: nodes.indexOf(node),
			reason,
			code: reason === 'visible_pixels' ? 'pixel_mismatch' : 'state_mismatch',
			severity: 'error',
			observed: summary(observed),
			expected: summary(expected),
		});
	}
	function layout(allowedClips: string[], target: string, count: 0 | 1) {
		const position = nodes.findIndex((n) => n.name === target);
		const trusted = click.trusted === true && click.target === target;
		const issues = diagnoseFrames([item], {
			allowedClips,
			targets: position >= 0 && trusted && count ? [{ node: target }] : [],
		});
		if (position >= 0 && !trusted)
			add({
				image,
				node: position,
				severity: 'error',
				code: 'hit_unverified',
				reason: click.trusted ? 'click_target' : 'trusted_input',
				observed: click.trusted ? selector(click.target) : false,
				expected: click.trusted ? selector(target) : true,
				receivers: click.receivers.map(selector),
			});
		else if (position >= 0 && !count && (click.count !== 0 || click.receivers.includes(target)))
			add({
				image,
				node: position,
				severity: 'error',
				code: 'hit_blocked',
				reason: 'click',
				observed: click.count,
				expected: 0,
				receivers: click.receivers.map(selector),
			});
		if (position >= 0) {
			const node = nodes[position];
			for (const axis of ['x', 'y'] as const) {
				const center = node[axis] + (axis === 'x' ? node.width : node.height) / 2;
				if (Math.abs(click[axis] - center) >= 1)
					add({
						image,
						node: position,
						severity: 'error',
						code: 'hit_unverified',
						reason: `click_center_${axis}`,
						observed: click[axis],
						expected: center,
						receivers: click.receivers.map(selector),
					});
			}
		}
		for (const { code, severity, node, observed, expected } of issues) {
			const position = nodes.findIndex((n) => n.name === node);
			ensure(position >= 0);
			const measurement = nodes[position].measurement;
			const issue: Issue = { image, node: position, code, severity, reason: code };
			if (code === 'hit_blocked' || code === 'hit_unverified') {
				issue.reason = 'click';
				issue.observed = click.count;
				issue.expected = count;
				issue.receivers = click.receivers.map(selector);
			} else if (code === 'text_truncated' || code === 'text_overflow') {
				ensure(measurement);
				issue.part = measurement.label ? 'label' : 'node';
				issue.reason = selector(measurement.overflow);
				issue.measured = [measurement.textWidth, measurement.textHeight];
				issue.allocated = [measurement.width, measurement.height];
			} else if (
				code === 'occlusion_unknown' &&
				observed &&
				typeof observed === 'object' &&
				'overlap' in observed &&
				typeof observed.overlap === 'string'
			) {
				issue.reason = 'overlap';
				issue.overlap = selector(observed.overlap);
			} else {
				issue.part =
					observed && typeof observed === 'object' && 'part' in observed && observed.part === 'label'
						? 'label'
						: 'node';
				issue.reason = code === 'clipped' ? 'visible_area' : 'mask';
				if (code === 'clipped') {
					ensure(
						observed &&
							typeof observed === 'object' &&
							'area' in observed &&
							expected &&
							typeof expected === 'object' &&
							'area' in expected,
					);
					issue.observed = summary(observed.area);
					issue.expected = summary(expected.area);
				}
			}
			add(issue);
		}
	}
	return { lookup, mismatch, layout };
}
