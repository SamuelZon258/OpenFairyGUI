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

export type Layout = {
	axis: 'row' | 'column';
	anchor: 'start' | 'center' | 'end';
	gap: number;
} & ({ mode: 'fixed' } | { mode: 'responsive' });

export interface Child {
	/** Declares @name throughout this batch, including forward references. */
	name: string;
	kind: UamDisplayNode['kind'];
	/** Package/path, ui:// URL, or @name of a unique child using a compatible resource. */
	resource?: string;
	/** Positive integer, at most 1000 expanded children across the request. */
	repeat?: number;
	layout?: Layout;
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
			insets: [number, number, number, number];
			tiles: string[];
	  };

/** Controller → page → node.property → value. */
export type States = Record<string, Record<string, Record<string, string | boolean | number>>>;
export type Transitions = Record<
	string,
	{ target: string; duration: string; ease: string; alpha?: [number, number]; offsetY?: [number, number] }
>;

export interface AuthorRequest {
	/** Package/path or ui:// URL. Creation requires a named path in an existing package. */
	component: string;
	create?: { size: [number, number] };
	mode?: 'plan' | 'draft' | 'preview' | 'save' | 'publish';
	children?: Child[];
	patch?: Patch[];
	states?: States;
	transitions?: Transitions;
}
