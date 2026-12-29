# P1 Project Fidelity and Resource Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable precise edits to normal projects and read them back accurately. Preserve the originals when data cannot be represented or references are broken.

**Architecture:** Start with the [P0](./2026-12-29-p0-editor-coverage.md) reproduction cases and connect Core’s Reader, UAM, both transaction paths, and Writer. Keep file sessions, fidelity checks, and rollback in Backend. Do not write a separate XML patching script.

**Tech Stack:** Node.js 22+, pnpm 10.14.0, TypeScript, AVA, NodeIO.

**Spec:** [Design §§4–6, §9](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- Read `AGENTS.md` at the repository root and in Core and Backend first. Base protocol decisions on pinned public samples and version evidence. If evidence is insufficient, pause work on that field. Do not guess defaults or use `extras` to hide gaps.
- Use temporary directories and `readProjectAsUam(new NodeIO(), path, {hydrateResourceBytes:true})`. Do not edit user projects directly, delete problematic references, or bypass `uam_fidelity_unsupported`.
- Keep `expectedRevision` for transactions, commit nothing on failure, require validation to return `valid` and `complete:true`, and reopen after saving. When types change, run `pnpm contracts:generate` and inspect the generated diff. Limit each commit by path to the task at hand, its generated files, bilingual protocol documentation, and matrix evidence.

## Review Focus

1. Saving an ungrouped Loader must not introduce a spurious group reference (T1).
2. Removing a group in the same batch must not leave dangling references (T1).
3. An unrelated edit clears non-default font settings (T2).
4. When images in different packages share an ID, a reference must not bind to the same-named item in the current package (T3).
5. Source files must survive a failure partway through reference migration, a destination ID conflict, or uncertainty about external references (T4).

---

Below, `U` = `packages/core/src/uam/` and `IO` = `packages/core/src/io/`. All paths are relative to the repository root. Update `agent/editor-matrix/evidence.json` after each task’s tests pass. Mark only columns actually exercised as verified.

### Task 1: Align Loader grouping with the existing model

**Files:** Modify `U/validate.ts`, `U/transaction-shared.ts`, `U/preflight/display.ts`, `U/preflight/projected-state.ts`, `U/property-updates.ts`; tests: `packages/core/test/uam-transaction-support.test.ts`, `packages/backend/test/xml-fidelity.integration.test.ts`.

**Interfaces:** Reuse `UamLoaderNode.group?: string`, `UamLoader3DNode.group?: string`, `validateUamProject(project)`, and `applyUamTransaction(project, operations)`. No new public methods.

- [ ] **1. Write tests.** `loader group survives a sibling edit`: give Loader and Loader3D each a group of `g1` and edit only the adjacent text; `t.is(reopened.group,'g1'); t.deepEqual(validateUamProject(after),[])`. `absent group stays absent`: `t.false('group' in ungrouped)`. `removed group blocks save`: removing `g1` without detaching its members in the same batch should throw, `t.deepEqual(project,before)`; detaching them and then deleting the group in the same batch should succeed.
- [ ] **2. See red.** Run `pnpm exec ava packages/core/test/uam-transaction-support.test.ts -m '*group*'` and confirm that the old validation rejects valid grouping. Check existing negative cases and replace only incorrect assumptions. Do not weaken rejection of non-group targets, cross-component references, or self-references.
- [ ] **3. Implement.** First compare how `U/bridge-lift.ts` and `U/bridge-materialize.ts` represent optional groups. Keep the field absent for ungrouped nodes. Accept an empty string for explicit detachment and normalize it. Otherwise, validate against actual group IDs in the same component, using the final projected state to handle deletions in the same batch. Preserve existing required-field semantics for other nodes.
- [ ] **4. See green.** Rerun T1.2 and `pnpm exec ava packages/backend/test/xml-fidelity.integration.test.ts`. In a new session, check that the target and other members are unchanged and that no existing rejection codes have inadvertently disappeared.
- [ ] **5. Commit.** Run `git add -p -- packages/core packages/backend/test agent/editor-matrix/evidence.json`, review the staged diff, then run `git commit -m "按实际组引用校验和回读 Loader"`.

### Task 2: Gather evidence and protect font and image fields on round-trip

**Files:** `packages/core/src/properties/font-resource.ts`, `packages/core/src/properties/image-resource.ts`, `IO/project-xml-protocol.ts`, `IO/project-package-reader.ts`, `IO/project-writer.ts`, `U/model.ts`, `U/bridge-lift.ts`, `U/bridge-materialize.ts`, `U/normalize.ts`, `U/validate.ts`; tests: `packages/core/test/write-project-package-metadata.test.ts`, `packages/backend/test/xml-fidelity.integration.test.ts`.

**Interfaces:** Keep `writeProjectFromUam(io, project, projectPath, options?)` and `readProjectAsUam(io, projectPath, options?)` unchanged. For each candidate field, `italicStyle`, `boldWeight`, `atlasPadding`, and `disableTrim`, verify the applicable tags, type, defaults, and explicit values. Do not document unverified candidates as part of the formal protocol.

- [ ] **1. Write tests.** For each candidate, first add `unrepresented field blocks destructive write`: `t.deepEqual(sourceAfter,sourceBefore)`, explicitly blocking the write when the field cannot be represented. Add `preserve <field> on rename` only when paired samples from a primary source are available. Assert `t.deepEqual(rereadField,fixtureField)` and that absent fields are not written out of nowhere. Include non-default examples and branches.
- [ ] **2. See red.** Run `pnpm exec ava packages/core/test/write-project-package-metadata.test.ts`. Identify whether the Reader first loses the field, model conversion drops it, or the Writer omits it. If evidence is insufficient, keep only the loss-prevention tests supported by evidence and a record of what remains unverified.
- [ ] **3. Implement.** First address the case where the entire read/write pipeline ignores a field, so comparing the two models alone cannot detect the loss: report unrepresented target fields in `IO/project-package-reader.ts` and block lossy saves. For fields with sufficient evidence, model each on the narrowest applicable formal type and carry it through reading, writing, and full snapshot validation. Once the model represents a field, switch to assertions that verify fidelity on readback. Do not change defaults for other tags in the process.
- [ ] **4. See green.** Rerun T2.2, the Backend fidelity tests, and `pnpm contracts:check`. Unverified fields remain P0 gaps. Do not close them just because the entire test file passes.
- [ ] **5. Commit.** For each verified field, run `git commit -m "保护工程资源属性的读取与无损写回"`, committing only reviewed task files and generated changes.

### Task 3: Support cross-package image editing in the formal model

**Files:** `U/preflight/support.ts`, `U/preflight/projected-state.ts`, `U/reference-validation.ts`, `U/transaction-shared.ts`, `U/transaction-document-apply.ts`, `U/transaction-uam-apply.ts`; tests: `packages/core/test/uam-transaction-parity.test.ts`, `packages/core/test/write-binary.test.ts`.

**Interfaces:** Keep the existing `packageId` and `resourceId` on `UamImageNode.resource`. Reuse `attachDisplayNode` and `setDisplayNodeProps`, look up resources by package identity, and add no transport-private fields.

- [ ] **1. Write tests.** `foreign image with local id collision`: A and B both contain `icon`, and A explicitly uses the image exported by B. Assert `t.is(node.resource.packageId,'B'); t.is(node.resource.resourceId,'icon')` for both apply paths and on readback of the published output. If B does not export the resource, the type is wrong, or the package is missing, assert `t.throws(apply); t.deepEqual(input,original)`.
- [ ] **2. See red.** Run `pnpm exec ava packages/core/test/uam-transaction-parity.test.ts -m '*foreign image*'`. The valid case should trigger the current `unsupported_cross_package_image_ref`.
- [ ] **3. Implement.** Replace blanket rejection with checks of the package, target type, export status, and branch resolution in the final projected state. Default to the local package only when no package is specified. Preserve constraints such as allowing only same-package images for pixel hit testing. When renaming a resource, update file hints and references together, not just the URL text.
- [ ] **4. See green.** Rerun T3.2 and `pnpm exec ava packages/core/test/write-binary.test.ts`. Use an independent binary read to verify package dependencies, resource identity, and pixel source.
- [ ] **5. Commit.** Stage only this task, then run `git commit -m "按包身份校验跨包图片并保持引用"`.

### Task 4: Preview resource moves and protect against failure

**Files:** Create `packages/functions/src/resource-move.ts`; modify `packages/functions/src/index.ts`, `U/transaction-contracts.ts`, `U/transaction-shared.ts`, `U/preflight/operation-shape.ts`, `U/index.ts`, `U/preflight/lifecycle.ts`, `U/transaction-preflight.ts`, `U/transaction-uam-apply.ts`, `U/transaction-document-apply.ts`; tests: `packages/functions/test/resource-references.test.ts`, `packages/backend/test/save-semantics.integration.test.ts`.

**Interfaces:** `planResourceMove(project: UamProject, request: MoveRequest): MovePlan`. `MoveRequest` contains `source: UamResourceSelector`, `destination: {packageId:string,path:string}`, and `external: 'clear'|'unknown'|'referenced'`; `MovePlan` contains `operations: UamTransactionOperation[]`, `references: string[]`, and `blockers: string[]`. The host must verify external reference status; the model cannot establish it on its own.

- [ ] **1. Write tests.** `move preserves identity or blocks`: `t.deepEqual(conflict.operations,[]); t.true(unknown.blockers.length>0)`. After the move, reread all consumers, including Gears, lists, and instances. `failed move leaves source intact`: inject a destination write failure in a temporary directory and assert `t.deepEqual(await snapshot(root),before)`. Also cover failure to remove the old file.
- [ ] **2. See red.** Run `pnpm exec ava packages/functions/test/resource-references.test.ts`. Identify gaps in existing operations using a directory change within a package, a cross-package move where the destination ID is already taken, and unknown external references.
- [ ] **3. Implement.** Reuse same-package `moveResource` and existing `moveComponent` semantics. If an existing batch cannot represent cross-package resources and their reference graph without loss, define a formal `relocateResource` that accepts only `selector` and `destination`. Resolve affected references again in Core, preserve the resource ID, and report the change in package-qualified identity. Check for destination conflicts, missing bytes, cycles, external references, and unsupported reference types. Reject the move if migration cannot be completed in full. Handle directories containing multiple resources in a single transaction, not by deleting first and adding later.
- [ ] **4. See green.** Rerun T4.2 and `pnpm exec ava packages/backend/test/save-semantics.integration.test.ts`. Update the schemas, diagnostics, bilingual documentation, and contracts listed in the [task recipes](../../guide/task-recipes.md). Claim full regression coverage only after `pnpm check:ci` passes. Report private project verification separately.
- [ ] **5. Commit.** Review the staged scope and run `git commit -m "按引用图预演并事务化迁移资源"`. Keep fields that still lack evidence and references that cannot be migrated safely as blockers.
