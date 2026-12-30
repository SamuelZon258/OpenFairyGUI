# Contract sources and operation discovery

Core's `UamTransactionOperation` and UAM models own parameter structure and transaction semantics. Backend's public signatures own session inputs, results and errors. CLI owns process JSON envelopes while reusing workflow result types. MCP owns only tool metadata, JSON transport conversion and transport budgets.

`pnpm contracts:generate` uses the existing TypeScript compiler to read those types and generate MCP structural schemas, the operation catalog, a contract snapshot, and the tables below. MCP reuses Zod to create validators from JSON Schema; Core does not depend on Zod. The read-only `pnpm contracts:check` verifies mapping completeness and generated-file drift through repository tests and `docs:check`.

## Read the current session model and resource bytes

Use `readSessionState({ sessionId, expectedRevision? })` to consume the complete current UAM, or `queryEntity` below for selected properties. The complete read returns a detached copy of state committed at the instant of the call: `project`, actual `revision`, `dirty`, `lastSavedRevision`, `readComplete`, `readDiagnostics` and `uamFidelity`.

`project` derives directly from Core's public UAM types, excluding only the formal `sourceBytes` field on each asset resource. It retains `sourcePath`, complete components and Reader-retained JSON extensions. Extension properties named `sourceBytes` are not recursively removed. Only this complete read-model output schema accepts unnamed object fields; declared fields retain their formal types, and transaction inputs and existing query contracts are unchanged. Reads do not revalidate references, normalize or repair projects, or expose internal Documents, locks, filesystems, caches or cleanup queues.

Call `readResourceBytes({ sessionId, expectedRevision, selector: { packageId, resourceId } })` for one asset resource's primary file bytes already held in the session. It returns the actual revision, selector and a detached `Uint8Array` (an integer array in MCP). It does not read disk, load auxiliary files or fill missing bytes. Components do not support this byte read.

```ts
const state = runtime.readSessionState({ sessionId });
if (!state.ok) throw new Error(state.error.code);
const bytes = runtime.readResourceBytes({
  sessionId,
  expectedRevision: state.data.revision,
  selector: { packageId, resourceId },
});
if (!bytes.ok) throw new Error(bytes.error.code);
```

Every resource read must carry the model's revision. `stale_read` returns both `expectedRevision` and `actualRevision`; discard that incomplete model/bytes collection and restart rather than mixing edit revisions. Reads neither wait for uncommitted transactions nor retain history or reserve a revision. Saves can update public `sourcePath`, dirty state and other bookkeeping without advancing the edit revision: sessionId + revision is not a permanent identity for identical complete raw UAM.

`readComplete` and `uamFidelity` report existing session flags faithfully. In-memory sessions can report `true` / `full` even without source bytes. These flags do not guarantee complete bytes, rendering or saving. Missing/closed sessions return `session_not_found`; other refusals use `session_read_failed.reason`: `invalid_query`, `not_found`, `ambiguous`, `unsupported_resource`, `bytes_unavailable`, `response_budget_exceeded` or `non_json_value`. Failure never returns truncated data as success.

| Budget | Limit |
|---|---|
| `read.sessionState.limits` | 4 MiB of compact JSON UTF-8 for complete `data`, depth 64, 500000 nodes; checked before cloning |
| `read.resourceBytes.maxBytes` | 1 MiB per primary file, checked before copying; empty byte arrays are readable |
| Both new MCP tools | 16 MiB per complete JSON-serialized `CallToolResult`, including compact text and structuredContent; excess returns `mcp_response_budget_exceeded` without changing Backend budgets or other tools |

Measurements using the repository's pinned fixtures follow (bytes; model means `readSessionState.data`, response means complete `CallToolResult`; request-ID length and similar metadata can slightly change totals). These informed separate model/resource reads, not a promise of unlimited project size.

| Project | Model JSON | Model MCP response | Largest primary file | Its resource MCP response |
|---|---:|---:|---:|---:|
| FairyGUI-Experiments | 15357 | 33882 | 460259 | 3254840 |
| FairyGUI-layabox demo | 938862 | 2049115 | 254483 | 1818508 |
| FairyGUI-unity UIProject | 1173851 | 2561306 | 350200 | 2049424 |
| FairyGUI-Editor ui | 2717892 | 5935515 | 18048 | 114842 |

## CLI machine output

Every business command and `docs` subcommand uses the same shape: `{schemaVersion:1,command,success:true,result}` on success, or `{schemaVersion:1,command,success:false,error:{code,message},result?}` on failure. `command` is the canonical path, such as `docs cat`; unknown top-level commands use `ofgui`. Invalid/incomplete validation and error/incomplete doctor responses retain the complete report in `result`; startup/read exceptions do not fabricate a result.

Exit codes are 0 for success, 1 for workflow failure, 2 for argument errors and 3 for incomplete validation. `--json` works before or after the command; stdout contains one JSON document and human logs go to stderr. Help/version remain text. Human mode keeps its reports and uses the same exit codes.

