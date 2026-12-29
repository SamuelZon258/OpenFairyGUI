# Editor Publish Settings

This document records only the publish properties and settings-file structures that actually exist in FairyGUI Editor. It is a reference for publish-related development and is organized strictly around real editor properties.

## Project settings sidecars

The project settings directory supports five JSON files:

| File | Formal settings field |
|---|---|
| `Publish.json` | `publish` |
| `Common.json` | `common` |
| `Adaptation.json` | `adaptation` |
| `CustomProperties.json` | `customProperties`, containing a JSON object |
| `i18n.json` | `i18n`, whose `langFiles` stores each language file's `name` and `path` |

All five settings categories preserve their complete nested JSON data through project I/O and UAM round trips, except derived accessors serialized by the editor: `fileName` in `Publish.json`, `Common.json`, and `Adaptation.json` only repeats the sidecar name, and `include2x`, `include3x`, and `include4x` in `Publish.json` mirror bits of `includeHighResolution`. Reading leaves them out of the settings snapshot, and write-back does not emit them; only `includeHighResolution` stores the high-resolution switches. Top-level `jpegQuality` and `compressPNG` in `Publish.json`, and `fontAdjustment` in `Common.json`, are formal settings fields. `CustomProperties.json` and `i18n.json` are optional; normalization and write-back do not create them when the source project has no corresponding settings. `updateProjectSettings` replaces project settings with a complete snapshot and rejects an identical snapshot as `project_settings_unchanged`. Removing an optional field from the snapshot deletes an existing sidecar during write-back and requires the filesystem to provide `unlink()`.

## Settings files and levels

Editor publish settings have at least two levels:

| Level | Editor object | Purpose |
|---|---|---|
| Global publish settings | `GlobalPublishSettings` | Stores project-wide defaults in `settings/Publish.json` |
| Package publish settings | `PublishSettings` | Stores the publish parameters, atlas list, and exclusions for one package |

## Actual properties in `settings/Publish.json`

### Top-level properties

The following real publish properties are visible on `GlobalPublishSettings`:

| Property | Meaning |
|---|---|
| `path` | Publish output directory |
| `branchPath` | Branch publish path |
| `fileExtension` | Published file extension |
| `packageCount` | Default package count |
| `compressDesc` | Whether to compress descriptor data |
| `binaryFormat` | Whether to use the binary publish format |
| `jpegQuality` | JPEG quality |
| `compressPNG` | Whether to compress PNG |
| `allowGenCode` | Whether code generation is allowed |
| `codePath` | Generated-code output path |
| `classNamePrefix` | Class-name prefix |
| `memberNamePrefix` | Member-name prefix |
| `packageName` | Package name used for code generation |
| `ignoreNoname` | Whether unnamed objects are ignored |
| `getMemberByName` | Whether members are retrieved by name |
| `codeType` | Code-generation type |
| `includeHighResolution` | Bitmask for included high-resolution resources |
| `branchProcessing` | Branch-processing mode |
| `atlasMaxSize` | Maximum atlas size |
| `atlasPaging` | Whether pagination is enabled |
| `atlasSizeOption` | Atlas-size strategy |
| `atlasForceSquare` | Whether atlases are forced square |
| `atlasAllowRotation` | Whether rotation is allowed |
| `atlasTrimImage` | Whether images are trimmed |

### `codeGeneration`

The code-generation child object in `Publish.json` contains these real properties:

| Property | Meaning |
|---|---|
| `allowGenCode` | Whether code generation is allowed |
| `codePath` | Generated-code output path |
| `classNamePrefix` | Class-name prefix |
| `memberNamePrefix` | Member-name prefix |
| `packageName` | Target package name or namespace |
| `ignoreNoname` | Whether unnamed objects are ignored |
| `getMemberByName` | Whether member-by-name lookup code is generated |
| `codeType` | Code type |

### `atlasSetting`

The atlas child object in `Publish.json` contains these real properties:

| Property | Meaning |
|---|---|
| `maxSize` | Maximum atlas size |
| `paging` | Whether multiple atlas pages are allowed |
| `sizeOption` | Atlas-size strategy |
| `forceSquare` | Whether atlases are forced square |
| `allowRotation` | Whether rotation is allowed |
| `trimImage` | Whether images are trimmed |

Notes:

- Editor `GlobalPublishSettings` also contains the runtime fields `atlasMaxSize`, `atlasPaging`, `atlasSizeOption`, `atlasForceSquare`, `atlasAllowRotation`, and `atlasTrimImage`. They correspond to the `atlasSetting` child object in `Publish.json`.
- `extractAlpha` is not a real global `Publish.json` property; it appears in package-level atlas settings.

### Publishing SVG images

When an `image` resource in `package.xml` points to an `.svg` file and declares positive `width` and `height`, publishing rasterizes it at those declared dimensions before optional trimming and atlas composition. The output contains only PNG atlases, while the sprite's original dimensions remain the project-declared values.

Before rasterization, browser publishing uses the same structured XML validation as UAM source validation and rejects SVG with scripts, event attributes, external resource references, DTD/entities, styles, non-standard namespaces or prefixed elements, or dimensions and complexity beyond the defined limits. If `createImageBitmap` cannot decode a validated SVG, it falls back to `HTMLImageElement` with a Blob URL; the Blob URL is released on both success and failure paths. Publishing fails without writing output when the host has no usable DOM image-decoding capability.

## Actual package-level publish properties

`PublishSettings` represents one package's publish settings:

| Property | Meaning |
|---|---|
| `path` | Package publish path |
| `fileName` | Published filename |
| `branchPath` | Package branch path |
| `packageCount` | Package-level output count |
| `genCode` | Whether code is generated for this package |
| `codePath` | Code-output path for this package |
| `useGlobalAtlasSettings` | Whether global atlas settings are used |
| `atlasList` | Package atlas-settings list |
| `excludedList` | Publish-exclusion list |

Notes:

