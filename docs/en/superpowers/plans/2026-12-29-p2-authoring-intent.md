# P2 Declarative Authoring and Targeted Editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent that knows only panel, node, and page names can create a reward panel or make precise changes to it and obtain a draft that can be read back from an isolated copy.

**Architecture:** Functions compiles descriptions and targeted instructions into a single batch of standard UAM operations. Backend reuses sessions to stage the changes. CLI and MCP only adapt inputs and outputs. Do not report a successful publish before P3/P4 are ready.

**Tech Stack:** TypeScript, Node.js 22+, pnpm 10.14.0, AVA, JSON, and a restricted data schema from `yaml` for CLI text imports.

**Spec:** [Design §§3–5 and §8](../specs/2026-12-29-headless-authoring-design.md); input: fidelity-preserving transactions from [P1](./2026-12-29-p1-project-fidelity.md).

## Global Constraints

- Read `AGENTS.md` at the repository root and in the relevant packages first. Before starting, complete the control setup without the new Skill in [P6 T1](./2026-12-29-p6-skill-acceptance.md). All commands, fields, and filenames are planned, not existing APIs.
- Use the currently saved project as the sole source of truth. Leave unspecified values unchanged. Do not allow script expressions, automatically choose among targets with the same name, delete implicitly, edit XML directly, save the entire contents of the user's active window, or bypass host path authorization.
- `F` = `packages/functions/src/authoring/`, `B` = `packages/backend/src/`. The pure compiler must not reference Node. Export all new functions from the appropriate entry points of their respective packages. For new contracts, run `pnpm contracts:generate` and `pnpm contracts:check`.

## Review Focus

1. Distinguish duplicate names across the project from duplicate names within a scope. Only in the former case can a unique local name identify the target (T1).
2. Changing one state must not overwrite another page, the original Gear, or existing keyframes (T2).
3. Check for a nine-slice center of exactly zero size and for layouts that cannot be maintained as declared after the parent changes (T3).
4. Replaying a description must not recreate objects or restore coordinates from before an artist's adjustments (T2, T4).
5. Check for changes on disk after a dry run even when the revision in a new CLI session is still 0 (T4).

---

### Task 1: Intent data, target resolution, and collecting all blockers in one pass

**Files:** Create `F/types.ts`, `F/resolve.ts`, `F/compile.ts`, and `packages/functions/test/intent-resolve.test.ts`; modify `packages/functions/src/index.ts`.

**Interfaces:** `AuthorRequest = {component:string, create?:{size:[number,number]}, mode?:'plan'|'draft'|'preview'|'save'|'publish', children?:Child[], patch?:Patch[], states?:States, transitions?:Transitions}`; the edit structures are defined in T2/T3. `compileIntent(project: UamProject, request: AuthorRequest): EditPlan`, `EditPlan = {operations:UamTransactionOperation[], blockers:Blocker[], affected:string[], warnings:string[]}`; `Blocker = {code:string, target:string, candidates:string[], next:string}`. `resolveNode(project, scope: UamComponentSelector, ref:string): UamDisplayNodeSelector | Blocker`; support names unique within the component or explicit IDs. Resolve resources by package name and path, or by URL. `create` permits creation of a missing root component. Without it, a missing root is a blocker. Reuse an existing root only if it is the unambiguous intended target.

- [ ] **1. Write tests.** `scope before name`: `t.deepEqual(selected, {packageId:'main',componentResourceId:'reward01',displayNodeId:'claim-button'})`. `collect every blocker`: report duplicate names in the same component, a missing image, and an unresolved shared resource scope together, `t.deepEqual(plan.blockers.map(b=>b.code).sort(),['ambiguous','asset_missing','shared_scope']); t.deepEqual(plan.operations,[])`.
- [ ] **2. See red.** `pnpm exec ava packages/functions/test/intent-resolve.test.ts`. First demonstrate that simply taking the first match fails the duplicate-name case.
- [ ] **3. Implement.** Register aliases for new objects in the batch on the first pass, then resolve scopes and references on the second. Reject duplicate aliases, invalid properties, circular dependencies, and unbounded expansion. A missing prerequisite blocks only the affected branch; continue scanning independent items. Do not emit an executable batch if there are any blockers. Return candidates in a stable order with concise suggestions for what to do next.
- [ ] **4. See green.** Rerun T1.2 and assert that the original input is deeply unchanged and that neither disk nor network was accessed.
- [ ] **5. Commit.** Stage only the files listed above, then `git commit -m "用作用域和意图定位组件与节点"`.

