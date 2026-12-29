import type {
	AssetInventory,
	AssetOffer,
	Blocker,
	DesignInput,
	DesignLayer,
	DesignPermission,
	DesignReuse,
	PreparedAsset,
} from '@openfairygui/functions';
import type { AuthoringIndexHost } from '../services/authoring-index.js';
export type { DesignInput, DesignLayer, DesignPermission, PreparedAsset, AssetOffer };

export interface DesignVersion {
	version: string;
	/** SHA-256 of the approved source, not the project inventory or a URL. */
	digest: string;
}
export interface DesignManifest extends DesignVersion, AssetInventory {
	unit: string;
	/** Public identifiers for effects the adapter cannot represent. */
	effects: string[];
	access: DesignPermission[];
	component?: DesignReuse;
}
export interface DesignGrant extends DesignVersion {
	permissions: readonly DesignPermission[];
	/** Check again inside the adapter before any deferred external action. */
	current(): boolean;
}
export interface DesignProvider {
	/** Local read-only probe. Never charge, contact a service or send content here. */
	inspect(input: DesignInput): Promise<DesignVersion>;
	/** Decode only the pinned source. Report unavailable or expired content by rejecting. */
	read(input: DesignInput, grant: DesignGrant): Promise<DesignLayer[]>;
	/** Confined acquisition and decode, never a write to the project. */
	acquire?(
		offer: AssetOffer,
		grant: DesignGrant,
	): Promise<{ version: string; pixels: Uint8Array; width: number; height: number }>;
}
export interface DesignSource {
	input: DesignInput;
	manifest: DesignManifest;
	provider?: DesignProvider;
	project?: { projectPath: string; host: AuthoringIndexHost };
}
export interface DesignHost {
	sources: ReadonlyMap<string, DesignSource>;
}
export interface DesignResult {
	status: 'prepared' | 'blocked';
	layers: DesignLayer[];
	assets: PreparedAsset[];
	blockers: Blocker[];
}