- `PublishSettings` is not the top-level structure of `settings/Publish.json`; it is the publish configuration for one package.
- A package can define its own atlas list or use global atlas settings.
- The `publish` node in project `package.xml` formally supports `name`, `path`, `branchPath`, `packageCount`, `genCode`, `codePath`, `maxAtlasSize`, `sizeOption`, `square`, `rotation`, `multiPage`, `extractAlpha`, `maxAtlasIndex`, `excluded`, and sparse package-atlas children such as `<atlas name="Default" index="0" compression="true"/>`. Missing `maxAtlasSize` means global atlas settings are used. `maxAtlasIndex` defaults to `10`, and an atlas child is stored only for a slot that has an actual name or compression enabled.
- The `packageDescription` root in project `package.xml` formally supports `compressPNG`, `jpegQuality`, and derived `hasFavorites`. Unset image-compression options remain omitted; `hasFavorites` is written as `true` only when the package contains a favorite resource or resource folder. UAM stores both the root compression values and the complete package publish snapshot, so lift/materialize retains these fields.
- `<publish><atlas>` is source project configuration and is separate from the generated atlases returned by `Package.listAtlases()` after publishing or binary reads. ProjectWriter writes `<publish><atlas>` only from source configuration and never writes generated atlases back to `package.xml`.

`updatePackageSettings` accepts a complete single-package snapshot containing `compressPNG`, `jpegQuality`, and the complete `publish` object. Fields are removed by submitting a new complete snapshot, and an identical snapshot is rejected as `package_settings_unchanged`. Package names and output paths must be safe relative paths. JPEG quality is limited to 1-100, package atlas maximum size to 1-16384, and `maxAtlasIndex` to 0-255. Sparse atlas indices must be unique and no greater than that limit. `excludedResourceIds` stores CSV-safe resource IDs and may retain IDs absent from the current project; reads and writes do not misclassify them as dangling references.

## List cleanup and property overrides in component XML

Component root extensions, ComboBox component instances, and List/Tree display nodes use the formal boolean `autoClearItems` property. Its default is `false`, and it is written only when enabled. Ordered `<property target="..." propertyId="..." value="..."/>` children for component instances and static list items are stored in formal UAM properties. Reads, materialization, saves, and reloads preserve their original order and raw string values, including leading/trailing whitespace, whitespace-only values, and empty strings. `target` must be non-empty, `propertyId` must be a non-negative safe integer, and `value` must be present; invalid input is rejected before materialization or write-back.

List/Tree `autoItemSize` defaults by layout: `true` for single column/row and `false` for flow/pagination, and it is written only when it differs from that layout default. Button root extensions store `downEffect` with the `none / dark / scale` string enum. Transitions store non-24 frame rates in `frameRate`.

## Integer geometry fields in component XML

Geometry values that the FairyGUI desktop editor reads as signed 32-bit integers are truncated toward zero when written to Project XML. Non-finite values and values outside `-2147483648` to `2147483647` after truncation are rejected.

Integer geometry fields include:

- Display-node `xy`, `size`, and `restrictSize`.
- Component-root `size`, `restrictSize`, `margin`, `scrollBarMargin`, `clipSoftness`, and `designImageOffsetX/Y`.
- List/Tree `margin`, `scrollBarMargin`, and `clipSoftness`.
- The x/y values of `gearXY` and the width/height values of `gearSize`.

`pivot`, `scale`, `skew`, percentage values in `gearXY`, and scale values in `gearSize` continue to preserve decimals.

Component roots and display tags supporting pivots preserve `pivot="0,0"` when `anchor="true"`; zero coordinates do not cancel anchor semantics. `.fairy` writing preserves all 13 formal project types from `Unity` through `Vision`, rejecting unknown types before writing.

UAM XY Gear states and defaults use `x/y` and optional `px/py`. Enabling `positionsInPercent` requires paired finite `px/py` coordinates in explicit values; `0.5` means 50%. A `null` default means no default override and remains omitted on save. Each display node allows one binding per Gear type. Rebind a controller by removing the gear and adding it again; Display and Display2 may coexist.

Text/Icon Gear page values preserve absent overrides, empty strings, and literal `-` text. Defaults also distinguish an absent override from explicit clearing. Project XML separates page `values` with `|`; no verified official lossless representation is available for a page value containing `|`, so ProjectWriter rejects that output before any write. A default containing `|` has no such delimiter restriction; UAM, Document, and binary retain complete strings.

Size, Look, Color, Animation, and FontSize gears also use `defaultValue: null` for an absent override, without substituting a fixed state. XML `delay` is preserved as `tweenDelay`; disabling tweening still preserves non-default ease, duration, and delay. A component instance's `controller` attribute is retained in the formal UAM `controllerOverrides` field, including controller and page selections.

The published resource closure includes component-root `showSound` / `hideSound`: referenced unexported sounds in the same package are published with the component, and sounds in other packages create package dependencies.

A component instance's `fileName` is an editor file hint preserved through project round trips; `src` and optional `pkg` still identify the target. An absent hint remains omitted.

A component instance's `pageController` names the parent component's controller driving its paged scrolling. Round trips preserve this name and omit an absent binding. UAM validation rejects non-string values and missing parent controllers. Component-derived button, label, combo box, progress bar, slider and scroll bar instances also preserve this field through decoded-binary UAM round trips and project writing.

`gearColor` states and defaults are written as a single color when no outline color is configured. An explicitly empty second field is also normalized to a single color. Configured outline colors and `-` states without an override retain their meaning.

`gearAni` writing omits trailing empty animation and skin names, retaining the frame, play state and non-trailing empty fields. Missing `gearSize` scaleX/scaleY values both mean 1; writing fills them when explicit scale fields are needed and omits identity scales otherwise. These rules apply to states and defaults on both the original project and UAM round-trip paths. Unset `-` states and absent default overrides remain unchanged.

## Project resource-tree metadata

Project source data lives in `.fairy`, `settings/`, `assets/` and `assets_<branch>/`. Project saves preserve unrelated root entries, including `.git` and `Library`; these entries are outside project-tree symlink validation. Symlinks within project assets and settings remain unsupported for reading and saving.

Component and asset resource nodes in `package.xml` and `package_branch.xml` use `exported="true"` and `favorite="true"` to store export and favorite state. The corresponding attribute is omitted when disabled. SWF uses the formal `SwfResource` model for `<swf>` nodes, and the UAM `swf` resource preserves its source file, export state, and favorite state. UAM stores these values as `resource.exported` and `resource.favorite`; public transactions set the target Boolean idempotently through `setResourceExported` and `setResourceFavorite`.

