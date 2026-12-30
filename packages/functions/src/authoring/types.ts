import type { UamDisplayNode, UamDisplayNodePropsUpdate, UamTransactionOperation } from '@openfairygui/core/uam';

export interface Blocker {
	code: string;
	target: string;
	candidates: string[];
	next: string;
}

export interface EditPlan {
	operations: UamTransactionOperation[];
	blockers: Blocker[];
	affected: string[];
	warnings: string[];
}

/** Initial placement along one axis; responsive adds a native parent relation. Replay preserves manual positions. */
export type Layout = {
	axis: 'row' | 'column';
	anchor: 'start' | 'center' | 'end';
	gap: number;
	/** Top edge for rows or left edge for columns; applied on creation only. */
	crossOffset?: number;
} & ({ mode: 'fixed' } | { mode: 'responsive' });

export interface Child {
	/** Declares @name throughout this batch, including forward references. */
	name: string;
	kind: UamDisplayNode['kind'];
	/** Package/path, ui:// URL, or @name of a unique child using a compatible resource. */
	resource?: string;
	/** Positive integer; repeat > 1 declares @name1…@nameN, never an aggregate @name. At most 1000 total. */
	repeat?: number;
	/** Uses the referenced resource dimensions, not a guessed size. */
	layout?: Layout;
	/** Initial top-left geometry for resource-backed nodes, never applied to matched children. Exclusive with layout. */
	initial?: { position?: { x: number; y: number }; size?: { width: number; height: number } };
}

/** Node targets are scoped names, #id or @batchAlias. Insert before a sibling; replace an existing node. */
export type Patch =
	| {
			kind: 'set';
			target: string;
			props: Pick<
				UamDisplayNodePropsUpdate,
				'position' | 'size' | 'visible' | 'touchable' | 'grayed' | 'alpha' | 'rotation' | 'text' | 'color'
			>;
	  }
	| { kind: 'insert'; target: string; child: Child }
	| { kind: 'replace'; target: string; child: Child }
	/** Zero-based position within the same parent. */
	| { kind: 'reorder'; target: string; toIndex: number }
	| { kind: 'delete'; target: string }
	/** Target an image resource, not a node. Explicit scope is intent, not host authority. */
	| {
			kind: 'scale9';
			target: string;
			scope?: 'instance' | 'resource';
			/** Left, top, right, bottom in pixels. */
			insets: [number, number, number, number];
			tiles: string[];
	  };

/** Controller → page → node.property. Supports title/text, Button titleColor, look fields and display visibility. */
export type States = Record<string, Record<string, Record<string, string | boolean | number>>>;
/** Positive decimal seconds, built-in easing. Only self supports relative Y; alpha also accepts a local node. */
export type Transitions = Record<
	string,
	{ target: string; duration: string; ease: string; alpha?: [number, number]; offsetY?: [number, number] }
>;

export interface AuthorRequest {
	/** Package/path or ui:// URL. Creation requires a named path in an existing package. */
	component: string;
	create?: { size: [number, number]; exported?: boolean };
	mode?: 'plan' | 'draft' | 'preview' | 'save' | 'publish';
	children?: Child[];
	patch?: Patch[];
	states?: States;
	transitions?: Transitions;
}

// The public compilers accept data, never accessors, sparse tuples or inherited descriptions.
export function record(value: unknown, keys?: string[]): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Reflect.ownKeys(value).every((key) => {
		const field = Object.getOwnPropertyDescriptor(value, key)!;
		return typeof key === 'string' && (!keys || keys.includes(key)) && field.enumerable && 'value' in field;
	});
}

export function array(value: unknown): value is unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
	const keys = Reflect.ownKeys(value);
	return (
		keys.length === value.length + 1 &&
		keys.every(
			(key, index) =>
				key === 'length' || (key === String(index) && 'value' in Object.getOwnPropertyDescriptor(value, key)!),
		)
	);
}

/** XML 1.0 Char, matched by code point so valid pairs pass and lone surrogates do not. */
export function xmlString(value: unknown): value is string {
	return typeof value === 'string' && !/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value);
}

export function name(value: unknown): value is string {
	return xmlString(value) && value.trim().length > 0;
}

/** Controller and transition names are individual XML attributes. Never resolve a normalized alias. */
export function stableBehaviorName(value: string, existing: { name: string }[] = []): boolean {
	const reopened = (text: string) => text.replace(/\r\n?/g, '\n').trim();
	return (
		name(value) &&
		reopened(value) === value &&
		!existing.some((item) => item.name !== value && reopened(item.name) === value)
	);
}

export function tuple(value: unknown, length: number): value is number[] {
	return array(value) && value.length === length && value.every(Number.isFinite);
}

/** Look values and transition endpoints must survive the project writer's two-decimal formatting. */
export function projectDecimal(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && Number(value.toFixed(2)) === value;
}
