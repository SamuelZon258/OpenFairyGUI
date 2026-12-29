export interface PreviewSpec {
	component: string;
	pages: Record<string, string>[];
	viewports: [number, number][];
	transition?: string;
	frames: number[];
}

export interface PreviewInput {
	/** Source candidate identity. Not the digest of the temporary Web conversion. */
	readonly digest: string;
	readonly manifestDigest: string;
	/** Flat local .fui packages in dependency order and PNG atlases. */
	readonly assets: readonly { readonly name: string; readonly bytes: Uint8Array }[];
}

export interface PreviewNode {
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	alpha: number;
	visible: boolean;
	touchable: boolean;
	grayed: boolean;
	title?: string;
	text?: string;
}

export interface FrameEvidence {
	mode: 'web-simulation';
	digest: string;
	manifestDigest: string;
	runtime: { laya: string; scripts: string[]; fairyGUI: string; font: string; chromium: string; pixelRatio: 1 };
	component: string;
	viewport: [number, number];
	page: Record<string, string>;
	transition?: string;
	frame: number;
	nodes: PreviewNode[];
	png: string;
	pngDigest: string;
	click: { target: string; x: number; y: number; trusted: boolean; receivers: string[]; count: number };
}