Each package records its own resource branches in the formal ordered `branchNames` list, persisted as the same-named JSON-array attribute on the `package.xml` root. Project reads use that order to establish mappings; binary publishing uses the same order to define that package's `branchItemIds` slots and must not derive them again from root project branch order. Document calls that do not explicitly set a package-local table derive it from actual branch resources in project branch order before publishing.

The public `addBranch`, `renameBranch`, and `removeBranch` transactions maintain the project branch registry sorted by name. Rename atomically updates resources, resource folders, and package-local branch tables while preserving each package's existing slot positions. Removal is allowed only for an empty branch with no variant-ID mapping. A branch name must be a safe, non-reserved single path segment. The branch currently active in the editor is local UI state and is not changed by these project transactions.

ProjectWriter preserves `assets_<branch>/` for every project branch and writes an empty `package_branch.xml` for each empty package-local branch slot. Empty branches and package-local branch subsets therefore survive a ProjectReader reload. After a rename or removal is saved successfully, only the removed controlled branch directories are cleaned up with non-recursive directory deletion.

Stale-file and directory cleanup uses the storage adapter's existing-path identities. Case aliases resolving to a current output are retained, while case-sensitive storage still distinguishes separate files. All image ordering hints are checked before the first file write: missing, cross-package, cross-branch and cyclic anchors reject writing.

Resource folders are formally represented by `package.folders` with `branch / path / favorite / atlas`. Folder paths use canonical leading and trailing `/`, and the root is implicit. Actual `assets[/_<branch>]/<package-name>/` directories are the source of truth for existence; `<folder>` nodes store only favorite or atlas metadata that needs persistence. `setResourceFolderFavorite` updates a known folder in the main branch or a resource branch, and one operation changes only the selected folder. To match editor behavior that favorites descendants, callers should explicitly submit favorite operations for descendant folders and resources in the same transaction. Public `addResourceFolder`, `renameResourceFolder`, `moveResourceFolder`, and `removeResourceFolder` transactions operate only on empty folders. The parent must exist, and root, path conflicts, or non-empty operations are rejected before commit. Browser storage adapters must provide non-recursive `rmdir`; removed empty directories are cleaned up only after a successful save.

`setResourceFolderAtlas` updates the source Atlas slot of an existing folder selected by canonical `branch + path`. An empty string clears the override; a non-empty value must be a decimal string without leading zeroes in the `0..maxAtlasIndex` range, and Atlas names are not reference values. `addResourceFolder.atlas` uses the same validation, and the limit defaults to `10` when package publish settings are absent. To expand the range in the same transaction, submit `updatePackageSettings` before the folder Atlas operation. Assigning the current value is rejected as `resource_folder_atlas_unchanged`.

`packageDescription@hasFavorites` in the main `package.xml` is derived from favorite resources and resource folders in the package and is not independently editable. Favorite state affects editor project data only and does not enter the runtime binary publish protocol.

## Project image-resource properties

Image-resource attributes in `package.xml` and `package_branch.xml` are represented by the complete UAM `resource.image` snapshot, including texture-set mode, quality option and custom quality, smoothing, edge duplication, scale mode, nine-slice grid, and tile-grid bitmask. The public `setImageResourceProps` transaction replaces only that formal property snapshot and does not change image source bytes. A non-image selector, incomplete snapshot, invalid scale mode, nine-slice grid, or bitmask is rejected before write-back.

If a resource entry explicitly contains `italicStyle`, `boldWeight`, `atlasPadding` or `disableTrim`, OpenFairyGUI reports an [unrepresentable attribute](./project-validation.md). It does not infer tag ownership, defaults or publishing semantics. The pinned samples show editor APIs and controls, not paired project XML with omitted and explicit values. Absent attributes are not synthesized.

Updating image source bytes through `replaceResourceBytes` currently supports PNG and common 8-bit Huffman JPEG only. Preflight checks PNG chunk CRCs, zlib/scanline boundaries, and container order. For JPEG it checks quantization/Huffman tables, frame/scan order, and encoding constraints and also completes pixel decoding. Both paths compare the actual format with the filename extension at operation time and in the final state. Malformed or mismatched data returns `invalid_resource_bytes`; unsupported formats such as SVG, WebP, GIF, PSD, and TGA return `unsupported_resource_mutation`. The browser backend performs the same strict validation through `applyUamTransactionAsync` in the packaged Web Worker. Calling the synchronous entry in a browser is rejected immediately rather than scanning or decoding on the main thread. Consumer bundlers must package the public `@openfairygui/core/image-validation-worker` entry as a self-contained ESM `image-validation-worker.js` beside the main bundle; rebundling only the main entry or merely copying the worker file omits its decoder chunks. An unresponsive worker is terminated after ten seconds. Browser source input is limited to 8 MiB and decoded raster size to 8,388,608 pixels. Node/CLI synchronous validation limits source and decoded PNG bytes to 128 MiB; strict JPEG decoding is additionally limited to 8,388,608 pixels and 64 MiB.

A valid replacement derives new raster width and height from the bytes and projects them atomically into UAM and Document in the same in-memory transaction. A later Node Backend save writes the complete project in a sibling staging directory and switches directories only after every write succeeds. Browser storage provides equivalent filesystem atomicity only when its adapter supplies `runProjectWriteTransaction`. When `hydrateResourceBytes` is requested, `ProjectReader` replaces stale XML dimensions from a parseable PNG IHDR or JPEG SOF header with valid fields. It does not scan the complete container or repeat pixel decoding during batch hydration; SVG continues to use project-declared dimensions.

## Project MovieClip properties and JTA transactions

MovieClip resources in `package.xml` and `package_branch.xml` use `atlas` for texture-set mode and `smoothing` for smoothing. Missing `smoothing` reads as `true`; write-back emits `smoothing="false"` only for the non-default value. A MovieClip uses the formal `UamMovieClipResource.movieClip` snapshot for `interval`, `repeatDelay`, `swing`, `smoothing`, and each frame's rectangle, additional delay, and sprite ID. The legacy `metadata` property bag is not read.

When `ProjectReader` hydrates JTA v100-v102, it derives dimensions, playback timing, and the frame list from source bytes. `fps === 0` normalizes to 24, negative values are invalid, and millisecond fields use integer truncation. If the derived model cannot be parsed, raw source bytes and XML attributes are still retained. `smoothing`, which JTA does not carry, continues to use XML/UAM as its source of truth.

