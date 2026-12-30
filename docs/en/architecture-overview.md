# OpenFairyGUI architecture

UAM is the public declarative authoring contract. Document / Property Graph is Core's internal materialization and protocol model. Imported files and read diagnostics determine source completeness; query, preview, save and publish are separate capabilities.

| Package | Ownership |
|---|---|
| Core | Formal properties, UAM, selectors, transaction semantics, XML/binary codecs and platform I/O |
| Functions | Stateless transaction results, validation, atlases, publishing and limited recovery |
| Backend | Sessions, locks, revision, storage coordination and read/authoring/runtime services; browser-safe root |
| CLI | Arguments, exit codes and JSON envelopes; calls Functions/Backend |
| MCP | Backend transport mapping, budgets, documentation and prompts; optional host-injected publishing |
| test-utils | Test helpers and pinned public fixtures |

Node capabilities use /node entries. Backend entries share runtime within each module format; ESM and CJS remain separate graphs without cross-format identity guarantees. Installed packages contain built entries, declarations and offline docs; CLI does not inline private dependency copies.

## Data flow

```mermaid
flowchart TD
    XML[Project files] --> Reader[Core Reader] --> Document[Document / Property Graph]
    Binary[Trusted binaries] --> Reader
    Document <-->|lift / materialize| UAM[UAM]
    Client[CLI / MCP / SDK] --> Session[Backend session and revision]
    Session --> Functions[Functions authoring] --> Transaction[Core transaction]
    Transaction --> UAM
    Session -->|saveSession| Writer[Core Writer] --> XML
    Session -->|saveComponent| Component[Core serializeComponentXml] --> Replace[Node replaceComponentFile] --> XML
    UAM --> Host[Node / Web publish host] --> Publish[Functions publish] --> Artifacts[Artifacts]
    Client -->|explicit host publish| Host
```

Transactions execute on private copies and commit only on success. Preflight executes and discards without reserving a revision. Backend serializes session operations; apply and save each check revision. Full model reads omit primary resource bytes, which have a separate revision-bound read API.

Functions' `indexProject(project, key)` rebuilds a project index from readable UAM, keyed by project ID, branch and digest. It separates the actual branch source `identity` from the `referenceId` used to refer to it. It records forward and reverse references and layout, text, controller and transition patterns. Explicit font, font size and text color in `settings.common` take precedence. The index stores no primary bytes, host credentials or thumbnail pixels. Query `findReuse` by `targetPackageId` and resource kind (`purpose`), optionally specifying name, capabilities, size and button mode. Pages use zero-based `offset` and contain at most five entries, ordered by usability, locality, reference count and identity. Unavailable alternatives carry reasons. Name ambiguity is determined across pages; nothing is selected automatically.

`referenceCount` includes `settingsReferenceCount` for resolved project settings URLs. These uses mark the resource as shared without inventing a resource owner in `consumers`. Saved references to external fonts remain in the index. Package cycle checks exclude exact font-field ID links that native publishing replaces with the font family name, not other links to the same package.

If an explicit style cannot be represented safely, `styleRestrictions` lists the affected settings by name. The index omits their values instead of inferring replacements. A package-only query cannot prove the owner branch of a cross-package, branch-only image. It also cannot promise a variant's capabilities or dimensions if the referenced base would instantiate differently. Such candidates retain their identity and restrictions but are not directly usable.

Backend Node's `readAuthoringIndex` opens a fresh saved-project session for the host-selected branch (empty for base) and checks the grant scope and source inventory. Before use, pass the original query and explicitly selected `{key, identity}` to `resolveReuse`. It rereads and validates the project and checks the same page, ignoring cached `usable` flags. Refresh after source, branch or authorization changes. Neither a match nor a thumbnail key authorizes reading assets, changing shared definitions or publishing; separate host grants and transaction checks still apply.

