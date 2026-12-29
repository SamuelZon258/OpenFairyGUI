import { RelationType } from '@openfairygui/core';
import type { UamDisplayNode, UamPoint, UamSize } from '@openfairygui/core/uam';
import { blocker } from './resolve.js';
import type { Child, EditPlan } from './types.js';

const row = { start: RelationType.Left_Left, center: RelationType.Center_Center, end: RelationType.Right_Right };
const column = { start: RelationType.Top_Top, center: RelationType.Middle_Middle, end: RelationType.Bottom_Bottom };

export function pixel(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

/** A declaration places new nodes only. An existing native constraint must already match. */
export function placeChildren(
	plan: EditPlan,
	parent: UamSize,
	child: Child,
	nodes: UamDisplayNode[],
	existing: boolean,
	inheritedAnchor?: UamPoint,
) {
	const { layout } = child;
	if (!layout) return;
	const horizontal = layout.axis === 'row';
	const dimension = horizontal ? 'width' : 'height';
	const type = (horizontal ? row : column)[layout.anchor];
	const responsive = layout.mode === 'responsive';
	const unsupported = () =>
		plan.blockers.push(
			blocker(
				'unsupported_layout',
				child.name,
				'Use fixed resource dimensions and integer pixel positions after applying any inherited anchor pivot.',
			),
		);
	if (!pixel(layout.gap) || !pixel(parent[dimension]) || parent[dimension] <= 0) return unsupported();
	if (existing) {
		for (const node of nodes) {
			const relation = node.relations[0];
			if (
				(responsive
					? node.relations.length !== 1 ||
						relation?.targetNodeId !== '' ||
						relation.type !== type ||
						relation.usePercent
					: node.relations.length !== 0) ||
				node.gears.some((g) => g.kind === 'xy' || g.kind === 'size') ||
				('group' in node && node.group)
			)
				return plan.blockers.push(
					blocker('intent_conflict', node.name, 'Existing layout constraints differ. Edit them explicitly.'),
				);
		}
		plan.warnings.push(`${child.name}: layout is creation-only; kept existing positions.`);
		return;
	}
	const length = nodes[0]!.size[dimension];
	if (!pixel(length) || length <= 0 || !['image', 'movieClip', 'component'].includes(child.kind))
		return unsupported();
	const remaining = parent[dimension] - (length * nodes.length + layout.gap * (nodes.length - 1));
	const origin = layout.anchor === 'center' ? remaining / 2 : layout.anchor === 'end' ? remaining : 0;
	for (const [index, node] of nodes.entries()) {
		const offset = origin + index * (length + layout.gap);
		// With no instance pivot override, Unity retains the component's pivot. XY is then
		// the anchor position, not the requested top-left edge, including on the cross axis.
		const x = (horizontal ? offset : 0) + node.size.width * (inheritedAnchor?.x ?? 0);
		const y = (horizontal ? 0 : offset) + node.size.height * (inheritedAnchor?.y ?? 0);
		if (!pixel(x) || !pixel(y)) return unsupported();
		node.position = { x, y };
		if (responsive) node.relations.push({ targetNodeId: '', type, usePercent: false });
	}
}