`addResource`, `addPackage` containing a MovieClip, and `replaceResourceBytes` complete bounded JTA parsing before atomically replacing the bytes and rebuilding the model in the same transaction. Parse failure returns `invalid_movie_clip_jta`; the UAM project, backend revision/dirty state, and storage remain unchanged. MovieClips do not enter the image raster worker, so browser and Node use the same Core parser and derivation rules. Save/reload and inverse/save/reload rebuild the same model from persisted JTA source data.

## Separate publish preflight (read-only)

`preflightPublish(projectPath, changed, host)` from `@openfairygui/backend/node` reads the saved project and the explicitly selected root `openfairygui.json`. This is not an editor setting. It does not discover or create policy, load plugins, probe licensing, start processes or create outputs. This example suits a Unity package needing neither atlases nor code:

```json
{
  "publisher": "native",
  "target": "Unity",
  "branch": "",
  "requiredPlugins": [],
  "outputs": [
    { "role": "resource", "template": "{publishName}_fui.bytes", "owner": "package", "required": true }
  ],
  "preview": "none"
}
```

- Choose exactly one `publisher`: `native` or `official`. There is no fallback. Use the Core `ProjectType` name for `target`. Preflight checks the optional `projectTypeName` attribute evidence from `readDetailed`. Missing, unknown or whitespace-padded names block; `Layabox` and `LayaBox` both map to `LayaBox`. The low-level numeric fallback is not authorization. Publish settings are type-checked before use: optional fields may be omitted, but the string `"false"` is not a boolean. An empty branch follows project settings; a named branch requires merge mode and one matching saved branch. Official preflight accepts only the default branch and a host-verified Windows Editor 6.1.4 executable and license evidence. `preview` records a requirement (`none`, `web` or `unity`); no preview runs here.
- Optional `packages` narrows rebuild grants without dropping required consumers. Package-owned `resource` and `atlas` files use the resource root; `code` and `binder` use the code root. A package rule may specify applicable `packages`. A `shared` file such as a plugin enum has owner `project` and is declared once under the code root. Templates are relative filenames. Package rules support `{package}` and `{publishName}`; native code rules without plugins also support `{component}` (the generated class name). Declare official and plugin files explicitly rather than assuming native naming. Required roles, code switches and path collisions are checked. Declare required atlas files for packages with packable inputs, not a page count for unrelated packages. `atlasInputs` names resources, not the number of packed pages. Declarations do not establish actual files, completeness or ownership.
- The trusted `PublishPreflightHost` supplies a nonempty permission ID, exact project root and file, profile path, publisher, target, branch, allowed packages, full grant, separate output roots, [plugin closure](./publish-plugins.md) and isolation evidence. The project, outputs, global plugins and delayed writes must be confined. Only non-source directories within the project are supported here. Nonempty global and per-package resource, branch and code paths must be relative paths matching their respective granted roots. Variables, absolute settings, links and escapes block. Preflight neither locks nor reserves files; recheck before execution.

`PublishPlan.resources` lists `{packageId, sourceId, id}` in package and source ID order. `id` is the effective binary ID, not another source alias. For `publishPackages` the complete set must be decoded from the job. Load-only entries describe expected exports, not new deliveries or ownership. Verified edits require each changed resource to be selected and delivered; save only or explicitly change export/reference policy for an unreachable component (`target_unpublished`). A shadowed main item is not the override. Native publishing remaps local references and foreign image instances, but a foreign component must already use the emitted ID. Nonempty bundled slots must resolve at their original indices; all-empty tables become empty arrays.

Preflight checks references against effective published IDs for the selected branch. A merged image override remains addressable through its exported base ID; an unavailable branch image cannot be a target. Bitmap fonts require source bytes. The pure planner does no I/O and blocks with `font_source_required` when evidence is missing. Node reads only the required project-local `.fnt` files for authorized rebuilds, checks links, identity and real paths, then replans. Glyph images enter the dependency closure before branch merging. Unproven glyph mappings block. Engine fonts do not need this step.

Native sounds, misc, SWF, skeleton files and separately copied skeleton textures each need a required `resource` rule for their exact output. Skeleton textures are not `atlasInputs`. Collision checks reserve deterministic native binary, loose resource and built-in generated code destinations even for unselected packages regardless of rule filters. Reservations add neither rebuilds nor deliverables. One declaration and its corresponding producer count once; two producers targeting the same file block.

`planPublish(project, changed, profile)` from `@openfairygui/functions` computes impact, not permissions. The host must derive `changed` from trusted before/after evidence, never model hints. Use `packageId/resourceId` only for proven content-only changes and `type:packageId/resourceId` for exported API changes. Package names conservatively include reverse consumers. `loadPackages` includes transitive dependencies; it is not the rebuild list `publishPackages`. `[]` means `none`, never full. Only `["*"]` requests `full`; it still needs independent full and per-package grants. Unknown deleted identities, mixed wildcards or uncertain scope produce blockers and a non-executable `fullProposal`. Node returns no plan with blockers. Passing preflight is not publication. Existing low-level calls below do not automatically opt in.

## Confined Node publishing (execution only)

`runPublisher(plan, sandbox, host)` is available from `@openfairygui/functions/node`. Only a trusted host can issue a single-use `PublisherLease`. During authorized preparation the host approves the program, license and [plugin closure](./publish-plugins.md). It independently binds the copy, baseline, digest, profile, changes, per-package grants and separate full grant. The runner reopens the candidate and recomputes the plan. Blocked, empty, unknown or mismatched plans cannot run. Loading a dependency does not add it to the rebuild list.

