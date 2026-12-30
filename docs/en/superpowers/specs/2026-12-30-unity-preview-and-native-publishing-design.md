# Preserving legacy references, previewing in Unity and publishing natively

> Design proposal · 2026-12-30 · For review. These are delivery goals, not installed tools. For current behavior see [project validation](../../project-validation.md), [contracts](../../guide/contracts.md), [preview examples](../../guide/examples.md) and [publish plugins](../../publish-plugins.md).

## 1. Goals and approaches

An agent editing an existing panel needs to see the **current unsaved version** and save an unrelated change despite an old broken controller reference. Publishing a configured project by path should generate Unity assets and code according to its existing rules. Routine use must not require FairyGUI Editor, its command-line subscription, Unity Editor, a running game project or another model service.

This proposal revises the choices for this workflow in sections 5–7 and 9 of the [headless authoring design](./2026-12-29-headless-authoring-design.md). P0–P4 below are **local delivery milestones**. They neither renumber the earlier plans nor count previous experiments as acceptance. Keep the existing Web and explicit `official` paths without extending, depending on or silently switching to them. Projects explicitly requiring a different publisher must confirm migration first.

| Problem | Decision | Alternatives and cost |
|---|---|---|
| Saving legacy projects | Compare diagnostic identities; preview and authorize repairs separately | Ignoring everything admits new defects. Silent cleanup changes behavior. The same decision must hold across multiple validation points. |
| Seeing the result | Standalone Windows x64 Unity Player with a pinned FairyGUI-unity SDK | Coordinate sketches do not establish layout. Web can differ from Unity. Driving a live game disrupts development. We take on player maintenance and asset mapping. |
| Publishing | `native` packaging with an equivalent generator maintained in the game repository | Official CLI publishing needs a subscription. Recreating the whole editor plugin API in Node or Unity is expensive. Accept re-adaptation when rules change. |

**Leaving the original plugin untouched does not mean executing it.** Analyze the original FGUI plugin read-only; it remains usable in the original editor. This path does not load it, recreate the editor environment, edit game logic or change data tables. Unity is for preview, not publishing.

## 2. Three separate operations

```text
Locked session → read revision → render → preflight and apply → render again → authorize save and reread
Saved project  → authorized host creates isolated candidate → render or trial publish → inspect → authorize commit
Diagnostics    → select issue → inspect repair diff → authorize apply → validate again → authorize save
```

- Session rendering is a new read-only capability. `preflightTransaction` still reports impact, does not render and reserves no revision. Never substitute old disk content, save automatically, unlock a project or take over another session to obtain an image.
- Standalone host workflows still start from a saved, unlocked project. Stop on locks or outstanding edits. Never ship session preview packages, simulated values or degraded screenshots. Inspection, preview-only and save-only requests cannot cause a production publish.
- Resolve targets by project, branch, package ID, component resource ID and instance path where needed. Names must resolve uniquely. Return candidates on ambiguity, never take the first. The host controls authorization; a supplied path, an installed Skill or recognized project configuration grants no authority.

## 3. P0: Preserving an old defect does not make a new one valid

**Current gap.** `packages/core/src/uam/validate.ts` checks nonempty controller action `targetNodeId` values against the component's children. `preflight/projected-state.ts` compares some existing issues by path and message, but strict checks remain in the Document branch of `transaction.ts`, candidate materialization in Backend `transaction-preview.ts`, `authoring-draft.ts` and `persistence-service.ts`. Changing only the last save check cannot fix the workflow. The reported ID has not been reproduced in an authorized project. It establishes neither the cause nor official editor behavior.

### 3.1 Comparing and saving