Design preparation is separate from editing. Functions validates structured layers, converted pixel rectangles and parent links. `inspectAssets` surveys needs and candidates; `prepareAssets` calls host staging only after all blockers clear. The Backend Node [design intake contract](./guide/contracts.md#design-preparation) binds a registered source, adapter, version, digest and live authorization, rechecking existing components and images in fresh sessions. CLI and MCP pass only registered IDs and do not receive host paths, credentials or raw pixels. This entry produces no edit operations.

Functions' `composePopup` is a pure preset, not a provider or another editor. A trusted host enriches only the prepared root layer with `PopupBinding`, checks the current index and grants, and sends the resulting ordinary request through `compileIntent`. The index includes package names and native child identities for explicit replay, not saved scripts or asset bytes. Core accepts a single component addition or its inverse alongside image-property snapshots. A transition can target an earlier attachment in the same component; a detach must not orphan a previously valid target of a retained track, including a saved transition not edited in the batch. Remove or retarget it explicitly. See the [reward popup](./guide/examples.md#reward-popup).

The Backend Node host coordinates high-level `author`: it copies only the selected `.fairy`, `settings`, `assets` and `assets_<branch>`, then uses Functions' `compileIntent` to produce one UAM batch in a private copy. CLI and explicitly enabled MCP use the same [isolated authoring contract](./guide/contracts.md). The host checks source and authorization digests in addition to session revisions. It requires byte-preserving source serialization, complete valid reports, actual differences matching projected target files and a reopened model matching the applied model. Noncanonical formatting can therefore block. Planning and staging run no project plugins. A copy is not a sandbox.

The authoring compiler checks native component dependencies by resource identity. It follows active scroll-pane resources. `clearOnPublish` clears only a Loader's base URL, not Icon Gear or nested overrides. The compiler conservatively checks all selectable pages and the default icon for pages without a value, not just the editor selection. It retains the base URL check for uncleared Loader3D nodes. This is static preflight, not runtime verification.

For [resource moves](./guide/contracts.md), Functions produces a read-only plan. Core projects the batch from original package and resource identities, sharing migration logic between native and Document transactions. Backend retains move records in the serialized session and requests independent host verification of external references at preview, apply and write. Core and the native atlas workflow share the BMFont parser. Staging rejects occupied new destinations. Cleanup compares against the last import or successful write for the exact adapter and resolved `.fairy` path. A storage binding, an intermediate revision or a failed write does not grant deletion rights. Model and tool inputs cannot provide authorization.

Reading, UAM validation and host decoding are separate layers. Invalid means definite errors; incomplete means missing data or capabilities. A full save stages project-owned files, rechecks identity and rolls back failures, preserving unrelated files; cleanup failures report retained backups. Path authorization, real file identity and locking belong to Backend/host, not MCP annotations.

[Saving one component](./guide/contracts.md#save-one-component) shares the session queue with apply, full save and close. Backend records source bytes at the original locked import and tracks pending text edits by component after successful transactions. After Core serializes and rereads the target XML for verification, Node rechecks lock ownership and the bytes of the `.fairy`, `package.xml` and target files. It replaces only that component, never the project directory. Saving does not increment the revision. While other edits remain pending, `dirty` stays true and `lastSavedRevision` does not advance.

Single-file replacement requires cooperating writers using the same lock, stable device and inode identities, and atomic same-directory rename. Nested mounts, including bind mounts, are unsupported. Checking and renaming is not an atomic compare-and-swap: it cannot exclude noncooperating writers or guarantee crash durability.

The project reader flags [unrepresentable resource attributes](./project-validation.md) before projection. Document and UAM retain the source locations across conversions and transactions. Functions reports incomplete validation, Backend enforces fidelity for both file and imported UAM sessions, and Core Writer refuses to write.

The separate [publish preflight](./editor-publish-settings.md) is read-only. Backend Node's `preflightPublish` uses the contained reader for the host-selected saved project and checks policy, grants, plugin inventory, isolation evidence and output paths. Functions' `planPublish` uses resource identities in a UAM snapshot to distinguish loading dependencies from rebuilding consumers. A plan is not an execution credential. This entry launches no publisher and changes neither low-level publishing nor Backend session methods.

Functions exposes `runPublisher` only through its Node entry. The trusted host supplies a one-use confined environment and execution grants. The adapter recomputes the draft digest and plan on the copy. `native` uses `publishNode`; `official` passes arguments only to the host’s confined process launcher. Once writers have stopped, the adapter records actual files and native binary-write events or a private official log reference. It neither verifies nor commits artifacts. A directory copy does not provide confinement.

Acceptance also lives in Functions’ Node entry. The host supplies `inspection` on the execution lease before dispatch. Under renewed read-only confinement, `inspectOutput` checks the raw inventory, reopens the candidate, decodes binaries and compares atlas pixels and generated APIs. `verifyOutput` consumes the original in-process evidence once, checking publisher events and the complete delivery list. Failure confers no file ownership. Even a successful verification grants no live write permission.

Functions Node separates strict standalone `captureWeb` from `collectWebObservations` for a bound Backend preview. The latter preserves complete failed samples for independent validation and diagnostics, not approval. The host binds a read-only candidate digest and temporary Web asset manifest digest and supplies a restricted browser and pinned runtime. The adapter copies and checks the bytes and writes [Web simulation evidence](./guide/examples.md) only to an isolated results directory. It grants no publish or commit authority.

Backend Node `bindPreview` pins the spec and trusted collector. `verifyPreview` checks the staged inventory, in-memory Functions Web conversion or verified Unity resources, and fresh runtime logs, pixels, input and layout. Exact Unity publication inspects the isolated candidate before preview and reuses it for commit. The public result contains only an image index and structured diagnostics, not private paths or raw frames. Load-only Unity dependencies come from a separate verified job for the same candidate. They are rechecked through promotion but never expand the output write set.

Only the Backend Node entry can combine an original staged draft with verified publications for a [file-by-file commit](./editor-publish-settings.md#node-commit-and-recovery). The host supplies fresh grants, exclusive access and one private journal on the target volume. The session queue serializes local calls; it does not exclude external writers. The journal records each intent before the change and advances ownership with the final result. A pending operation blocks another commit. This remains separate from ordinary session saves and the browser API.

Node `runAuthoring` connects these stages for explicitly authorized hosts. Before applying a batch it compares saved and projected UAM, checks policy and output scope and combines independent host blockers. It compares the staged model with that projection and reopens the result. Required preview evidence and inspected outputs must match the candidate digest. Save-only uses the same journal without publishing. `runSavedPublish` starts from a validated, unedited copy and uses only host-selected packages. CLI and opt-in MCP delegate to these Node functions; neither a plan nor a registered read tool grants write access.

Functions owns Node/Web publishing. Before writing, Functions resolves foreign image IDs using each target package’s branch plan and passes the mapping to Core for image child encoding. Default MCP does not publish. An injected publish callback owns authorization, output confinement and plugin policy without adding Backend methods. CLI tx opens a fresh session per invocation and previews, applies, validates, saves and closes under one lock; a separate preflight process does not preserve session revision.

Transaction preflight checks operation envelopes and selector literals in `preflight/operation-shape.ts`, constrained by canonical transaction types. `payload-schema.ts` checks snapshot fields against generated `uam/generated/operation-payload-schema.ts`: types, required and undeclared fields, finite numbers, tuples, bytes and cycles. It reports exact field paths with domain-owned diagnostic codes without MCP transport limits. Structural errors stop subsequent domain semantics checks. Diagnostic text uses `describeValue` to avoid converting caller objects; unexpected execution errors become `execution_failure`.

The contract generator emits the Core payload table from the same canonical snapshot as MCP; `scripts/contracts/payload-schema.mjs` owns this transport-independent projection. Core does not depend on Zod.

## Contracts and documentation

Core/Backend/CLI TypeScript types generate operation schemas and command envelopes. Backend/docs distributes the installed corpus. MCP compiles schemas lazily and checks input budgets before deep validation. Native binary output uses base64 and appears only in structuredContent; arbitrary JSON metadata is not converted to bytes. Host policy runs after input validation and before Backend invocation.

See [contracts](./guide/contracts.md), [validation](./project-validation.md), [diagnostics](./guide/diagnostics.md), [installed docs](./guide/installed-docs.md), [publish settings](./editor-publish-settings.md), [binary format](./fairygui-binary-package-format.md) and [plugins](./publish-plugins.md). Implementation entrypoints belong in [task recipes](./guide/task-recipes.md); verification in [development](./guide/development.md).
