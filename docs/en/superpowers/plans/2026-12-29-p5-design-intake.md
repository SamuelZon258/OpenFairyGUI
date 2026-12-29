# P5 Project Reuse and Design Intake Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create a three-slot reward popup from text, existing components, screenshots, Lanhu, and PSD files. Check all assets and permissions before starting, then limit subsequent edits to the specified page.

**Architecture:** Functions provides a rebuildable index and adapters for structured layers. The host manages asset access and authorization. All inputs ultimately compile to the `AuthorRequest` defined in [P2](./2026-12-29-p2-authoring-intent.md), reusing the commit workflow from [P3](./2026-12-29-p3-verified-publishing.md) and the preview from [P4](./2026-12-29-p4-runtime-preview.md).

**Tech Stack:** TypeScript, Node.js 22+, pnpm 10.14.0, AVA, and optional external design and asset providers.

**Spec:** [Design §§3–5, 7–10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- Do not connect to the network, upload data, use paid services, write placeholder images, or persist credentials by default. Local structured designs, text-based intent, and existing assets must remain usable without external services.
- Do not use user projects, Lanhu links, private styles, or specific component names as product defaults. `F` = `packages/functions/src/`, `B` = `packages/backend/src/`. Follow the root and package-level `AGENTS.md` files and limit each commit to its task.
- For each request, investigate all independent gaps first, then ask about them together in a single round. If an unforeseen failure occurs, stop and retain the draft. Never expand the scope of authorization on your own. Do not change shared definitions until the impact on other users of those definitions is clear.

## Review Focus

1. Reuse of a stale index across branches at the same path or after manual edits (T1).
2. Components that look alike but differ in export status, behavior, dimensions, or dependencies must not be substituted automatically (T1).
3. List missing images, missing fonts, costs, and permissions for external uploads together (T2).
4. Expired design links, asset content that changes after approval, and models without vision capabilities (T2).
5. Uncertain automatic nine-slice detection, duplicate generation, and single-page edits that overwrite manual layout work (T3).

---

### Task 1: Build a project knowledge index and explain reuse candidates

**Files:** Create `F/authoring/index-project.ts`, `F/authoring/find-reuse.ts`, and `B/services/authoring-index.ts`; modify `F/index.ts`; test in `packages/functions/test/authoring-index.test.ts`.

**Interfaces:** `indexProject(project:UamProject, key:IndexKey):ProjectIndex`, where `IndexKey` is `{projectId:string,branch:string,digest:string}`. `findReuse(index:ProjectIndex, query:ReuseQuery):Candidate[]` returns candidates with an exact identity, resource type, source, reference count, reasons for the match, restrictions, and an optional thumbnail index. The query accepts a target package, intended use, required capabilities, and a result limit.

- [ ] **1. Write tests.** `branch and content invalidate`: `t.notDeepEqual(main.key,variant.key); t.notDeepEqual(before.key,moved.key)`. `similar but private`: an unexported resource cannot be used directly across packages, `t.false(candidate.usable)`; if two candidates have the same score and name, return both rather than choosing the first. `explicit style wins`: `t.is(selected.fontSize,24)`, even if 20 is more common in the project.
- [ ] **2. Verify failure.** Run `pnpm exec ava packages/functions/test/authoring-index.test.ts` to show that a path or name alone cannot distinguish the two branches.
- [ ] **3. Implement.** Build the index from the readable model, capturing forward and reverse references, resource types, common layouts, fonts, colors, and patterns in controllers and transitions. Filter and apply a stable sort based on explicit project rules, intended use, and accessibility. Paginate large result sets, returning at most 5 items in the first batch. Generate thumbnails on demand and resolve candidates again against the current session before execution. Never treat the cache as authorization.
- [ ] **4. Verify success.** Rerun T1.2 and verify that candidate order and match reasons remain the same after discarding the cache. The index must not contain primary resource bytes or user credentials.
- [ ] **5. Commit.** `git commit -m "提供按版本失效的项目组件和样式索引"`.

### Task 2: Prepare designs and assets before editing

**Files:** Create `F/authoring/design.ts`, `F/authoring/assets.ts`, `B/services/design-intake.ts`, `B/runtime/design.ts`, and `packages/backend/test/design-intake.integration.test.ts`; integrate with `B/node.ts` and `B/services/authoring-run.ts`. Expose these inputs through `packages/cli/src/commands/author.ts` and `packages/mcp/src/server.ts`; extend the host tests in `packages/mcp/test/host-composition.integration.test.ts`.

**Interfaces:** `DesignInput` is the union `intent | component | screenshot | lanhu | psd`. The host injects `DesignProvider.read(input, grant):Promise<DesignLayer[]>` by input type. Layers carry identity, parent-child relationships, bounds, text styles, resource references, confidence, and source version. `prepareAssets(layers, index, grants):Promise<{assets:PreparedAsset[],blockers:Blocker[]}>`; `PreparedAsset` contains only a host reference, content digest, dimensions, and source. Use `DesignLayer = {id:string,parentId:string|null,bounds:[number,number,number,number],text?:string,style?:Record<string,string|number>,asset?:string,confidence:number,version:string}` in project pixels. Unknown units must block conversion. `prepareDesign(input:DesignInput, host:DesignHost):Promise<{layers:DesignLayer[],assets:PreparedAsset[],blockers:Blocker[]}>` binds local references, providers and grants in the host. CLI and MCP accept only a registered source ID.

- [ ] **1. Write tests.** `all questions before edit`: `t.deepEqual(codes.sort(),['asset_missing','cost_approval','font_missing','upload_approval']); t.is(chargedCalls,0); t.is(editCalls,0)`. `stale design`: if the downloaded version or digest changes, `t.is(status,'blocked')`. `nonvisual agent`: the same structured layers can be parsed without uploading an image. Use independent, fixed expected values for a small public PSD, the results of decomposing a screenshot into layers, and a sanitized Lanhu response. `same source across hosts`: `t.deepEqual(cliLayers,mcpLayers)`; verify the blocked state without a provider.
- [ ] **2. Verify failure.** Run `pnpm exec ava packages/backend/test/design-intake.integration.test.ts`. The test must fail if only the first gap is reported.
- [ ] **3. Implement.** The agent converts natural language into intent; local reuse goes through T1. Authorized providers convert screenshots, Lanhu designs, and PSD files into read-only layers and explicitly list any effects they cannot parse. Resolve assets in this order: project resources, slices exported from the design, the specified asset library, authorized generation, or explicitly requested placeholders. Keep read-only investigation, approval of costs and outbound transfers, actual downloads and generation, and digest pinning separate. Prepare assets only in a controlled area. If external services are unreachable and no local input is available, stop rather than fabricating layers.
- [ ] **4. Verify success.** Rerun T2.2 and use offline samples to verify the network-free path. Once authorized, test actual imports and missing permissions separately for each provider. Mark untested services as unverified; an offline response does not count as a successful live request.
- [ ] **5. Commit.** `git commit -m "在编辑前集中解析设计源、素材缺口和授权"`.

### Task 3: Create a popup from scratch and preserve manual edits

**Files:** Create `F/authoring/recipes.ts`, `examples/reward-popup/index.mjs`, `scripts/consumer/reward-popup.mjs`, and `packages/functions/test/authoring-recipes.test.ts`; modify `F/authoring/compile.ts`, `scripts/pack-smoke.mjs`, `scripts/consumer/runtime.mjs`, and `examples/README.md`.

**Interfaces:** `composePopup(layers:DesignLayer[], assets:PreparedAsset[], index:ProjectIndex): {request:AuthorRequest,blockers:Blocker[]}`. `suggestScale9(pixels:Uint8Array, width:number, height:number): {insets:[number,number,number,number]|null,reason:string}`. Use fixed inputs for the first example: a container 300 wide, three slots each 64 wide, gaps of 16, a shared button, and an 80×60 tileable background sample. Use the three states from design §3. Define raw pixels as row-major RGBA8; include the P2 `create` instruction for a missing popup.

- [ ] **1. Write tests.** `no guessing on ambiguous borders`: `t.is(ambiguous.insets,null)`; for known borders, `t.deepEqual(clear.insets,[8,6,12,4])`. `preserve manual edits`: replay adds no resources. Manually change the button’s X coordinate to 97, then change the text on the claimed page to gray: `assert.equal(button.x,97); assert.equal(otherPage.color,beforeColor); assert.equal(slotCount,3)`. Assert that there is only one shared button resource, one entrance transition, and one exit transition.
- [ ] **2. Verify failure.** Run `pnpm exec ava packages/functions/test/authoring-recipes.test.ts`. Use a symmetric solid-color image, repeating borders, and manual repositioning as counterexamples to verify that the detector does not force generation.
- [ ] **3. Implement.** Suggest automatic nine-slice settings only when the borders are unambiguous and the center is valid. The popup preset emits a standard P2 request and reuses existing components, native layout, color Gear, and transitions. The follow-up task emits only a patch for the target page. Register batch reskinning, button creation from images, deduplication and merging, and alignment fixes individually in the matrix, all using the same compilation entry point. When the impact on shared resources is unclear, return candidates without executing changes.
- [ ] **4. Verify success.** Rerun T3.2 and `pnpm pack:check`. In an independent consumer, check that the three slot coordinates are 38, 118, and 198, verify clicks on all three pages and the first and last frames of the entrance and exit transitions, and compare files before and after replay. Record acceptance results for `native` and the authorized `official` run separately in [P6](./2026-12-29-p6-skill-acceptance.md).
- [ ] **5. Commit.** `git commit -m "用可重放的奖励弹窗验证设计输入和局部修改"`.