1. After a complete, faithful read, the host records the locked source baseline and structured Core diagnostics. Initially allow only **pre-existing controller actions targeting a missing child** that can round-trip faithfully. Transitions, relations and Gears use the same classification mechanism but require separate samples, round-trip tests and rejection cases before admission. Never exempt an entire diagnostic code, matching message text or one special node ID.
2. Key by rule, branch, package, component, controller, action semantics and target ID. For actions without stable IDs, compare complete normalized actions and multiplicity, using transaction impact to verify ownership and order. Indices are for locating issues only. Reject ambiguous recreation, rebinding, reordering or duplicates. An unchanged issue count does not prove the same issues survived.
3. Compare each projection with the current accepted state, bounded by the source baseline. A resolved issue cannot be reintroduced later. Preview, failure and cancellation never advance the baseline. Recheck revision, disk inputs and cumulative impact at save. Advance the relevant disk baseline only after successful writeback and independent reread. Single-component saves cannot clear other pending edits or expand their existing scope.
4. Strict validation keeps all original diagnostics and the true `status` and `complete`. Report the operation decision, retained warnings, resolved items and blockers separately. A compatible save does not mean strict validity. The new workflow uses this narrow rule by default; older calls without the capability stay strict. Share the decision across both Core execution paths and Backend staging, preflight, apply, writeback and reread. Do not disable validation globally or accept caller-supplied exemptions. Imports without a trusted baseline, save-as and restricted resource moves stay strict.

| Scenario | Expected result |
|---|---|
| Edit a title in the same component, move an unrelated node or edit another component; old action unchanged | Save with a located warning, reopen with the action intact and unrelated files untouched |
| Confirm a repair | Remove that diagnostic only; preserve other pages, actions, ordering and unrelated fields |
| A new node reuses a missing target ID, reactivating an old action | Not an automatic repair. Normal creation picks an unused, unreferenced ID. Explicit reuse requires separate rebinding confirmation |
| Delete a referenced node, swap one missing target for another, duplicate a dangling action or reintroduce it | Reject the offending batch without advancing the revision or writing files |
| Incomplete read, fidelity loss, corrupt source, lock conflict, unsafe path, external edit or stale revision | Still block and preserve pending work and recovery information |

### 3.2 Decide repair, preview and publish independently

The disappearance of a diagnostic does not establish repair intent. Inspection is read-only. For a selected issue show the owner, original action, proposed diff and risk. Allow an explicitly verified replacement target or confirmed deletion of that action. Do not guess a nearby node, clear a target as a substitute for deleting an action or fix unrelated issues. Generate official UAM operations from the latest complete controller snapshot, using the preflight base revision and transaction authorization. Replan on drift. Report only if no safe operation exists.

Permission to save does not authorize preview or publish. Determine impact on selected packages, dependencies and shared outputs first. Warn only if a legacy issue provably has no effect on those outputs. Unknown impact, missing required resources or corruption block the affected build. Skipping a specific invalid action in a temporary model requires paired source, output and runtime evidence for that target and version demonstrating no side effects. Show the diff and strictly revalidate. **Initially assume no dangling action is safe to skip.** A blocked preview build explains why without preventing an independent compatible save.

## 4. P1–P2: Show the agent its current edit

`examples/unity-preview/Runtime/PreviewProbe.cs` is a probe for a fixed example, not an installable general player. Reuse existing staging, manifests, frame records and diagnostics. Add a standalone Unity project and trusted Node host. The full distribution includes the matched player. Building the distribution requires an appropriately licensed Unity build environment; consumers do not need one. The first release does not connect to a running game.

### 4.1 Capture request and response

- Session requests specify `sessionId`, `expectedRevision`, target, viewport and state. Under the exclusive session queue, Backend verifies and detaches the model and required bytes. Saved-project candidates bind to the original draft identity. Render a separate snapshot without holding the edit queue. Recheck candidate content, resource manifest, authorization and revision before delivering a current result. Mark stale results explicitly. Preserve independently identified captures for before/after comparisons; a prior revision number does not imply historical snapshot access.
- Build temporary Unity packages for the target and dependencies in isolation with project publishing plugins and code generation disabled. Supply only manifest packages, textures, fonts and approved assets. Do not resolve missing data through the game directory, network or arbitrary scripts. The host controls temporary storage, process identity, transport and result isolation. Callers cannot supply executables, commands or arbitrary output paths.
- Return PNGs in MCP image content blocks along with capture ID, candidate and manifest digests, revision, player and SDK identity, viewport, controller selections, sample times, simulated input, fidelity level and diagnostics. Report actual geometry, visibility, measured text, clipping and possible occlusion. Bounding boxes alone do not prove a click is blocked. When over budget, retrieve frames by capture ID or report the limit explicitly; never truncate silently, mismatch frames or return only a success string. CLI and SDK share result semantics with host-controlled image delivery. Keep logs out of protocol output.