- Prepare a real copy in an empty private workspace, never the live project or the draft retained for recovery. `projectPath` selects the copy’s `.fairy` file. Only that file, `assets`, branch assets and `settings` are sources. `resourceRoot` and `codeRoot` are disjoint empty directories inside the copy; nonempty path settings must match them. `logPath` is an absent file beside the copy directory. Use canonical absolute paths without links or shared hard links. The digest of the baseline and ordered source inventory must match the draft format before and after execution. If the filesystem resolves a source name absent from the exact inventory (for example, `settings/Publish.json` resolving to `settings/publish.json` on Windows), the runner rejects the copy instead of silently applying defaults.
- `acquire` must already provide exclusive confinement of the current Node environment, Sharp, native staging directories, the official process tree, global plugins and delayed writes. It must cover external paths, concurrent replacement and a hard deadline. `verify` rechecks grants without probing licenses. `drain(true)` cancels this job on timeout or exception; `drain(false)` must confirm quiescence even on normal exit. Uncertain termination invalidates the run and requires host quarantine; `release` must not let pending writers escape. No system sandbox is supplied by default. Do not launch without these guarantees.
- Official dispatch requires host-approved Windows Editor 6.1.4 and the default branch. The confined launcher receives an argument array: `-batchmode -nographics -p <copy> -logFile <log>` and, for selections, `-b Bag,GameSetting`. Only an authorized full run omits `-b`. There is no shell, `-o` or fallback.
- `PublishRun` records the candidate digest, exit code, actual relative filenames and raw byte digests. Timeout rejects the run. Undeclared outputs or source drift block it. Native events indicate binary writes only. An official log is recorded by private path and digest without inferring package events. Empty events, missing files and exit code zero do not prove acceptance. Public tests use a local stand-in for argument and lifecycle checks, not a real editor, license, plugin or system sandbox.

## Node artifact acceptance

Hosts requiring verification must supply `inspection` and the [independent log and code contracts](./publish-plugins.md) on the lease from the start. Execution-only results cannot be upgraded later. Use the same process and Functions Node module instance:

```ts
const run = await runPublisher(plan, sandbox, host);
const facts = await inspectOutput(plan, run);
const report = verifyOutput(plan, run, facts);
```

- `inspection.acquire()` must reauthorize the original job and provide read-only confinement. `release()` ends reading; `current()` must still reliably track snapshot freshness, authorization and exclusive protection afterwards. Return false if these conditions cannot be maintained or rechecked. Sources, actual outputs, the official log and digests are checked before and after inspection. One inspection per run, one verification per original observation; JSON copies do not qualify.
- Compare package identity, exports, dependencies, components, references and transitions against source and settings, and loose files against raw source bytes. Reconcile every page, dimensions, sprite coverage and source pixels, including split alpha, against binary declarations and policy paths. Even an optional declaration cannot claim an unrelated file. Only precisely recoverable subsets pass; unsupported projections, names, pixel conversions or code rules block acceptance. Native mode requires per-package write events, not an official log.
- Compare decoded controller/page identities, home and action settings, gear bindings and values, visibility, touchability, text and transition targets. Editor export flags on controllers, remarks, aliases and synthesized names are not runtime state. Compare binary float fields at their encoded precision and colors by channel. Only explicit publish-clear settings permit empty text, loader URLs, list items or ComboBox instance items.
- For built-in lookup by name, every generated accessor needs a unique original name within its runtime category (children, controllers or transitions). Renaming fields does not disambiguate lookup. Indexed access has no such restriction. Acceptance uses `readBinary` with `strictReferences: true` to reject invalid display groups, Gear controller indices and transition targets, unresolved atlas references and orphaned or duplicate pixel masks. The selection controller index of a standalone ComboBox is not checked. Ordinary reads do not opt in by default. Verification also checks MovieClip smoothing, skeleton dimensions and float32 anchors. Native pixel hit-test masks are independently recomputed from candidate images. Missing, extra, mismatched or unverifiable masks (including unproven official sampling rules) block acceptance.
- Execution or authorization errors can reject the job outright. Failed verification always returns `ok: false, files: []`. On success `digest` identifies the candidate; each file has a logical root, relative path, role and raw SHA-256 digest. `isVerifiedOutput(report, plan, digest)` checks in-process authenticity and validity. It does not replace rechecking authorization, candidate and actual bytes before committing.

Only an authorized Windows host can preload `globalThis[Symbol.for('openfairygui.official-smoke')]` and invoke `node scripts/consumer/official-smoke.mjs --profile <trusted-id>`. The argument is not a path or module. The host handles authorization, independent copies, confined fault injection, protected-directory digests and private archiving outside the project. Record single, multiple, full and four failure cases separately for public samples and project plugins. Unauthorized or unexecuted runs do not count as passing. Public tests use simulated evidence, not a real editor.

## Verified authoring host

The [Node authoring contract](./guide/contracts.md) requires a trusted `AuthorHost.workflow` for live operations. Its `commit` is the `CommitHost` below with matching author authority. Pin the profile bytes, toolchain, grants and journal before starting. `check(mode, plan, request)` records read-only checks and returns all independent public `Blocker` decisions (no secrets or private paths). Confirm assets, fonts, renderer, unsaved work, exclusive access and, for publication, the entire isolation and inspection capability before editing. `save` uses the same journal and retains prior output ownership without a job, editor or license. `publish` edits then publishes; `saved` denotes independent publication with the host’s `selection` of exact package names or an independently granted sole `*`. A selection needing additional rebuilds blocks rather than expanding silently.

For workflow-backed save and publish requests, even a zero-operation retry checks the authorized journal. `recovery_required` identifies a pending commit; recover it before retrying. A clean no-op returns `unchanged` without preparing or launching a publisher. A repeated terminal recovery reports differences from the installed head. Private diagnostic callbacks cannot replace the verification decision.

Use `host.preview = bindPreview(spec, adapter)` from the same Backend Node instance. An unbound callback or serialized success record cannot satisfy a required preview. [Candidate checks](./guide/examples.md) bind fresh logs and pixels to the selected runtime and exact asset bytes. Unity publication uses the same verified isolated job for preview and promotion. Preview-only and save-only require an existing verified job for exact Unity and never start one.

Known scope decisions are reported alongside missing host capabilities. A safe, complete `fullProposal` may appear in `scope_unknown` candidates, never as a grant. Retiming a named transition does not change its binding; adding or reordering transition members on an exported component can require consumer rebuilds. Before applying an edit or launching a job, the workflow checks already-owned required destinations against their last raw digests and roles. It checks again under exclusive access before promotion.

Matching outer and commit author grants can be distinct objects. Keep both permission IDs, root lists and private stores valid through exclusive release. The optional `PublisherHost.authorized()` is a synchronous additional check, not a substitute for the lease. The verified workflow rechecks both job and authoring authority after each asynchronous lease verification and immediately before dispatch.

