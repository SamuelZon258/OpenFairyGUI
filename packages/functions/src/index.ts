export { planResourceMove, type MoveRequest, type MovePlan } from './resource-move.js';
export { inspect, type InspectReport, type InspectCategoryReport } from './inspect.js';
export {
	validateProject,
	type ValidateProjectOptions,
} from './validate.js';
export { prune, type PruneOptions } from './prune.js';
export { rename, type RenameOptions } from './rename.js';
export { atlas, type AtlasOptions } from './atlas.js';
export {
	publishCodeGeneration,
	AUTO_GENERATED_CODE_MARK,
	type PublishCodeGenerationOptions,
	type ResolvedPackageCodegenPlan,
	resolvePackageCodegenPlan,
	buildCodegenClasses,
	type CodegenClass,
	type CodegenMember,
	type CodegenReferencedComponent,
	encodeText,
	decodeText,
} from './codegen.js';

export type {
	CodeWriter,
	ICodeWriterConfig,
	MaybePromise,
	LoadedPlugin,
	Plugin,
	PluginManifest,
	PluginModule,
} from './plugins/types.js';
export type {
	AtlasRasterBackend,
	AtlasRasterCompositeInput,
	AtlasRasterInput,
	AtlasRasterMetadata,
	AtlasRasterPipeline,
	AtlasRasterResolvedBuffer,
	PublishFileSystem,
	PublishOutputFileSystem,
	PublishSourceFileSystem,
} from './publish/contracts.js';
export {
	restore,
	type RestoreFileSystem,
	type RestoreImageCropInput,
	type RestoreImageCropper,
	type RestoreImageExtractInput,
	type RestoreImageExtractor,
	type RestoreOptions,
	type RestoreResult,
} from './restore.js';
export {
	publish,
	resolvePublishOptions,
	type PublishOptions,
	type ResolvedPublishAtlasOptions,
	type ResolvedPublishOptions,
	type ResolvePublishOptionsOverrides,
} from './publish.js';
export {
	applyUamTransactionApp,
	applyUamTransactionAppAsync,
	type ApplyUamTransactionAppDiagnostic,
	type ApplyUamTransactionAppError,
	type ApplyUamTransactionAppInput,
	type ApplyUamTransactionAppResult,
} from './uam-transaction.js';
export { createTransform } from './utils.js';
export type {
	CliAtlasSettings,
	CliPublishSettings,
	ExtrasMap,
	HasOptionalFont,
	HasOptionalSrc,
	HasOptionalUrl,
	PublishDependency,
	RootProjectSettings,
	CliCodeGenerationSettings,
} from './shared-types.js';
export { compileIntent } from './authoring/compile.js';
export { resolveNode } from './authoring/resolve.js';
export type { AuthorRequest, Blocker, Child, EditPlan, Layout, Patch, States, Transitions } from './authoring/types.js';
export { compileStates } from './authoring/states.js';
export { compileTransitions } from './authoring/transitions.js';
export { composePopup, suggestScale9, type PopupBinding, type PopupLayer } from './authoring/recipes.js';
export { scale9 } from './authoring/images.js';
export { planPublish, type PlannedOutput, type PublishPlan } from './publish/impact.js';
export { parsePublishProfile, isPublishPath, type OutputRule, type PublishProfile } from './publish/profile.js';
export {
	indexProject,
	type IndexKey,
	type ResourceIdentity,
	type IndexedResource,
	type ProjectIndex,
	type ReuseCapability,
} from './authoring/index-project.js';
export { findReuse, type ReuseQuery, type Candidate } from './authoring/find-reuse.js';
export {
	checkDesignLayers,
	designId,
	designQuestion,
	designApprovals,
	type DesignInput,
	type DesignLayer,
	type DesignPermission,
} from './authoring/design.js';
export {
	inspectAssets,
	prepareAssets,
	type DesignReuse,
	type AssetInventory,
	type AssetOffer,
	type AssetGrants,
	type PreparedAsset,
} from './authoring/assets.js';
