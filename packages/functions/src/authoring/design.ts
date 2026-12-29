import { array, record, tuple, xmlString, type Blocker } from './types.js';

export type DesignInput =
	| { kind: 'intent'; sourceId: string }
	| { kind: 'component'; sourceId: string }
	| { kind: 'screenshot'; sourceId: string }
	| { kind: 'lanhu'; sourceId: string }
	| { kind: 'psd'; sourceId: string };

export interface DesignLayer {
	id: string;
	parentId: string | null;
	/** Project pixels, x/y/width/height. */
	bounds: [number, number, number, number];
	text?: string;
	style?: Record<string, string | number>;
	asset?: string;
	confidence: number;
	version: string;
}

export type DesignPermission = 'cost' | 'upload' | 'network' | 'generate' | 'placeholder';
export function designId(value: unknown): value is string {
	return typeof value === 'string' && /^[\p{L}\p{N}_-]{1,96}$/u.test(value);
}
export function designQuestion(code: string, target: string, next: string): Blocker {
	return { code, target, next, candidates: [] };
}
export function designApprovals(access: DesignPermission[], permissions: readonly DesignPermission[], target: string) {
	const blockers: Blocker[] = [];
	for (const item of new Set(access)) {
		if (!['cost', 'upload', 'network', 'generate', 'placeholder'].includes(item))
			blockers.push(designQuestion('access_unknown', target, 'Declare exact access requirements.'));
		else if (!permissions.includes(item))
			blockers.push(
				designQuestion(
					`${item}_approval`,
					target,
					`Confirm ${item} scope with the host or supply local input.`,
				),
			);
	}
	return blockers;
}

// Only public display text, not provider metadata, locators or credentials.
function display(value: unknown): value is string {
	return (
		xmlString(value) &&
		value.length <= 4096 &&
		!/(?:\\|\/\/|(?:^|\s)\/|\.\.\/|[a-z]:\/|(?:bearer|basic)\s+|(?:token|secret|password|key)\s*[:=])/i.test(value)
	);
}
export function designFont(value: unknown): value is string {
	return display(value) && value.length <= 128 && value.trim() !== '' && !/[\p{C}:/\\?=]/u.test(value);
}
function supportedStyle(style: DesignLayer['style']) {
	if (!record(style, ['font', 'fontSize', 'color'])) return false;
	return (
		(style.font === undefined || designFont(style.font)) &&
		(style.fontSize === undefined || (Number.isSafeInteger(style.fontSize) && Number(style.fontSize) > 0)) &&
		(style.color === undefined ||
			(typeof style.color === 'string' && /^#[a-f\d]{6}([a-f\d]{2})?$/i.test(style.color)))
	);
}

/** Provider adapters must convert units explicitly and list unrepresented effects before reading layers. */
export function checkDesignLayers(layers: DesignLayer[], version?: string): Blocker[] {
	const invalid = () =>
		designQuestion(
			'invalid_layers',
			'design',
			'Supply a nonempty, acyclic tree or forest with unique IDs and project-pixel rectangles.',
		);
	if (!array(layers) || !layers.length || layers.length > 2048) return [invalid()];
	const parents = new Map<string, string | null>();
	const blockers: Blocker[] = [];
	for (const layer of layers) {
		if (
			!record(layer, ['id', 'parentId', 'bounds', 'text', 'style', 'asset', 'confidence', 'version']) ||
			!designId(layer.id) ||
			(layer.parentId !== null && !designId(layer.parentId)) ||
			!tuple(layer.bounds, 4) ||
			!layer.bounds.every(Number.isSafeInteger) ||
			layer.bounds[2] <= 0 ||
			layer.bounds[3] <= 0 ||
			!Number.isFinite(layer.confidence) ||
			layer.confidence < 0 ||
			layer.confidence > 1 ||
			(layer.text !== undefined && !display(layer.text)) ||
			(layer.asset !== undefined && !designId(layer.asset))
		)
			continue;
		parents.set(layer.id, layer.parentId);
		version ??= layer.version;
		if (!designId(layer.version) || layer.version !== version)
			blockers.push(
				designQuestion('stale_design', layer.id, 'Refresh the design and approve its current version.'),
			);
		if (layer.style !== undefined && !supportedStyle(layer.style))
			blockers.push(
				designQuestion('unsupported_effect', layer.id, 'Resolve the unsupported text style or effect.'),
			);
	}
	// A skipped record or duplicate ID leaves an incomplete graph. Keep the independent diagnostics only.
	if (parents.size !== layers.length) return [...blockers, invalid()];
	const done = new Set<string>();
	for (const id of parents.keys()) {
		const path = new Set<string>();
		let node: string | null = id;
		while (node !== null && !done.has(node)) {
			if (path.has(node) || !parents.has(node)) return [...blockers, invalid()];
			path.add(node);
			node = parents.get(node)!;
		}
		for (const item of path) done.add(item);
	}
	return blockers;
}