### 4.2 Lifecycle and fidelity

Start on demand in the background with graphics enabled, exit after inactivity, and support an optional visible window refreshed against the latest applied revision. Recreate the panel and clear package registrations, caches, timers, input and simulated values between requests. Verify this by alternating same-name packages with different contents. Restart when cleanup cannot be established and never share across trust domains. On timeout, crash, revocation or window close, stop the job, discard late frames and release temporary resources. Never return the last good image. Retain existing fresh-player-per-point evidence requirements until reuse is independently proven equivalent.

| Result | What it establishes |
|---|---|
| Standard | Native components and nested instances rendered by the pinned SDK, not proof of game equivalence |
| Project-enhanced | Approved font, asset and trusted extension mappings with versions recorded; no game logic |
| Partial | Safe package with missing dynamic avatars, fonts or effects. Identify substitutions and affected nodes; inspect unaffected areas only. Never auto-adjust layout from placeholders or count this as exact verification |
| Blocked | Unsafe package, unavailable player, ambiguous input, incomplete capture or unverifiable image. Explain why without switching to Web |

P1 delivers current static state, requested viewport, nested components, before/after images and diagnostics. P2 adds root and nested controller combinations, transition samples, a visible window and preview data. Start a fresh instance, select pages, apply constrained overrides, seek the transition, then capture after layout settles and report effective values. Report conflicts when linked controllers make the requested combination impossible. Permit only structured text, manifest images, list counts and items, visibility, progress and similar data. Bound dimensions, counts, duration and bytes. Never write overrides to the model, change `dirty` or revision, or publish overrides.

## 5. P3: Adapt once, publish by project path

**Three input forms:** ordinary publishing uses only `projectPath` for a directory or `.fairy` file. Initial analysis may additionally identify an original plugin path; binding an existing adapter may supply its path. Canonicalize within authorized roots, verify links and real paths, and disambiguate multiple projects or plugins. The last two are onboarding inputs, not script execution arguments. The existing saved-project MCP publish host only accepts a project path and default stdio does not enable publishing. Advertise and authorize new onboarding capabilities separately. Package scope may follow existing policy. Paths cannot expand outputs or change publishers.

**Host prerequisites (proposed).** Reuse the explicit `openfairygui.json` policy and `PublisherLease` in [publish settings and execution constraints](../../editor-publish-settings.md). During onboarding the host approves the policy, adapter fingerprint and output root mappings. Subsequent path-only requests resolve an **approved binding**, not ambient file discovery as authority. The distribution provides onboarding and checks, not a general system sandbox. A trusted host provides execution isolation; report missing capabilities before launch. A Unity destination outside the source project requires separate root authorization. Jobs still write only to copies; the commit host maps manifest entries without rewriting source settings or relaxing path checks.

1. **Inspect read-only.** Following the distributed Skill, the calling agent inventories plugin entrypoints, dependencies, templates, settings, package selection, destinations and historical outputs. Do not load modules or upload code during inspection. Missing bindings require onboarding, not a silent switch to built-in templates.
2. **Generate a candidate.** Independently implement project rules using a generic SDK, templates and the `genCode` hook. Keep the adapter and portable configuration in the game repository, separate from the original plugin. Do not distribute execution trust, private absolute paths or credentials. OpenFairyGUI maintains only tools, public examples and the Skill, not project rules or a model service.
3. **Approve execution before isolated trials.** Show the diff, dependencies, inputs, outputs and required permissions. The host pins approved content and dependencies. Never execute untrusted code. A copied directory is not a sandbox. Use a restricted environment, empty output directories and explicitly injected approved native hooks, not automatic plugin discovery. Uncontrolled writes, missing dependencies, disabled code generation or an ineffective required hook block the run without fallback.
4. **Compare and confirm.** Replay unchanged inputs paired with historical outputs; no official CLI rerun required. Compare paths, the entire file set and code text. Allow only agreed CRLF/LF differences by default and retain original line endings. Check namespaces, classes, fields, types, URLs, Binder registrations and shared enums. Use independent expectations and changed-input examples, not generator output as its own oracle. Without a reliable pairing, or on conflicting files or uncertain ownership, deliver only isolated results and differences. Do not certify compatibility or overwrite production. Bind after user confirmation. Trusting execution, binding and committing production changes are separate permissions.
5. **Reuse or invalidate.** Fingerprint original plugin sources, transitive dependencies, templates, relevant settings, the adapter, its dependencies and tool contract versions. Normal UI edits trigger regeneration, not re-adaptation. Recheck before execution and commit. Rule drift, incomplete inputs or lost trust require fresh analysis, trial and confirmation. Neither a missing initial binding nor a lost adapter permits overwriting project output with a default generator.
6. **Publish.** Use fresh saved inputs. Distinguish load dependencies from packages needing regeneration; inspect shared files and reverse dependencies even for a single package. Independently derive expected changes for this candidate from approved rules so planned UI changes do not count as baseline drift. Reread resource package semantics, atlases and code separately. Binary identity is not required. Update only manifest-owned generated files, protecting handwritten code, `.meta` and unrelated assets. Retain exclusive rechecks, staging, per-file journaling, reread and failure recovery. Report unrecovered paths rather than success when rollback is unsafe.

