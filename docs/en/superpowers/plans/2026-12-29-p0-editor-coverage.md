# P0 Editor Feature Inventory and Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a reviewable inventory of FairyGUI Editor 6.1.4 actions. For each action, determine whether OpenFairyGUI can read, edit, save, publish, and preview the relevant content, whether an agent can perform the action, and whether it can be verified automatically. Do not equate API counts with feature coverage.

**Architecture:** Implement the offline inventory in the repository maintenance tools without changing the runtime. Keep editor actions, OpenFairyGUI operations, and actual evidence separate. Generate the baseline, gaps, and grouped statistics from the same dataset.

**Tech Stack:** Node.js 22+, pnpm 10.14.0, ESM, `node:test`, fixtures pinned by Git gitlinks, existing CLI JSON reports.

**Spec:** [Headless Authoring and Publishing Design §3, §9–10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- This is a plan, not a description of current features. Inspect pinned fixtures in read-only mode. Do not modify submodules or commit personal paths, private projects, raw logs, decompiled implementations, or commercial software.
- Prioritize Unity. Report `native` and `official` separately, with no automatic switching. Retain existing Laya and Cocos verification. Importing, exporting, and merging localized strings are out of scope.
- Run commands from the repository root. Read `AGENTS.md` and the [development guide](../../guide/development.md) first. This fork targets `origin/main`; if the PR target changes, update all comparison bases accordingly.

## Review Focus

1. A missing or modified submodule must not be interpreted as evidence that a feature is absent (T1).
2. When multiple panels expose the same action, do not count it once per control (T1).
3. The existence of `setImageResourceProps` alone does not prove that tiling individual nine-slice regions has passed preview verification (T2).
4. Stale evidence, evidence for the wrong platform, and unexplained “not applicable” entries must not inflate scores (T2).
5. A single model rule can trigger multiple times. Keep raw error counts, distinct root causes, and feature gaps separate (T3).

---

## Delivery Order and File Responsibilities

| Plan | Input → Standalone deliverable |
|---|---|
| P0 (this plan) | Public fixtures and support declarations → Action matrix and reviewable diagnostic baseline |
| [P1](./2026-12-29-p1-project-fidelity.md) | Blocking cases from P0 → High-fidelity reads and writes, cross-package references, and resource moves |
| [P2](./2026-12-29-p2-authoring-intent.md) | Formal operations from P1 → Generate a draft that can be read back from a single description or a targeted edit |
| [P3](./2026-12-29-p3-verified-publishing.md) | A P2 draft or an unmodified project → Two publishers, acceptance, commit, and recovery |
| [P4](./2026-12-29-p4-runtime-preview.md) | Isolated outputs from P2/P3 → State and frame-by-frame previews, with an end-to-end reward panel workflow |
| [P5](./2026-12-29-p5-design-intake.md) | P2–P4 → Design mockups, reuse, asset preparation, and building a popup from scratch |
| [P6](./2026-12-29-p6-skill-acceptance.md) | P0–P5 → Close gaps, deliver a distributable Skill, and run acceptance tests across hosts and models |

Complete P0 first. Start P6’s control run without the new Skill, installation checks, and task criteria before writing the first Skill in P2. Update them throughout each phase. Start each phase with a small public project. Regression testing on real projects requires separate authorization. For commits in every phase, stage only paths for the current task. Do not use `git add .`. Below, `Tn` refers to Task n.

### Task 1: Establish Evidence Sources and the Action Inventory

**Files:** Create `agent/editor-matrix/actions.json` (actions), `agent/editor-matrix/surfaces.json` (source-to-action mappings), and `scripts/editor-matrix/inventory.mjs` (cross-checks). Test in `scripts/editor-matrix/inventory.test.mjs`. Edit `test:repo` in `package.json` to include this test explicitly.

**Interfaces:** Use `inspectReferences(root)` from `scripts/repo-doctor.mjs` and `git(root,args)` from `scripts/repo-utils.mjs`. Export `inventory(root: string): {actions: Action[], unmapped: string[], pins: Record<string,string>}`. An `Action` is `{id, domain, verb, subject, sourceVersion, preconditions, contexts, operations}`. `contexts` lists applicable target and publisher combinations. `operations` lists only existing operation names and may be empty. Each `Surface` records a relative source path, a specific control or documentation anchor, evidence for the editor version, and `actionIds`. Exclusions require a reason. Record the source version and editor version separately. `sourceVersion` identifies the reviewed editor version and applicable source revisions.

- [ ] **1. Write failing tests.** In a temporary Git project, reuse the approach from `scripts/repository.test.mjs` to set up references. Write `dirty input is not absence`: `assert.throws(() => inventory(dirtyRoot), /dirty/)`. Write `many controls one action`: bind two entry points to `image.scale9.set` and check `assert.equal(report.actions.filter(a => a.id === 'image.scale9.set').length, 1)`. Add an unregistered panel and assert that `report.unmapped` contains only the new path.
- [ ] **2. Confirm the tests fail.** Run `node --test scripts/editor-matrix/inventory.test.mjs`. First confirm that the `inventory` entry point is missing. Add an empty implementation and confirm that the behavioral assertions above fail.
- [ ] **3. Implement the cross-checks.** `pnpm refs:verify` must show three `ready` results. Get commit IDs only from `inspectReferences`. Use the list of Git-tracked files to cross-check dialogs, inspectors, timelines, controllers, toolbars, and menus in `FairyGUI-Editor/ui/assets/Builder`. Use public APIs, manuals, and paired examples to add context menu commands and wizard steps not visible in the static UI. Check for duplicate IDs, dangling mappings, and actions without sources. Sort output by ID.
- [ ] **4. Break down the inventory.** Work through the five categories in §9 of the design one by one. Split actions by object and independently verifiable change, for example `image.scale9.set`, `image.scale9.tile`, `image.trim.disable`, `image.instance.tint`, `loader.group.set`, and `resource.move.crossPackage`. Record sources, evidence for default values, and counterexamples for each item. If public sources cannot establish a rule, leave the item unverified rather than inventing protocol behavior. Each source file must have at least one mapping or an explicit reason for exclusion. Mapping a file does not mean all its actions have been identified.
- [ ] **5. Confirm the tests pass.** All tests in `node --test scripts/editor-matrix/inventory.test.mjs` must pass. Also run the actual inventory against the three verified fixtures and inspect the lists of new sources and unexplained entry points. Do not fabricate an empty inventory when pinned fixtures are unavailable. Run `node --input-type=module -e "import {inventory} from './scripts/editor-matrix/inventory.mjs'; console.log(inventory(process.cwd()).unmapped)"` at the root; expect `[]`.
- [ ] **6. Commit.** `git add -- agent/editor-matrix/actions.json agent/editor-matrix/surfaces.json scripts/editor-matrix/inventory.mjs scripts/editor-matrix/inventory.test.mjs package.json && git commit -m "建立编辑器动作和公开来源清单"`.

### Task 2: Separate Capability Declarations, Verification Evidence, and Coverage

**Files:** Create `agent/editor-matrix/evidence.json`, `scripts/editor-matrix/matrix.mjs`, `scripts/editor-matrix/report.mjs`, and `scripts/editor-matrix/matrix.test.mjs`. Edit `package.json` to register the test.

**Interfaces:** Use `inventory` from T1. Define `Context = {target: string, publisher: 'native'|'official'}`, `Axis = 'read'|'edit'|'roundTrip'|'publish'|'preview'|'agent'|'test'`, and `Evidence = {id, context, axis, status, sourceVersion, testRef, reason}`. The statuses are `verified | partial | unsupported | unverified | na`. For `buildMatrix(inventory, evidence: Evidence[], context: Context): {cells: Cell[], totals: Record<Axis,{verified:number,applicable:number}>, gaps: Cell[]}`, a `Cell` is an `Evidence` record with its effective status and reason.

- [ ] **1. Write failing tests.** `declaration is not evidence`: when only an edit capability is declared, assert `assert.equal(preview.status, 'unverified')`. `independent denominators`: with one cell for each of the five statuses, assert `assert.deepEqual(report.totals.edit,{verified:1, applicable:4})` and `assert.throws(() => buildMatrix(index, unjustifiedNA, unity), /reason/)`. Records from an older version or verified only for `native` must not be `verified` for `official`.
- [ ] **2. Confirm the tests fail.** Run `node --test scripts/editor-matrix/matrix.test.mjs` and confirm that empty evidence and incorrect denominators can cause test failures.
- [ ] **3. Implement the calculation.** Expand each applicable combination into seven cells. The unique key consists of the action, target, publisher, and column. Keep cells with no evidence `unverified`. A `verified` cell requires a reviewable test or an authorized, sanitized verification record, plus the applicable version and source. If evidence is missing or stale, downgrade the cell to unverified and explain why. When no items apply, show a score of `0/0`, not 100%. Reject duplicate keys and unknown actions. Gather evidence separately from existing UAM, CLI, MCP, examples, and tests. Do not use the number of tools as the denominator.
- [ ] **4. Verify the report.** `node --test scripts/editor-matrix/matrix.test.mjs` passes. `node scripts/editor-matrix/report.mjs --json` writes only a single, consistently sorted `{pins,unmapped,matrices}` object to stdout. Two runs with the same input must produce byte-for-byte identical output. Exit with a nonzero status for missing fixtures, invalid inventories, or unexplained sources. A valid baseline may include explicit gaps.
- [ ] **5. Commit.** `git add -- agent/editor-matrix/evidence.json scripts/editor-matrix/matrix.mjs scripts/editor-matrix/report.mjs scripts/editor-matrix/matrix.test.mjs package.json && git commit -m "按目标和发布器区分证据与覆盖缺口"`.

### Task 3: Establish a Reproducible Baseline and Prioritize P1

**Files:** Create `scripts/editor-matrix/baseline.mjs`, `scripts/editor-matrix/baseline.test.mjs`, and `agent/editor-matrix/baseline.json`. Edit `package.json`, `docs/guide/development.md`, and `docs/en/guide/development.md`.

**Interfaces:** `summarizeValidation(report): {status:string,complete:boolean,total:number,groups:Array<{code:string,rule:string,count:number}>}` consumes the `result` from `ofgui validate --json`. `collectBaseline(projectPath: string): Promise<ReturnType<typeof summarizeValidation>>` uses the existing CLI. The public baseline contains only reproducible summaries, input versions, and corresponding action IDs. Expose `node scripts/editor-matrix/baseline.mjs --json` for public fixtures only. `--project <path>` requires an explicit local grant and prints a redacted report to stdout; it never updates the public baseline.

- [ ] **1. Write failing tests.** For `counts are not causes`, supply two Loader grouping issues, one unknown action target, and one unresolved image reference. Check `assert.equal(summary.total,4); assert.deepEqual(summary.groups.map(g=>g.count).sort(),[1,1,2])`. For `no private paths`, assert `assert.ok(!JSON.stringify(summary).includes(projectPath))`. `incomplete is not valid` must preserve `complete:false`.
- [ ] **2. Confirm the tests fail.** Run `node --test scripts/editor-matrix/baseline.test.mjs`. Grouping by error code alone merges two kinds of `invalid_uam`. The test must detect this.
- [ ] **3. Implement the baseline.** Compare the unmodified project from `examples/reward-panel-states/index.mjs` with counterexamples from public tests covering Loader grouping, cross-package images, font properties, dangling references, and invalid images. Invoke `validate` through `packages/cli/bin/cli.cjs`. Distinguish an invalid report (exit 1), an incomplete report (exit 3), and execution failure without a report. Group by error code and rule, retaining unknown items. Report read/write fidelity and publishing separately; do not infer either from validate. Only with additional authorization, inspect real projects in read-only mode and store summaries outside the repository. Feed the results back into P1, prioritizing issues that block write-back, then those that affect publishing, then usability issues.
- [ ] **4. Confirm the tests pass.** Run `pnpm build` followed by `node --test scripts/editor-matrix/baseline.test.mjs`. The temporary project must contain the same files with identical bytes before and after the run. `pnpm test:repo`, `pnpm docs:check`, and `pnpm check:fast --base origin/main` should all exit with status 0. Document the report entry point, data sources, and rules for collecting fresh evidence in the development guide.
- [ ] **5. Commit.** `git add -- scripts/editor-matrix/baseline.mjs scripts/editor-matrix/baseline.test.mjs agent/editor-matrix/baseline.json package.json docs/guide/development.md docs/en/guide/development.md && git commit -m "固定公开工程诊断基线和回归入口"`.