### Task 2: Three-page controller, Gears, and entrance animation

**Files:** Create `F/states.ts`, `F/transitions.ts`, and `packages/functions/test/intent-panel.test.ts`; modify `F/types.ts` and `F/compile.ts`. Build test data from the panel structure in `examples/reward-panel-states/index.mjs`, but do not use its editing functions to calculate expected values.

**Interfaces:** `States = Record<string,Record<string,Record<string,string|boolean|number>>>`, with `节点.属性` at the leaves; `Transitions = Record<string,{target:string,duration:string,ease:string,alpha?:[number,number],offsetY?:[number,number]}>`. `compileStates(component: UamComponentModel, states: States, scope: UamComponentSelector): EditPlan`, `compileTransitions(component: UamComponentModel, transitions: Transitions, scope: UamComponentSelector): EditPlan`.

- [ ] **1. Write tests.** For `reward state and intro`, use the input from §3 of the design directly: `t.deepEqual(pageNames,['Locked','Claimable','Claimed']); t.deepEqual(touchable,[false,true,false]); t.deepEqual(markVisible,[false,false,true]); t.deepEqual(durations,[12,12])`. Also assert `t.deepEqual(replay.operations,[])`; when changing just one page, assert `t.deepEqual(otherPage,originalPage); t.deepEqual(otherTrack,originalTrack)`. Preserve unrelated actions and page IDs as well.
- [ ] **2. See red.** `pnpm exec ava packages/functions/test/intent-panel.test.ts`. Confirm that an implementation that only adds and never merges fails replay and single-page updates.
- [ ] **3. Implement.** Compile the controller, text/look/display Gears, and `intro` in that order. Allocate nonconflicting local IDs sequentially and reuse existing ones. Do not reset the initial page unless specified. `self` refers to the component itself. Use 0.4 seconds, 30 fps, QuadOut, alpha 0→1, and relative Y 24→0. For existing animations, use their actual fps, round fractional frames to the nearest whole frame, and report the rounding. Merge against the current snapshot. Block if a track cannot be identified uniquely or another controller competes for the same property. Do not accept arbitrary scripts in this task.
- [ ] **4. See green.** Rerun T2.2 and compile again against the new model after applying the changes. The first pass produces one controller, three Gears, and one transition; replay produces no operations. Verify the default page, text, and disabled state.
- [ ] **5. Commit.** `git commit -m "编译控制器页面和原生动效并支持幂等更新"`, limited to this task's files.

### Task 3: Creation, layout, images, and targeted patches

**Files:** Create `F/children.ts`, `F/layout.ts`, `F/images.ts`, and `packages/functions/test/intent-layout.test.ts`; modify `F/types.ts` and `F/compile.ts`.

**Interfaces:** `Child = {name:string,kind:UamDisplayNode['kind'],resource?:string,repeat?:number,layout?:Layout}`; `Layout` is a discriminated union covering named anchors, spacing, rows and columns, and `fixed | responsive`. `Patch` distinguishes targets and their corresponding standard property inputs by `set | insert | reorder | delete | replace | scale9`. `scale9(size:[number,number], insets:[number,number,number,number], tiles:string[]): Pick<UamImageResourceProperties,'scale9Grid'|'scaleOption'|'tileGridIndice'>`; inset order is left, top, right, bottom.