`workflow.job` receives the source project path, baseline, digest, trusted change identities and plan. Return `{sandbox, host}` for a fresh confined copy with the inspection lease above. Keep the workspace outside project, draft store and journal. Isolate hook and child stdout/stderr; verified native jobs silence the document logger. Retain private evidence, including failures delivered to `workflow.diagnose`. On first adoption of a package or a shared file, an edited candidate needs a second verified job against the unedited baseline. A separately requested publication of saved sources can use its own verified job only after checking the identical unedited inventory, digest and plan. Prior ownership is never reset by rerunning a baseline.

## Node commit and recovery

This is a trusted host API in `@openfairygui/backend/node`, not automatic publishing. Use the original `Draft` from `stageAuthoring`. Run and verify the candidate on a separate copy. For first adoption of a package or shared output, also run and verify the **unedited saved sources** in another empty job with the same draft baseline, package selection, profile and approved toolchain. Each publication is `{ plan, verified }`. Set the same host-pinned `toolchainId` on both publisher leases and the commit host; change it for any publisher, plugin or dependency build change. Pin the raw SHA-256 of the selected policy as `profileDigest` before editing. The host supplies the authoring and publishing grants, never the request.

```ts
const ownership = await prepareOwnership(draft, candidate, host, unedited);
const changes = planCommit(draft, candidate.verified, ownership);
if (!changes.blockers.length) {
  const id = await commitChanges(changes, host);
  // Retain the opaque id for undo/redo.
}
```

- Do not serialize authority. `recheckVerifiedOutput` reopens only the original verified job. Adoption requires the exact relative destination, owner, role and bytes. Uniform CRLF/LF differences in generated UTF-8 code are allowed only for adoption; replacement preserves the existing style. All later comparisons use raw bytes. Resolve all conflicting paths before retrying. No directory mirroring, extension-based ownership or deletion by absence: removal requires an owned obsolete package output explicitly listed in `host.obsolete` and a verified rebuild of its owner. No removal of shared or unselected outputs.
- The host must provide a dedicated, private, persistent `journalRoot` outside the project and draft store, on the same device, and protect it against modification, replacement or rollback. `acquireExclusive(id, action)` must independently reauthorize the exact operation and exclude all other writers to inputs, jobs, targets and journal through release, including during compensation. If that cannot be guaranteed, do not grant the lease. `current()` must track revocation. Normal failures reverse applied steps; losing exclusivity stops writes until reacquisition.
- After interruption, get the ID via `pendingCommit(host)`. Use `recover(id, 'resume', host)` or `'rollback'`; an interrupted rollback must finish with `'rollback'`. Only the current history entry can be undone or redone with `'undo'` / `'redo'`. Recovery rechecks the grants, inventory, backups and actual before/after bytes. Resuming a commit also requires the original retained draft to match. On conflict retain the draft and private transaction directory named by the ID; `CommitInterruptedError.unrecovered` lists unresolved relative paths. Never overwrite newer edits. The host manages retention.
- Grant object key order can change across restarts; grant values and array order must match. If initial creation was interrupted, only a single complete, empty initial snapshot for this exact store can be reused. Discovery is read-only; installation waits for an exclusive commit. A missing established head or ambiguous remnants block work.
- A rejected operation can already have changed the project. For `CommitOutcomeError`, retain `id` and check `outcome`: `committed`, `undone`, `redone` or `rolledBack` describes the installed journal result, **not** successful finalization. Do not retry it blindly. `unknown` (including `CommitInterruptedError`) requires investigation, never a success report. Keep the primary `cause`, any `recoveryError` and `releaseError`, and `unrecovered` paths private to the host.
- File data and journal snapshots are flushed before promotion, with directory sync on non-Windows hosts. Windows Node does not provide directory sync here. This supports process restart, not simultaneous cross-directory visibility or guaranteed power-loss durability. The contract covers file contents and names, not ACLs or timestamps.

## Current publish output-path resolution

An explicitly supplied output directory takes priority over settings. Without one, the current selection order is:

1. Package-level `branchPath` for an active branch, then global `branchPath`.
2. Package-level `path`.
3. Global `path`.

The selected relative path resolves against the project root. If none is configured, publishing does not implicitly choose an output directory.

Project and package `path` / `branchPath` first replace `{publish_file_name}` with the publish name without its extension, then replace `{name}` in `CustomProperties.json` property order before resolving relative paths. Unknown variables remain literal; explicit `output` is used directly as the caller's path. Project and package `codePath` also expand custom variables.

Browser Laya publishing never uses project or package desktop output paths beneath an explicit `output`. Explicit `branch`, `packages`, `compressed`, and `atlas` parameters also remain authoritative. Without an explicit override, persisted compression, atlas, and safe file-extension settings directly drive output. The current browser host does not provide code generation. If global settings allow it and any selected package enables `genCode`, publishing rejects with `unsupported_publish_setting`, including `setting` and `path`, before Canvas checks or file writes. On failure, `files` contains only files whose `writeFileRaw` completed. Therefore, `success=false` with a non-empty list means built-in output was written partially; hosts requiring atomic publication must provide a transactional or staging output filesystem.

## Current publish completeness requirements

Native publishing resolves foreign images using the target package’s branch plan, even when only the referencing package is selected. A matching local ID does not affect that mapping or select an otherwise unused, unexported local image for the item table or atlas. For a name-based Loader URL such as `ui://Shared/icon`, native publishing resolves the package and resource names and records the actual package ID in the dependency table. If the target image cannot be resolved to a published ID, publishing stops before the first package is written.

Bitmap fonts load their branch's `.fnt` before resource selection. Texture and glyph images form the publication dependency closure, including images not explicitly exported; merged branches remap glyph references to published IDs. Fonts in `assets_<branch>` do not read the main branch's same-named `.fnt`. TTF/TTC/OTF resources are engine fonts: text stores the font resource name, without an empty bitmap Font item or a package dependency caused by that font URL.

Republishing the same Document replaces old Atlas/Sprite nodes after successful generation and retains the previous complete atlas model on generation failure. The publication set is recomputed from export flags and dependencies; previously generated sprites do not become new publication inputs.

These are OpenFairyGUI's current execution boundaries, not new editor setting fields:

| Condition | Current behavior |
|---|---|
| A publish output directory resolved | An output filesystem is required; its absence is not reported as a successful publish |
| Images or animation frames need packing | A raster encoder, source-resource path, and atlas output directory are required |
| Atlas packing, image reads, or composition fail | Publishing aborts instead of returning a successful result with transparent holes or missing pages |
| The publish set contains a MovieClip | Reads mixed PNG/JPEG textures through the JTA length table. Duplicate texture indices reuse the first referenced frame's sprite, and `-1` means an empty frame. All selected packages finish JTA parsing, strict PNG/JPEG validation, complete decoding of referenced textures, and normalized caching before any built-in OpenFairyGUI output directory or file is created. Out-of-range indices, referenced empty textures, unsupported formats, truncated data, or decode failure abort the entire publish. |
| Copying a `SoundResource`, `MiscResource`, `SwfResource`, `SpineResource`, `DragonBonesResource`, or one of their dependencies fails | Publishing aborts instead of downgrading a missing runtime resource to a warning |

When no output directory is requested, low-level `publish()` may calculate layout only. That is not a file publish and writes no binary or resource files. Standard Node workflows should use `publishNode()`.

When the standard Node adapter receives an explicit `output`, it copies that directory to a sibling staging directory and commits it with a directory switch only after the complete publish succeeds. The original output remains unchanged if built-in runtime output or `onPublishEnd` fails. Multiple output directories resolved from project/package settings, custom low-level filesystems, code generation outside the output directory, and plugin side effects through `basePath` or other paths remain outside this directory-level guarantee and require host- or plugin-owned staging and rollback.

## Current code-generation scope

OpenFairyGUI has integrated code generation into the existing `publish` workflow, but the supported range is a deliberately closed initial contract rather than the editor's complete template matrix.

| Condition | Current behavior |
|---|---|
| Global `codeGeneration.allowGenCode=false` | No code is generated |
| Package `publish@genCode=false` or omitted | No code is generated for that package |
| Package `publish@codePath` is set | Uses the package code-output path |
| Package `publish@codePath` is empty | Falls back to global `codeGeneration.codePath` |
| Unity project with an empty `codeType` | Generates Unity-style `.cs` code |
| Laya / Cocos Creator project | Generates shared `fgui` TypeScript code |
| Other project types | Currently unimplemented; generation is skipped |

The current formal code-generation contract is:

Chinese characters in package, component, and member names become character-by-character pinyin; ASCII names retain the existing case rules, and polyphonic characters use the dictionary's default reading. Components receive names in ID order. Class names that collide within a package, including case-only collisions or the Binder name, receive `_2`, `_3`, and further suffixes. Member collisions also receive unique suffixes. Referenced types, filenames, and the Binder share the same final class names.

| Lane | Output item | Current behavior |
|---|---|---|
| Unity + empty `codeType` | Output directory | `codePath/<normalized-package-name>/` |
| Unity + empty `codeType` | Component classes | One `.cs` class per exported component |
| Unity + empty `codeType` | Binder | One `<PackageName>Binder.cs` per package |
| Unity + empty `codeType` | Cleanup | Removes only old `.cs` files carrying the FairyGUI generated marker from the current package output directory |
| Shared `fgui` TypeScript (Layabox / Cocos Creator) | Output directory | `codePath/<normalized-package-name>/` |
| Shared `fgui` TypeScript (Layabox / Cocos Creator) | Component classes | One `.ts` class per exported component |
| Shared `fgui` TypeScript (Layabox / Cocos Creator) | Binder | One `<PackageName>Binder.ts` per package |
| Shared `fgui` TypeScript (Layabox / Cocos Creator) | Runtime contract | Uses `fgui` and `UIObjectFactory.setExtension(...)` |
| Shared `fgui` TypeScript (Layabox / Cocos Creator) | Cleanup | Removes only old `.ts` files carrying the FairyGUI generated marker from the current package output directory |

Notes:

- This is the behavior currently implemented by OpenFairyGUI, not support for every project type and `codeType` template available in FairyGUI Editor.
- The `fgui` TypeScript generation path no longer branches on `codeType`; Layabox and Cocos Creator share this TS lane.
- The `publish` workflow also allows OpenFairyGUI publish plugins to take over code generation. See [Publish Plugins](./publish-plugins.md) for plugin directories, lifecycle, failure fallback, and the distinction from FairyGUI Editor plugins.

## Actual package atlas properties

`AtlasSettings` is the real property object for one atlas entry:

| Property | Meaning |
|---|---|
| `name` | Atlas name |
| `compression` | Whether compression is enabled |
| `extractAlpha` | Whether alpha is extracted |
| `packSettings` | Packing-parameter object |

`packSettings` is represented by `PackSettings`, which the editor uses for finer packing control.

## Defaults

These defaults come from the actual behavior of editor `GlobalPublishSettings.read()`:

| Property | Default / rule |
|---|---|
| `path` | Empty string |
| `branchPath` | Empty string |
| `packageCount` | `2` |
| `compressDesc` | `true` |
| `binaryFormat` | `true` |
| `includeHighResolution` | `0` |
| `branchProcessing` | `0` |
| `classNamePrefix` | `UI_` |
| `memberNamePrefix` | `m_` |
| `ignoreNoname` | `false` |
| `codeType` | Empty string |
| `allowGenCode` | `true` |
| `atlasSetting.maxSize` | `2048` |
| `atlasSetting.paging` | `true` |
| `atlasSetting.sizeOption` | `pot` |
| `atlasSetting.forceSquare` | `false` |
| `atlasSetting.allowRotation` | `false` |
| `atlasSetting.trimImage` | Defaults to `true` for project version `>= 500`; otherwise uses the legacy default logic |
| `jpegQuality` | `80` |

## Current `fileExtension` rules

The current OpenFairyGUI implementation of `fileExtension` does not reproduce the editor's full project-type matrix. Its formal behavior is:

| Scenario | Result |
|---|---|
| Unity project | Always `bytes` |
| Cocos Creator project with explicit `fileExtension` in `Publish.json` | Uses the configured value |
| Cocos Creator project without explicit `fileExtension` | Defaults to `bin` |
| Other non-Unity project with explicit `fileExtension` | Uses the configured value |
| Other non-Unity project without explicit `fileExtension` | Falls back to `fui` |

### Explicit CLI target overrides

`ofgui publish --project-type layabox` publishes for the Layabox target instead of only changing the project-type field. After reading the project settings, the command applies these target rules:

- the descriptor extension is `fui`
- atlas rotation is disabled so the output remains consumable by the current FairyGUI-Layabox runtime

Layabox-supported settings such as `includeHighResolution`, compression, atlas size, paging, and trimming remain project-configured. Without `--project-type`, the project-setting rules in the table above remain unchanged.

