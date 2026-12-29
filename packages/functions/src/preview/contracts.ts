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

/** Four stage-space corners in local winding order. */
export type PreviewQuad = [[number, number], [number, number], [number, number], [number, number]];

export interface PreviewRegion {
	quad: PreviewQuad;
	clips: PreviewQuad[];
	masked: boolean;
}

export interface PreviewNode extends PreviewRegion {
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	order: number;
	/** Typeset pixels and allocation in the same local text-field coordinates. */
	measurement?: {
		textWidth: number;
		textHeight: number;
		width: number;
		height: number;
		overflow: string;
		/** Only nested button text has its own region; direct text uses the node's. */
		label?: PreviewRegion;
	};
	alpha: number;
	visible: boolean;
	touchable: boolean;
	grayed: boolean;
	title?: string;
	text?: string;
}

export interface FrameEvidence {
	/** Fresh trusted collection session. Mandatory for a bound authoring preview. */
	captureId?: string;
	mode: 'web-simulation' | 'unity-target';
	digest: string;
	manifestDigest: string;
	runtime:
		| { unity: string; probe: string; fairyGUI: string; font: string; pixelRatio: 1 }
		| { laya: string; scripts: string[]; fairyGUI: string; font: string; chromium: string; pixelRatio: 1 };
	component: string;
	viewport: [number, number];
	page: Record<string, string>;
	transition?: string;
	frame: number;
	/** Panel displacement relative to its host placement before playback. */
	offsetX: number;
	offsetY: number;
	nodes: PreviewNode[];
	png: string;
	pngDigest: string;
	click: { target: string; x: number; y: number; trusted: boolean; receivers: string[]; count: number };
}