`packages/cli/src/contracts.ts` owns output types. Generation covers all command paths, including parser-only `ofgui`/`docs` failures. `test:repo` checks registration coverage and installed consumers validate actual outputs against generated schemas. Read `ofgui docs schema cli/validate --json` or `ofgui docs cat "cli/docs cat" --json`; the self-contained schema is in `result.text`. MCP exposes `openfairygui://docs/cli/{command}`, with spaces encoded as `%20`. Type collection adds no runtime Backend-to-CLI dependency.

## Design preparation

`ofgui design <sourceId> --json` and the opt-in `openfairygui_host_design` tool (`{sourceId}` only) call Backend Node's `prepareRegisteredDesign`. Use `createOpenFairyGuiMcpServer({ designHost })` or a trusted CLI preload setting `globalThis[Symbol.for('openfairygui.cli.designHost')]`. Use a registered ID of 1–96 letters, numbers, underscores or hyphens (counted by Unicode code point), never paths, links, credentials or grant arguments. CLI `result` and MCP `structuredContent` carry `DesignResult`; see `ofgui docs schema cli/design --json` and `getInstalledContractSnapshot().design.output`. This adds no Backend session method.

In the same instance of `@openfairygui/backend/node`, register a `DesignSource` in `designHost.sources`, call `grantDesign(source, permissions, authorized)`, then `prepareDesign(source.input, designHost)`. The input is `{kind, sourceId}` where `kind` is `intent`, `component`, `screenshot`, `lanhu` or `psd`. The agent turns natural language into explicit intent first. The host binds the actual input and adapter; there is no built-in vision model, online service or general PSD decoder. Adapters must supply only public layer text, identifiers and styles, never private data in these fields.

- The manifest declares version, source SHA-256, `unit: 'project-px'`, unrepresented `effects`, known `assets`, `fonts`, `availableFonts`, `offers` and required `access`. `inspect` is a free, local, read-only check. `read` must verify the actual input and return layers with integer `[x,y,width,height]`, unique IDs and parent IDs (`null` at roots). Supported styles are `font`, `fontSize` and `color`. Stale sources, unknown units, unsupported effects, missing parents and cycles block preparation. Providers must declare all known requirements even when `read` itself costs money.
- `cost`, `upload`, `network`, `generate` and `placeholder` are separate opt-ins. Hosts enforce actual budgets, outbound scope and usage counts. `authorized()` must remain live; adapters recheck `grant.current()` before deferred actions. Known independent gaps are collected before preparation. Revocation during a free read preserves known questions, not provider layers. A stale project selection blocks the whole batch without invalidating other aliases in a current index. A gap discoverable only after authorized reading stops further work without expanding permission or trying other sources.
- Each asset alias prefers project, design slice, designated library, generation, then placeholder. Ties require explicit selection. Project sources require a bound project host, the original query and an explicit `{key, identity}`. `shared: false` is not mutation authority. A confined `acquire` returns versioned RGBA8. Dimensions and pixel SHA-256 are checked; only generated content and placeholders may pin the first acquired digest. Placeholders stay labeled, not treated as final assets.
- `blocked` returns no partial layers or assets. On `prepared`, `layer.asset` matches `assets[].ref`; assets contain only an opaque reference, digest, dimensions and source. Hosts can recheck and copy pixels via `readPreparedAsset(ref, designHost)`. The memory stage holds at most 16 MiB per batch and 16 batches totaling at most 32 MiB of pixels per host. Eviction, renewed authorization or process exit requires fresh preparation. CLI handles cannot be read directly in another process. Preparation does not edit, save or grant subsequent use or publication rights.

### Reward popup preset

`composePopup(layers, assets, index)` in the Functions root returns `{request, blockers}`. Do not submit a blocked request. This preset accepts one confirmed base-branch root at `(0,0)` and six direct children in project pixels (confidence `1`). The host, **not** the provider, adds `root.popup: PopupBinding` after successful preparation:

- `packageId` and `name` select a root-folder component. A name occupied only on another branch is not vacant. Confirm an existing plain component with `resourceId`. For a populated one, supply `childIds` keyed by `background`, `slot1` through `slot3`, `claimButton`, `claimedMark`; identity, references and relative drawing order must agree. An existing `rewardState` must contain exactly `Locked`, `Claimable` and `Claimed`. Its published home must be `Locked` (first page by default or specific page ID). The editor selection does not count; dynamic home policies block composition. `roles` maps those roles (ordered `slots` tuple) to distinct layer IDs. Use one full background, three centered, equally spaced instances of one slot image, a Common Button with a direct `title` text field, and a mark image. The button layer supplies `style.color` (`#RRGGBB`) and optional Claimable text. Other styles need a different intent.
- The claim control and its direct title must be visible, with no Display binding excluding pages. The preset does not change artist visibility. An inner Text Gear on the title or a Text track targeting the Button owner or title conflicts with page captions and blocks title state edits. Missing `childIds` and missing grid approval are reported together.
- `button` and each `images[].reuse` carry the exact query and current `{key, identity}`. The host binds each project-image offer to its prepared `ref` and pixel `digest`; opaque handles alone cannot prove identity. All roles using the same physical image must agree on digest and dimensions. `suggestScale9` takes row-major RGBA8. It only suggests left/top/right/bottom insets for one opaque, solid center (at least 2×2) with unique boundaries. `null` requires review. `grid` must separately confirm the background `identity`, `ref`, `digest`, approved insets and `scope: 'resource'` for center tiling. An unresolved scope returns a candidate, not permission to write. Audit shared and external impact and revalidate the actual source, prepared handles, exact selections and grants before use and commit.
- `create.exported` is opt-in via the host's `exported` flag. Omission preserves defaults; an explicit mismatch blocks rather than changing an existing export. Account for public API impact when planning publication. For resource-backed children, `initial.position` (top-left) and/or `initial.size` (positive) are creation-only and exclusive with `layout`. `layout.crossOffset` sets the initial row Y or column X. Use integer pixels; stored positions include inherited anchor pivots, including the centered pivot of a scale-effect Button. Dimensions outside inherited min/max limits block placement. Replaying declarations keeps manual geometry. An explicit `set` still edits saved fields.
- Use `compileIntent` with the full current project for `states.rewardState.Claimed['claimButton.titleColor']`. It emits a native instance Color Gear change, not a shared button edit. Color tracks targeting the Button owner or its title block this edit. The outline comes from the existing page, Gear default or title stroke, in that order. Check that the intended controller and page already exist for a local edit; do not resubmit a full preset to change one field. The [example](./examples.md#reward-popup) distinguishes staged, native and runtime evidence.

## Isolated authoring contract

`intent` is the request data from the [CLI example](./getting-started.md). The Node host configures allowed roots, separate private storage and an authorization version. Update `permissionId` whenever permission changes. Use an absolute `privateRoot` with an existing trusted parent. The host owns ACLs and retention. On POSIX an existing store must belong to the current user and deny group/other permissions. Links, overlapping storage and known session locks block staging.

```ts
import { runAuthoring, type AuthorHost } from '@openfairygui/backend/node';

const host: AuthorHost = { allowedProjectRoots: [projectRoot], privateRoot, permissionId };
const plan = await runAuthoring(projectRoot, { ...intent, mode: 'plan' }, host);
if (plan.status === 'planned' && plan.draftId) {
  const draft = await runAuthoring(projectRoot, { ...intent, mode: 'draft' }, { ...host, planId: plan.draftId });
  console.log(draft.status, draft.blockers, draft.draftId);
}
```

Only explicitly passing `createOpenFairyGuiMcpServer({ authorHost: host })` registers `openfairygui_host_author`. It accepts `{projectPath, request, planId?}` and returns the same `AuthorResult` in `structuredContent`. This authority is separate from the low-level runtime and publishing callback. Tool arguments cannot grant roots, permissions or output directories. Get the wire schemas from `getInstalledContractSnapshot().author` and the same snapshot's `$defs` in `@openfairygui/backend/docs`. The CLI wraps the result in `result`; see `ofgui docs schema cli/author --json`.

`planned` retains a plan record only. `staged` means saved and reopened on a copy. `unchanged` produces no new draft. `blocked` returns `blockers` and retains a recovery ID for edit-stage failures. None of those statuses proves success; a blocked finalization can already have installed changes. The plan handle binds the canonical project, raw source set and bytes, authorization, tool versions and request excluding mode (preserving order, including pages). A `planId` never grants access. Replan when stale.

If scratch cleanup fails, the original `blocked` or `unchanged` status remains and `evidence` includes `scratch_cleanup_failed`. In this case `draftId` is only a host cleanup locator for this call, not a plan or staged candidate. Passing it as `planId` is rejected without a matching `planned` manifest.

Only the trusted host should call `stageAuthoring` directly for a `Draft` containing the copy path, plan, baseline and candidate digest, or a non-staged result. The host can inspect `manifest.json` and any retained `project` copy under the ID in private storage. A blocked copy is for recovery inspection only, not a verified draft.

### Authorized workflow

- `runAuthoring(projectPath, request, host)` defaults to an edit with verified publication, as does explicit `mode: 'publish'`. No changes means `unchanged`, not a rebuild. `save` commits only the source changes. Both require the [workflow host](../editor-publish-settings.md) and any policy-required preview. Explicit `preview` requires `host.preview`, works only on a copy and returns `previewed`, not `committed`. `plan` and `draft` do not escalate even with a workflow host.
- `runSavedPublish(projectPath, host)` is a separate request. MCP opts in separately with `savedPublishHost`, registering `openfairygui_host_publish` with only `{projectPath}`. Do not combine verified publishing with the legacy `publish` callback. Default stdio exposes neither host tool. Author registration without workflow authority cannot gain it later; register a new server to grant it.
- A trusted CLI launcher can preload an `AuthorHost` at `globalThis[Symbol.for('openfairygui.cli.authorHost')]`. No intent, flag or profile can supply a module. With that host, `publish` rejects overrides, including package filters and `--no-plugins`, and returns the same `AuthorResult` in the envelope. Without the host a profile blocks even if malformed. Without either, legacy native `publish` still returns `PublishNodeResult`.
- Only `status: 'committed'` reports normal commit success. `changes` lists logical roots, relative files and actions. Retain `commitId` for host recovery and `draftId` for the private candidate. On a blocked commit, check `outcome` before any retry: even `committed` can accompany a failed release; `unknown` requires investigation. `unrecovered` lists only authorized planned files with root, role and relative path. `additional_private_conflicts` directs the host to the private record. Recovery by ID is not a model-supplied file operation.

## Discover exact parameters

MCP `resources/list` exposes `openfairygui://contracts/operations`, listing operations and their schema URIs. Read `openfairygui://contracts/operations/{kind}` through `resources/read`, for example `openfairygui://contracts/operations/addComponent`. Each schema includes all reachable `$defs` and requires no repository source.

Each Backend tool in `tools/list` has input/output schemas derived from its method instead of a shared loose result. The tool's `openfairygui/contractDigest` metadata, operation catalog, and table digest identify the same generated snapshot. Parameter or annotation changes fail checks if the snapshot or bilingual tables are stale.

The generated catalog lists all Backend methods, not just the tools registered by default. [Saving one component](#save-one-component) requires separate host opt-in. Use `tools/list` to discover what is actually available.

Discovery reuses existing Zod draft-07 `definitions` and local `$ref` support instead of expanding repeated transaction subtrees. Each schema contains every reference target and needs no network resolution. Calls retain the original Zod validators and budget checks; this changes transport representation without adding or omitting fields. Installed contract/individual-operation documents still provide draft-2020-12 `$defs`.

The `apply_transaction` / `preflight_transaction` descriptions show a minimal `kind`-discriminated operation and point to the catalog and per-kind schema URIs above. When a `kind`-tagged union fails validation, MCP reports only the issues of the branch selected by the input `kind`, with full paths; operation-branch messages append `openfairygui://contracts/operations/<kind>`. A missing or unknown `kind` yields one `invalid_value` issue at the `…kind` path whose `values` and message list every valid kind, plus the per-operation schema URI template for operations. Other unions keep Zod's original issue; direct `callOpenFairyGuiBackendTool` calls throw the same issues. See [agent evaluations](./agent-evaluations.md) for actual client discovery and execution checks.

## Query current entities

`queryEntity` / `openfairygui_backend_query_entity` uses the existing read service and returns `sessionId`, the actual `revision`, `target`, and `entity`. For example:

```json
{
  "sessionId": "current session ID",
  "target": {
    "kind": "displayNode",
    "selector": { "packageId": "pkg001", "componentResourceId": "cmp001", "displayNodeId": "n1" }
  }
}
```

Projections are fixed, without arbitrary field expressions. Supported kinds are advertised in `read.entityQuery.kinds`:

| target.kind | Formal selector | entity.properties |
|---|---|---|
| `project` | No selector; target is only `{ "kind": "project" }` | `projectId` and complete project `settings` |
| `package` | `packageId` | Package `id`, `name` and complete `settings` (`compressPNG`, `jpegQuality`, `publish`) |
| `resource` | `packageId`, `resourceId` | Identity, name, path, export/favorite/branch fields, plus existing filenames, dimensions and image/movieClip properties; no source bytes, sourcePath, arbitrary metadata or component contents |
| `component` | `packageId`, `componentResourceId` | Component `size`, `properties`, `customData`; excludes displayList, controllers and transitions |
| `displayNode` | `packageId`, `componentResourceId`, `displayNodeId` | Formal UAM node properties, including modeled references, relations and gears |
| `controller` | `packageId`, `componentResourceId`, `controllerName` | Complete `UamControllerModel`, including selection, home-page settings, pages (IDs/names/remarks) and actions |
| `transition` | `packageId`, `componentResourceId`, `transitionName` | Complete `UamTransitionModel`, including playback settings, fps and ordered items (target references, start/end values and more) |

`updateProjectSettings` and `updatePackageSettings` replace complete settings snapshots. Query the corresponding `project` or `package`, copy `entity.properties.settings`, change only requested fields and retain all other nested settings and optional fields. Submit the complete `settings` with the queried revision; package settings also require the original `packageId` selector. After `stale_write`, query and replan to avoid overwriting other edits with an old snapshot. Settings queries share the same response budgets as other entities.

Queries leave the project, revision, dirty state, cache and business events unchanged. Results are deeply detached from the session. Controllers and transitions use exact, case-sensitive names scoped to the selected component, not invented IDs or fuzzy matches. Identical names in different components do not conflict. Invalid structure, missing entities and non-unique identities within the selected scope return `entity_query_failed` with `reason` set to `invalid_query`, `not_found` or `ambiguous`; closed/missing sessions return `session_not_found`.

`updateController` and `updateTransition` accept complete snapshots, not partial patches. Copy queried `entity.properties` and change only requested fields; preserve page IDs/order/remarks, actions, item order and target references. Submit the original selector and queried revision. Updates preserve untouched page remarks and the transition's position in its component. After stale_write, query and replan the complete snapshot instead of blindly substituting a revision. A successful query does not prove references are valid; preview and validation remain separate. Gears already come with displayNode queries and need no separate tool.

Transition item `startValue` / `endValue` retain Core's `unknown[]`; queries do not infer action types or coerce numbers. The current XML reader reads CSV values as string arrays: numeric `[120, 64]` saves and rereads as `["120", "64"]`. Preserve untouched representations and compare acceptance against the authoritative saved/reread result.

Compact JSON `data` is limited to 262144 UTF-8 bytes, traversal depth 32 and 100000 nodes, advertised under `read.entityQuery.limits`. Properties are never truncated: excess returns `response_budget_exceeded`, and non-JSON values return `non_json_value`, as `entity_query_failed.reason`. Checks run before cloning; MCP envelopes and text copies are outside this data budget.

## Change an image reference

Use `attachDisplayNode.node.resource` to insert an image. On an existing image, `setDisplayNodeProps` with `props: { resource: { packageId: "B", resourceId: "icon" } }` replaces the entire reference. Omitting `packageId` selects the component’s own package, not the previous target. Other node kinds reject this field.

An incoming image snapshot can omit `fileName`; if supplied, a new hint must match the package-relative path. Appearance edits preserve existing hints, including stale ones. Retargeting or renaming refreshes existing hints only for the matching package and image ID. An unchanged checked name-based URL must still resolve uniquely to the same package and resource IDs after image renames. If a name changes, update the consumer in the same transaction. It does not perform a general reference migration.

## Moving resources and migrating to Backend 4.0.0

Read a copy with `readProjectAsUam(io, path, { hydrateResourceBytes: true })`, then call Functions’ `planResourceMove(project, { source: { packageId, resourceId }, destination: { packageId, path }, external })`. `external` is a host finding. Only `clear` can produce operations. `unknown`, `referenced` or any other blocker yields empty `operations`. Review the package-qualified identity changes and consumers in `references` and inspect `blockers`. The plan neither writes nor authorizes changes.

Use `moveResource` within a package. An independent component with no reference changes and an unchanged path can use `moveComponent`. Cross-package `relocateResource` takes only `selector` and `destination` (plus the common optional `opId`). It preserves the ID, not the package. Use safe paths such as `/`, `/icons` or `/icons/`. The native image resolver accepts either folder spelling; the move preserves it for an exact inverse. Migration covers images and components; cross-package targets must be exported and included. Resolvable direct references, existing file hints, URLs, icon gears, lists, instances and Icon transitions change together. Stop on destination conflicts, missing bytes, cycles, affected branch variants, ambiguous URLs or unsupported references. Submit multiple moves in **one batch** using their original identities, without unrelated edits. `moveResourceFolder` still handles empty folders only. Preview the whole batch rather than applying individual plans separately.

Bare list/tree `src` IDs must keep the same local target. Move the owner and its target together or stop. A bitmap font's `img` glyphs also require local images. Image transfers stop if the source or destination package has unprovable bitmap glyph data or a required image would leave its font. With `includeHighResolution` enabled, move the linked images together. A partial move must not lose, acquire or rebind an enabled `@2x`, `@3x` or `@4x` slot. The planner checks name-based URLs and implicit image branches against both the current names and the names reconstructed from filenames after reopening.

**Breaking change:** The Backend denies all three moves by default, including raw legacy operations, memory sessions, default CLI and MCP. Hosts use `BackendRuntimeOptions.verifyResourceMove` to review `phase`, `sessionId`, `revision`, the actual `fileSystem` / `fairyPath`, operations and a detached projected project. Independently check external usage in code, other projects and other consumers. Return `unknown` if uncertain or `referenced` if in use. Only explicit `clear` permits the operation. Missing or throwing verifiers block it. Never copy this finding from model input. Core transformations do not authorize writes; do not expose direct Writer access as an alternate commit path.

Preflight, apply, save and materialization check the current revision. For sessions with moves supply `expectedRevision` explicitly, require full fidelity, `valid` and `complete: true`, and use `runProjectWriteTransaction` for persistence. Move records survive later edits and saves for the session, including rechecks on export. Removing and adding the same ID across packages in either order in one session is refused, including package snapshots. In the same package, removing and restoring an ID at a different location is also refused, even across revisions. Restoration at the original location remains possible. On `resource_move_blocked`, keep originals and ask the host to investigate; never delete references to proceed. A file session tracks the exact imported component filename separately from its `.xml` output. Save and materialization stop before overwriting an unrelated case-distinct file. Staging checks new targets for existing files and rolls back failed writes or source removals. Close and reopen to verify after saving. Cross-session history, external usage inventory and concurrent changes remain host responsibilities.

Only for disposable isolated storage, the host may explicitly set `isolatedScratchFileSystem`. The exemption covers legacy moves bound to that **exact adapter instance** only, never unbound sessions, `relocateResource` or export to another adapter. Never use a real workspace adapter for scratch. A scratch move whose original bindings cannot be proven makes that session non-exportable, even with external clearance.

## Preview a transaction

`preflightTransaction` / `openfairygui_backend_preflight_transaction` accepts the same `{ sessionId, expectedRevision, operations }` as `applyTransaction`. This is not merely a support check: Backend's `AuthoringService` checks the revision in its existing per-session exclusive queue, deeply copies the project and source bytes, calls the authoritative `applyUamTransactionAppAsync`, then discards the resulting project.

Success returns `ok: true` with `data` containing `sessionId`, `baseRevision`, `projectedRevision` (after applying, not reserved), `mode: 'execute-and-discard'`, `impact` and `persistence`. Failures preserve transaction `error.code`, `stage`, operation locations and `meta.diagnostics`. `meta.revision` identifies the evaluated baseline; missing/closed sessions return `session_not_found`, and revision mismatches return `stale_write`. Inputs are copied before queuing, including detachment of SharedArrayBuffer-backed bytes.

Neither success nor failure changes the authoritative project, revision, dirty state, pending file cleanup, caches or business events, or writes to disk.

`impact.entities` compares current and projected formal UAM: each entry has an exact `target`, `change` (added/removed/updated) and changed top-level `fields`, without property values or source bytes. Packages and the project have their own targets. Parent collections compare ordered IDs/names; nodes, controllers and transitions compare their own properties separately. Reference normalization/rewrites performed by execution appear too, not just input selectors.

`impact.files` serializes both UAM snapshots through the real ProjectWriter in memory, then compares file contents and empty directories, returning project-relative `path`, `kind` and `change`. This is a current-revision-to-projection model diff, not cumulative dirty changes since the last save, a disk inventory, actual write list or deletion authorization. When `saveSession` writes, it rewrites the full project and cleans controlled files under its path policy.

The existing pre-transaction snapshot may contain the invalid reference being repaired; its materialization is used only for in-memory comparison. The projected snapshot remains strictly validated. Core `materializeUamProject` validates by default; explicit `{ validate: false }` is for inspecting invalid snapshots only. `writeProjectFromUam`, Backend Save, and Materialize never skip validation. Snapshots that cannot be represented or serialized still return `projection_failed`.

`persistence.requiredAfterApply` is true (even an empty SDK batch advances revision and marks dirty). Storage-bound sessions suggest `saveSession`; memory sessions with only a runtime adapter need explicit host-supplied `materializeSession.storage`; unavailable adapters or unsupported UAM fidelity require `host-action`. `writeVerified` is always false. In-memory serialization failures return `transaction_preview_failed.reason: projection_failed`; more than 2000 impact entries or 262144 UTF-8 bytes of compact `data` JSON returns `response_budget_exceeded`. No truncated success is returned.

Recommended flow: discover IDs with the outline → queryEntity for current properties and revision → preflightTransaction → applyTransaction with the same batch → validateSession → saveSession. See the executable [revision-checked edit, save and reread example](./examples.md#revision-checked-edit-save-and-reread).

A preview reserves no revision and does not guarantee later apply/save or publication. Apply must check `expectedRevision` again; if edits intervened, query and re-plan instead of treating an old preview as an authorization token. Preview reuses the current transaction execution path without adding project saves, file permission/target checks or publishing checks. In-memory sessions without a filesystem can preview too.

`authoring.preflightTransaction` advertises `mode: 'execute-and-discard'` `reservesRevision: false`, `impact: 'model-diff'` and summary `limits`. `read.entityQuery.kinds` advertises seven entity-query kinds, alongside complete formal [diagnostic recovery guides](./diagnostics.md). Read the current contract and capability schema versions from `getCapabilities`.

## Save one component

`saveComponent` saves only the selected component XML in the original project. It is not a transaction operation. Preview's `persistence.nextAction` still concerns the whole session. Suppose you edited A and B separately, validated revision 2 and have approval to save only B:

```ts
const saved = await runtime.saveComponent({
  sessionId,
  expectedRevision: 2,
  selector: { packageId: 'pkg001', componentResourceId: 'cmp002' },
});
if (!saved.ok) throw new Error(saved.error.code);
const { selector, written, revision, lastSavedRevision, dirty } = saved.data;
```

- All three fields are required. Use the original locked Node `openSession` import: no branches, a complete read, `full` fidelity, byte-for-byte canonical target XML and an original filesystem supporting `replaceComponentFile`. No `force`, target path or adapter override is accepted. After a full save or materialization writes the project, reopen it before using this method again.
- All session edits must be independent plain-text changes: use `setDisplayNodeProps` with only `props.text` on a `text` node. Neither old nor new text may contain `ui://`. Mixing in a visibility change, even on another component, blocks selective saving.
- On success, `data` includes `sessionId` and the fields shown above. Saving B returns `written: true` and leaves A unchanged on disk but pending in memory. `(revision, lastSavedRevision, dirty)` stays `(2, 0, true)` until a separately authorized save of A makes it `(2, 2, false)`. `lastSavedRevision` is the last fully saved session revision. Never auto-close a dirty session or fall back to a full save.
- Saving B again can return `written: false`: no file replacement or save events, and no proof the lock is still current. Replacement attempts use `componentSave.started`, then `componentSave.completed` or `componentSave.failed`. A successful replacement refreshes the cache at the same revision. See [diagnostics and recovery](./diagnostics.md) for failures.

In `getCapabilities`, `authoring.saveComponent` indicates SDK support only. `authoring.saveComponentRequirements` lists prerequisites, not session eligibility or permission. MCP hosts must explicitly set `toolPolicies.openfairygui_backend_save_component`. Each level must use own data properties, not accessors or inherited properties: `toolPolicies`, the named policy, and its `beforeCall` function and Zod `failureSchema`. A `save_session` policy does not apply. Bind approval to the operation, session, revision and component selector.

## Transport and semantic boundaries

- Core binary values remain `Uint8Array`. MCP represents declared input binary fields as integer arrays (0–255) and output binary fields as base64 strings and explicitly restores them through generated field paths. Replacement operations, resource/package snapshots, and imported projects share this conversion. A same-named `sourceBytes` field in arbitrary JSON metadata is not rewritten.
- Host objects are not tool inputs: `openProjectSession.storage`, `saveSession.fileSystem`, and `materializeSession.storage/fileSystem/targetPath` remain excluded. Host injection uses Backend APIs.
- Schemas preserve open fields declared by the actual types, including extension settings, resource metadata, and some dynamic values. They do not invent missing protocol definitions. Unknown fields on closed objects are rejected instead of silently dropped.
- Homogeneous fixed tuples (such as the four numbers in `scale9Grid` / `cornerRadius`) use a single `items` schema with equal `minItems` / `maxItems`. MCP discovery does not need positional item arrays; element types and exact lengths stay enforced. Heterogeneous tuples retain their per-position constraints.
- Inputs retain batch limits (1–1000), integer revisions, selector lengths, and aggregate node/depth/string budgets. General limits are depth 32, 100000 nodes, 10000 entries per array/object, 1000000 characters per string, and 256 per key. Only generated contract byte paths accept integer 0–255 arrays outside the general array-length and per-byte node limits; all byte fields together are limited to 8 MiB. Same-named fields in arbitrary metadata receive no exemption. Per-field schemas do not replace aggregate limits.
- Structural validity does not replace Core checks for references, resource content, field applicability, or legal operation batches, and does not guarantee execution or saving. MCP adds no second transaction kernel; preview only maps the authoritative Backend entrypoint.
- The same contract snapshot also generates Core's payload table (`packages/core/src/uam/generated/operation-payload-schema.ts`), so SDK transactions accept the same snapshot structure as MCP; transport limits belong to MCP only.
- Method-specific outputs preserve Backend error categories. Unhandled adapter errors use `backend_unhandled_error` without exposing internal exceptions. Structural schemas do not promise response budgets or diagnostic recovery policies.
- The MCP factory's `toolPolicies` declare a Host `failureSchema` and `beforeCall` check for selected tools. Checks receive detached validated wire input; returning `undefined` invokes Backend once with the original input (for `saveComponent`, only if the registered policy, callback and schema remain unchanged after approval), while a declared `ok: false` branch stops the call. Tool response budgets also apply to Host failures; Backend results always use the canonical schema. SDK discovery includes subsequently registered Host tools and policy output extensions, marked by `openfairygui/hostPolicy` metadata. The fixed contract digest and installed corpus describe only the Backend branch.

## Generated catalog

The tables summarize top-level parameters only; read schemas for nested fields and concrete results. SHA-256 identifies generated contract content, not a package version.

<!-- contracts:start -->
SHA-256: `bade6bca1992f30f5c0ae2093528571d9589721758f75b9ffaed2b7a4c7ae0af`

| Operation | Parameters (`?` = optional) |
|---|---|
| `updateProjectSettings` | `settings`, `opId?` |
| `updatePackageSettings` | `selector`, `settings`, `opId?` |
| `renameResource` | `selector`, `newName`, `opId?` |
| `moveResource` | `selector`, `toPath`, `opId?` |
| `relocateResource` | `selector`, `destination`, `opId?` |
| `setResourceFavorite` | `selector`, `favorite`, `opId?` |
| `setResourceFolderFavorite` | `selector`, `favorite`, `opId?` |
| `setResourceFolderAtlas` | `selector`, `atlas`, `opId?` |
| `setResourceExported` | `selector`, `exported`, `opId?` |
| `addResourceFolder` | `selector`, `path`, `branch?`, `favorite?`, `atlas?`, `opId?` |
| `renameResourceFolder` | `selector`, `newName`, `opId?` |
| `moveResourceFolder` | `selector`, `toPath`, `opId?` |
| `removeResourceFolder` | `selector`, `opId?` |
| `setImageResourceProps` | `selector`, `props`, `opId?` |
| `addResource` | `selector`, `resource`, `atIndex?`, `opId?` |
| `addBranch` | `branch`, `opId?` |
| `renameBranch` | `selector`, `newName`, `opId?` |
| `removeBranch` | `selector`, `opId?` |
| `addPackage` | `package`, `atIndex`, `opId?` |
| `renamePackage` | `selector`, `newName`, `opId?` |
| `removePackage` | `selector`, `opId?` |
| `addComponent` | `selector`, `component`, `atIndex`, `opId?` |
| `removeComponent` | `selector`, `opId?` |
| `moveComponent` | `selector`, `toPackageId`, `toIndex`, `opId?` |
| `replaceResourceBytes` | `selector`, `sourceBytes`, `opId?` |
| `removeResource` | `selector`, `opId?` |
| `setDisplayNodeProps` | `selector`, `props`, `opId?` |
| `setComponentProps` | `selector`, `props`, `opId?` |
| `attachDisplayNode` | `selector`, `atIndex`, `node`, `opId?` |
| `detachDisplayNode` | `selector`, `opId?` |
| `addController` | `selector`, `controller`, `opId?` |
| `updateController` | `selector`, `controller`, `opId?` |
| `removeController` | `selector`, `opId?` |
| `addTransition` | `selector`, `transition`, `opId?` |
| `updateTransition` | `selector`, `transition`, `opId?` |
| `removeTransition` | `selector`, `opId?` |
| `addLookGear` | `selector`, `gear`, `opId?` |
| `updateLookGear` | `selector`, `gear`, `opId?` |
| `removeLookGear` | `selector`, `opId?` |
| `addGear` | `selector`, `gear`, `opId?` |
| `updateGear` | `selector`, `gear`, `opId?` |
| `removeGear` | `selector`, `opId?` |

| Backend method | MCP tool | Parameters | Read-only hint |
|---|---|---|---|
| `getCapabilities` | `openfairygui_backend_get_capabilities` | — | `true` |
| `openSession` | `openfairygui_backend_open_session` | `projectPath` | `false` |
| `openProjectSession` | `openfairygui_backend_open_project_session` | `project`, `sessionId?`, `canonicalProjectPath?`, `canonicalPathKey?` | `false` |
| `getSession` | `openfairygui_backend_get_session` | `sessionId` | `true` |
| `getProjectOutline` | `openfairygui_backend_get_project_outline` | `sessionId` | `true` |
| `queryEntity` | `openfairygui_backend_query_entity` | `sessionId`, `target` | `true` |
| `readSessionState` | `openfairygui_backend_read_session_state` | `sessionId`, `expectedRevision?` | `true` |
| `readResourceBytes` | `openfairygui_backend_read_resource_bytes` | `sessionId`, `expectedRevision`, `selector` | `true` |
| `validateSession` | `openfairygui_backend_validate_session` | `sessionId` | `true` |
| `preflightTransaction` | `openfairygui_backend_preflight_transaction` | `sessionId`, `expectedRevision`, `operations` | `true` |
| `applyTransaction` | `openfairygui_backend_apply_transaction` | `sessionId`, `expectedRevision`, `operations` | `false` |
| `saveSession` | `openfairygui_backend_save_session` | `sessionId`, `expectedRevision?`, `targetPath?`, `force?`, `mode?` | `false` |
| `saveComponent` | `openfairygui_backend_save_component` | `sessionId`, `expectedRevision`, `selector` | `false` |
| `materializeSession` | `openfairygui_backend_materialize_session` | `sessionId`, `expectedRevision?`, `mode?`, `reason?` | `false` |
| `closeSession` | `openfairygui_backend_close_session` | `sessionId` | `false` |
| `getEvents` | `openfairygui_backend_get_events` | `sessionId`, `after?`, `limit?` | `true` |
| `getCacheSnapshot` | `openfairygui_backend_get_cache_snapshot` | `sessionId` | `true` |
| `refreshCache` | `openfairygui_backend_refresh_cache` | `sessionId`, `reason?` | `false` |

| CLI command | Installed output schema |
|---|---|
| `publish` | `cli/publish` |
| `design` | `cli/design` |
| `restore` | `cli/restore` |
| `validate` | `cli/validate` |
| `author` | `cli/author` |
| `inspect` | `cli/inspect` |
| `tx` | `cli/tx` |
| `tx preflight` | `cli/tx preflight` |
| `tx apply` | `cli/tx apply` |
| `ofgui` | `cli/ofgui` |
| `docs` | `cli/docs` |
| `doctor` | `cli/doctor` |
| `backend-capabilities` | `cli/backend-capabilities` |
| `docs ls` | `cli/docs ls` |
| `docs find` | `cli/docs find` |
| `docs cat` | `cli/docs cat` |
| `docs diagnostic` | `cli/docs diagnostic` |
| `docs schema` | `cli/docs schema` |
<!-- contracts:end -->

Unsupported TypeScript constructs fail generation instead of becoming arbitrary payloads. New methods must appear in both Backend capabilities and MCP metadata; operations come directly from the Core union. After editing, run `pnpm contracts:generate` and `pnpm check:ci`. See the [development guide](./development.md) for verification scope.

One-shot CLI transactions: `ofgui tx preflight <project> --ops ops.json --expected-revision 0 --json` previews; `ofgui tx apply <project> --ops ops.json --expected-revision 0 --json` previews, applies, fully validates, saves and closes under one lock. Each invocation starts a fresh session at revision 0; a prior command revision is not a disk version token. Use Backend/MCP for persistent sessions. Failed validation prevents saving; exit discards in-memory edits. Save recovery paths remain in result.save. MCP binary output is base64 in structuredContent.backendResult; input bytes remain generated arrays.

Failed MCP calls include a bounded text summary of the primary error code, message and nested diagnostic codes for clients that omit structured errors; the complete result remains in `structuredContent.backendResult`.

Labels and Label component instances use inputSettings for the full input override: null means no input block; an object retains nullable promptText/restrict, maxLength, keyboardType and password. getInstancePromptText/setInstancePromptText are convenience accessors over this formal object.