The Unity and Cocos Creator runtimes do not inflate binary descriptors, so those targets always emit uncompressed data. An explicit API or CLI request for `compressed=true` / `--compressed` fails publishing, and persisted `compressDesc` cannot override this target constraint. Layabox continues to use the project's compression setting.

The non-Unity binary publish contracts formally covered by the repository include:

- Layabox: sample projects use `binaryFormat=true` and `fileExtension="fui"`, producing `<package-name>.fui`.
- Cocos Creator: without explicit `fileExtension`, publishing defaults to `<package-name>.bin`.

Default extensions for other project types documented by the editor must not be treated as implemented OpenFairyGUI behavior. If a project-type rule is not implemented in the repository, it should be absent from the current implementation documentation or explicitly marked unimplemented.

## Editor reference matrix for `fileExtension`

This table preserves FairyGUI Editor's project-type rules as an index for future alignment. **It does not mean OpenFairyGUI currently implements publishing for every listed project type.**

| Project type | Result |
|---|---|
| Unity | Always `bytes` |
| Cocos2dx / Vision | `fui` when `binaryFormat=true`, otherwise `bytes` |
| Cry / Monogame / Corona | Always `fui` |
| CocosCreator | Defaults to `bin` when unset |
| H5 project | Defaults to `fui` when unset |
| Other projects | Defaults to `zip` when unset |

## High-resolution and branch-related properties

| Property | Meaning |
|---|---|
| `includeHighResolution` | Bitmask selecting `2x` / `3x` / `4x` resources |
| `branchProcessing` | Branch-processing mode |
| `branchPath` | Branch output path |
| `seperatedAtlasForBranch` | Whether branch atlases are output separately |

`includeHighResolution` is the bitmask for `2x`, `3x`, and `4x` resource switches: `@2x=1`, `@3x=2`, and `@4x=4`. The editor's `include2x`, `include3x`, and `include4x` are boolean accessors for those three bits.

Publishing only discovers and links existing `@2x` / `@3x` / `@4x` resources with the same path, branch, and type, such as `icon@2x.png` corresponding to `icon.png`. They are emitted as independent `image` or `movieclip` package items and referenced by the base item's high-resolution list. Publishing does not scale or enlarge the source bitmap to generate high-resolution resources.

The visible meanings of `branchProcessing` are:

| Value | Editor behavior |
|---|---|
| `0` | **Main includes every branch**. Output retains the main branch and all branch content and uses `path`. |
| `1` | **Merge active branch into main**. Output retains only the merged main and currently active branch. Main output uses `path`; non-main output uses `branchPath/<branch>` when `branchPath` is set. |

The visible meanings of `seperatedAtlasForBranch` are:

| Condition | Editor behavior |
|---|---|
| `branchProcessing=0` and `seperatedAtlasForBranch=false` | Main and branch resources may share the same atlas pages |
| `branchProcessing=0` and `seperatedAtlasForBranch=true` | Main and branch atlases are output separately; branch atlas names receive an `_branchName` suffix, such as `atlas0_dev.png` |
| `branchProcessing=1` | Branches are already merged in the output, so `seperatedAtlasForBranch` has no separate effect |

## Editor write-back behavior

When the editor writes `Publish.json`, current rules include:

| Item | Write-back rule |
|---|---|
| `branchPath` | Written only when non-empty |
| `fileExtension` | Written only when the project supports a custom extension |
| `includeHighResolution` | Written only when greater than `0` |
| `branchProcessing` | Written only when greater than `0` |
| `atlasSetting.maxSize` | Written when not `2048` |
| `atlasSetting.paging` | Written when `true` |
| `atlasSetting.forceSquare` | Written when `true` |
| `atlasSetting.allowRotation` | Written when `true` |
| `atlasSetting.trimImage` | Written when `true` |
| `compressPNG` / `jpegQuality` | Written only for projects that do not support atlases |

## Project write-back boundary

Component XML round-trips preserve supported attribute values and ordered child nodes without promising the source text's attribute arrangement. Attribute order carries no semantics; Gear, relation, extension overrides and list items still follow their respective child-order rules.

Restored images may omit `width` and `height` in `package.xml` so dimensions inferred from published resources are not presented as original declarations. Image reconstruction retains usable dimensions. This omission does not change write-back of declared dimensions in ordinary projects.

Generated font textures and glyph images follow their font within the same package and branch, with textures before glyphs and resource-ID ordering within each group. This does not change resource IDs, references or image contents.

Publish settings do not change the authoring-property semantics of `component.xml`. Project I/O independently preserves component root properties, root-component `customProperty` definitions, and `Button`, `Label`, `ComboBox`, `ProgressBar`, `Slider`, and `ScrollBar` instance-extension overrides on component references. See [Project XML Attribute Protocol](./project-xml-attribute-reference.md) for the corresponding XML contract.

The root `designImage`, `designImageForTest`, `pageController`, `showSound`, and `hideSound` fields are formal authoring properties; `designImageAlpha` defaults to `50`. The design reference must target an image resource, show/hide sounds must target sound resources, and `pageController` must name a controller in the same component. Label, ComboBox, and ProgressBar instance sounds use `sound` plus percentage `volume`; ComboBox also stores title color and popup direction through `titleColor` and `direction` (`auto` / `up` / `down`).

Layout, render order, scroll area, static items, and tree-behavior attributes for list and tree nodes are also read and written independently according to that XML contract. `renderOrder="arch"` uses `apex` for the apex child, while tree nodes preserve behavior through `treeView`, `indent`, and `clickToExpand`.

## Documentation boundary

| Item | Constraint |
|---|---|
| Focus | Real editor properties, defaults, and serialization rules only |
| Excluded content | No internal project types, field mappings, or implementation details |
| Boundary | This page describes the editor settings protocol itself, not how a particular project consumes those properties |

Project I/O preserves resource order in package descriptors. Component instance `<Button>` controller, page, checked, sound and volume, and `<Label>` prompt survive read/write. An omitted titleColor leaves the target unchanged; explicit black remains an override.

Label instances can write the verified prompt attribute, including an explicit empty string. Binary input settings with restrict, non-default maxLength/keyboardType/password, or a null prompt have no verified project XML representation; project writing rejects them with project_io_error before modifying files rather than discarding them.