## 6. Ownership and delivery

Core owns structured references, transactions and faithful round trips. Functions owns reusable repair planning, native publishing, adapter tooling and Node rendering integration. Backend reuses session, revision, permission, host and recovery services. Keep root entrypoints browser-safe. CLI/MCP map contracts only. The model cannot supply execution, trust or path policy. Version, generate and check capability and contract changes; synchronize installed documentation, the Skill source and bilingual guides. Leave transport details, timeout and budget values, directory layout and API names to the implementation plan without changing permissions or success criteria.

- [ ] **P0**: Faithful saves with old controller defects, rejection of new defects, independent repair preview, confirmation and reread. Do not wait for the player.
- [ ] **P1**: Standalone Windows x64 Player and session preview. A real MCP client receives before/after PNGs and diagnostics.
- [ ] **P2**: Controllers, sampling, mock data, enhanced and partial fidelity, visible refresh and isolation checks.
- [ ] **P3**: Public example covering onboarding, trust, diff approval, path-only reuse, fingerprint invalidation and recovery during production publishing.
- [ ] **P4**: Authorized real-project regression. Ship a full bundle with verified player version, licensing, dependencies and integrity; the slim bundle omits it and reports unavailable capabilities. Check installed Skill, CLI, MCP and SDK. This proposal is not release authorization.

## 7. Testability and acceptance

| Scenario | Positive and negative cases | Required evidence |
|---|---|---|
| Save and repair | Repeated issues, shifted indices, changed targets with equal counts, partial saves, stale revisions and write failures | Baseline and candidate identities, revision and dirty state, file diff, reopened actions; verify originals and recovery on failure |
| Unity preview | Public three-state reward panel and nested samples; check button labels, graying, marker and clipping. At 30 fps sample frames 0, 6 and 12. Cover long text, empty/full lists, wrong pages, missing fonts, stale package caches, disconnection and revocation | Per-frame capture logs, effective values and paired PNGs inspected independently in order. Compare a transparent first frame with the empty stage and a valid final frame. Click claims require actual input and receiver. Leave aesthetics to manual review; files or exit codes alone do not prove success |
| Code and assets | No unrelated diffs for unchanged input; only expected differences after one member changes. Single, multiple and all packages, plugin drift, missing templates, extra writes, concurrent conflicts and interruption | Independent historical reference, code and manifest diffs, package and atlas decoding, consumer compilation and loading, before/after checks on failure |

**Verification frequency (proposed).** Check permissions, fingerprints, independent output contracts, ownership and reread on every production publish. Consumer compilation and runtime loading are for initial project acceptance, requalification after rule changes and P4 regression, not default prerequisites on every publish. Honor stricter project requirements. Without consumer verification, do not claim project acceptance.

Start with distributable synthetic projects and isolated outputs. Actual player tests require graphics-capable Windows, a matching SDK and fonts. Mock hosts cannot replace real capture. Supply the real project path at invocation and authorize it separately. Keep private assets, original code and captures in the authorized environment. Explicitly mark unpaired or untested projects, platforms and plugins unverified; public examples cannot stand in for them.