- [ ] **1. Write tests.** `insets not scale`: `t.deepEqual(scale9([80,60],[8,6,12,4],['center']),{scaleOption:1,scale9Grid:[8,6,60,50],tileGridIndice:16})`; `t.throws(()=>scale9([20,60],[8,6,12,4],[]))`. `three centered children`: for a parent width of 300, three children each 64 wide, and spacing of 16, `t.deepEqual(xs,[38,118,198])`. When the parent width changes to 340, responsive centering shifts the entire group 20 units to the right. If this behavior cannot be expressed, report a blocker explicitly rather than using fixed coordinates. `missing root needs create`: `t.deepEqual(missing.operations,[]); t.is(withCreate.operations[0].kind,'addComponent')`.
- [ ] **2. See red.** `pnpm exec ava packages/functions/test/intent-layout.test.ts`. Check zero area, duplicate aliases, and responsive layout separately.
- [ ] **3. Implement.** Compile new components, nodes, and dependencies within the batch, preferring native groups, lists, and relations. Distinguish resource colors from instance colors and base values from page overrides. Preserve quality, smoothing, and edge extrusion in the snapshot. Verify named grid cells against `Assets/Scripts/Core/Image.cs` in the pinned Unity sample, then check resource output against paired samples. Require explicit instructions and reference checks for deletion and reordering. For unsupported structures, report what is missing and where.
- [ ] **4. See green.** Rerun T3.2 and T2.2. Verify the generated native relations rather than just comparing initial coordinates. Introduce no new game-side dependencies.
- [ ] **5. Commit.** `git commit -m "支持原生布局、九宫格和显式局部修改"`, limited to this task's files.

### Task 4: Work with the same draft through the SDK, CLI, and host-controlled MCP

**Files:** Create `B/services/authoring-draft.ts`, `B/runtime/authoring.ts`, and `packages/cli/src/commands/author.ts`; integrate with `B/node.ts`, `B/docs.ts`, `packages/cli/src/{cli,contracts}.ts`, `packages/cli/package.json`, `pnpm-lock.yaml`, `packages/mcp/src/server.ts`, and `scripts/contracts/{schema,transport}.mjs`. Tests: `packages/backend/test/authoring-draft.integration.test.ts`, `packages/cli/test/author.integration.test.ts`, and `packages/mcp/test/host-composition.integration.test.ts`.

**Interfaces:** `Draft = {id:string,baseline:string,digest:string,projectPath:string,plan:EditPlan}` stays within the host; `stageAuthoring(projectPath:string, request:AuthorRequest, host:AuthorHost):Promise<Draft|AuthorResult>`, where `AuthorHost` provides authorized roots, a private staging directory, a runtime factory, and digest storage. Public result: `AuthorResult = {status:'blocked'|'planned'|'staged'|'unchanged'|'committed',blockers:Blocker[],draftId?:string,evidence:string[]}`. Expose only host-generated identifiers.

- [ ] **1. Write tests.** `new session stale baseline`: manually reposition an object after a dry run, then assert `t.is(result.blockers[0].code,'stale_baseline'); t.deepEqual(liveFiles,afterHumanEdit)`. `draft roundtrip`: `t.deepEqual(changedSources,['assets/Main/RewardPanel.xml']); t.deepEqual(liveFiles,before)`; repeating the intent reports only `unchanged`. `host parity`: the same JSON yields equivalent readback through all three entry points, and MCP exposes no high-level write entry point without an injected host.
- [ ] **2. See red.** Run `pnpm exec ava packages/backend/test/authoring-draft.integration.test.ts` first. Confirm that revision 0 alone is insufficient.
- [ ] **3. Implement.** Use the existing Backend session mechanism to open a controlled copy, run a dry run, apply, validate, save, and read back. Check the actual revision each time. `baseline` covers inputs and authorization; `digest` binds the candidate content. The CLI command `ofgui author <project> --request <file> --mode draft --json` decodes restricted YAML/JSON into the same structure, rejecting duplicate keys, tags, aliases, and non-data values. Map MCP `openfairygui_host_author` to the same contract only when the host is explicitly injected. Planning must not write to live files. If full publishing or preview capabilities are missing, report a blocker rather than silently substituting a draft.
- [ ] **4. See green.** After `pnpm contracts:generate` and `pnpm build`, rerun T4.2, then run `pnpm exec ava packages/cli/test/author.integration.test.ts packages/mcp/test/host-composition.integration.test.ts`. None of the three entry points writes directly to live UI files. Use `pnpm docs:check` to verify the updated bilingual integration pages and contracts.
- [ ] **5. Commit.** Check the new files, generated artifacts, and scope of installed dependencies, then `git commit -m "通过同一授权宿主提供创作预演与隔离草稿"`. Hand the evidence over to [P3](./2026-12-29-p3-verified-publishing.md).
