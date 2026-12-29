# P3 Dual Publishers, Artifact Acceptance, and Recoverable Commits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate and verify resources and code for an explicitly authorized project using the selected publisher. On failure, preserve the draft without leaving the live outputs partially updated.

**Architecture:** Functions determines the scope of changes and verifies artifacts. The Node host alone controls process and path permissions. Backend manages the operation journal and recovery. The unified entry point consumes the `Draft` from [P2](./2026-12-29-p2-authoring-intent.md). Standalone publish requests must also create a controlled copy of the saved project.

**Tech Stack:** TypeScript, Node.js 22+, pnpm 10.14.0, AVA, NodeIO, Sharp, and optionally FairyGUI Editor 6.1.4 for Windows.

**Spec:** [Design §§5–8](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- `native` and `official` are explicit, mutually exclusive choices. Never switch automatically. The host supplies the official software, license, project plugins, and live paths. Never embed these in the open-source Skill or obtain them from model parameters.
- Block before editing if the host cannot constrain access to the project, global plugins, code directories, or external absolute paths, or cannot control delayed writes. A copy is not a system sandbox. `-o` does not isolate code output. Never automatically take control of a user's window, bulk-clear directories, or upload a project.
- `F` = `packages/functions/src/`, `B` = `packages/backend/src/`. CLI/MCP must not duplicate execution logic. Follow each package's `AGENTS.md` to keep generated contracts and bilingual publishing and architecture documentation in sync. For each commit, stage only the task files and the corresponding tests, documentation, and generated changes.

## Review Focus

1. Publishing a single package updates shared enums but should not republish every referenced package (T1).
2. The machine is unlicensed, the editor is not installed, a plugin exceeds its permissions, or an output path traverses a link (T1, T2).
3. Even with exit code 0, a completion log entry, and all expected plugin messages, the generated code may still be wrong (T3).
4. Handwritten extensions and manual edits to files with the same names as generated outputs when first taking over an existing directory (T4).
5. The process crashes after updating resources but before writing code, and someone else modifies files during recovery (T4, T5).

---

### Task 1: Project Publishing Policy and Impact Analysis

**Files:** Create `F/publish/profile.ts`, `F/publish/impact.ts`, `B/services/publish-preflight.ts`, and `packages/functions/test/publish-impact.test.ts`. Reuse `F/publish/resource-references.ts` and `B/path-policy.ts`.

**Interfaces:** `PublishProfile = {publisher:'native'|'official',target:string,branch:string,requiredPlugins:string[],outputs:OutputRule[],preview:'web'|'unity'|'none'}`. `OutputRule` describes the role, relative path template, ownership, and required markers. `planPublish(project:UamProject, changed:string[], profile:PublishProfile): PublishPlan`. `PublishPlan` contains `profile`, `loadPackages`, `publishPackages`, `sharedOutputs`, and `blockers`. The first three lists are stably sorted string arrays. For blockers, reuse `Blocker[]` from P2.

- [ ] **1. Write tests.** `dependency is not a rebuild`: A button in Main uses an image from Shared. Change only the text in Main and assert `t.deepEqual(plan.loadPackages,['Main','Shared']); t.deepEqual(plan.publishPackages,['Main'])`. The shared enum appears only once. Changing an exported type also includes consumers whose bindings need rebuilding. Report a missing policy, external paths, an ambiguous branch, and unapproved plugins together, with `t.is(launches,0)`.
- [ ] **2. See the tests fail.** `pnpm exec ava packages/functions/test/publish-impact.test.ts`. Confirm that the assertions catch an implementation that republishes every dependency.
- [ ] **3. Implement.** Have the host parse the explicitly selected project configuration `openfairygui.json` without creating it automatically. Read global and package settings without modifying them. Validate real paths, output roles, plugin dependencies, and the execution environment. Compute the closure over changed resources, reverse references, atlases, and generated files. Distinguish a no-op from authorization for a full publish. If the scope is unknown, propose a full publish but do not execute it. Preserve existing low-level native behavior when no configuration is present. Once the policy applies, entry points must not bypass `official`.
- [ ] **4. See the tests pass.** Rerun T1.2. Confirm that no plugins run and no output files are created. An unauthorized full-publish proposal must never become an empty `-b` argument.
- [ ] **5. Commit.** `git commit -m "按项目发布策略计算包和共享产物影响"`.

### Task 2: Restrict Both Publishers to Isolated Outputs

**Files:** Create `F/adapters/node/official.ts`, `F/adapters/node/run-publisher.ts`, and `packages/functions/test/publisher-host.test.ts`. Export from `F/node.ts`. Reuse `publishNode` from `F/adapters/node/publish.ts`.

**Interfaces:** `runPublisher(plan:PublishPlan, sandbox:PublishSandbox, host:PublisherHost):Promise<PublishRun>`. `PublishSandbox` contains separate `projectPath`, `resourceRoot`, `codeRoot`, and `logPath` values and the candidate `digest`. `PublisherHost` fixes the trusted executable, plugin set, isolation policy, timeout, and license probe. `PublishRun` contains the mode, digest, exit code, timeout status, inventory of actual files, and per-package events.

- [ ] **1. Write tests.** `official uses explicit packages`: In a temporary directory, use a test process that only records arguments to check `t.deepEqual(args.slice(0,2),['-batchmode','-nographics']); t.is(args[args.indexOf('-b')+1],'Bag,GameSetting')`. Omit `-b` only for a full publish. Reject a missing license, a timeout, and path traversal, with `t.is(nativeCalls,0)`. Also run `native` on a small real project and confirm that all outputs stay inside the copy.
- [ ] **2. See the tests fail.** `pnpm exec ava packages/functions/test/publisher-host.test.ts`. Confirm that a missing installation cannot trigger native publishing by default.
- [ ] **3. Implement.** Both paths must use empty output directories, actual project copies, and verified plugin sets. Node passes only approved hooks and never scans for plugins implicitly. Invoke the official executable with an argument array, a fixed `-p`, a separate `-logFile`, and only verified branch arguments. Stop at preflight for unverified non-default branches. Run the license probe only during license preparation. Wait for and clean up only the child process launched for this run. Refuse to launch if side effects cannot be constrained.
- [ ] **4. See the tests pass.** Rerun T2.2 and `pnpm exec ava packages/functions/test/publish.test.ts`. The test process verifies only arguments and isolation. It cannot replace the regression tests with the actual official publisher in T3. The Web entry point must not introduce process dependencies.
- [ ] **5. Commit.** `git commit -m "在授权副本上分派原生和官方发布"`.

### Task 3: Detect False Successes

**Files:** Create `F/publish/verify-output.ts`, `F/adapters/node/inspect-output.ts`, `packages/functions/test/publish-verification.test.ts`, and `scripts/consumer/official-smoke.mjs`. Reuse the independent consumer approach from `scripts/consumer/artifact-eval.mjs`.

**Interfaces:** `verifyOutput(plan:PublishPlan, run:PublishRun, observed:OutputFacts): Verification`. `OutputFacts` records relative file paths, digests, decoded package/resource/component identities, atlas dimensions and pixels, code symbols, and shared files. `Verification = {ok:boolean,digest:string,failures:string[],files:OwnedFile[]}`, `OwnedFile = {root:string,path:string,role:string,digest:string}`. `root` is the logical identifier of an authorized root.

- [ ] **1. Write tests.** `reject four false results`: A missing package returns 1; a path conflict returns 0 but produces no artifacts; the publisher reports completion even though the plugin did not load; a missing template leaves plugin messages but no class or Binder markers. For each case, assert `t.false(report.ok); t.deepEqual(report.files,[])`. If the only messages of concern are NullGfxDevice startup shader messages and all other evidence is complete, assert `t.true(report.ok)`. Add negative cases for incorrect IDs, missing atlases, and stale artifacts mixed into the output.
- [ ] **2. See the tests fail.** `pnpm exec ava packages/functions/test/publish-verification.test.ts`. Show that relying on exit codes or completion logs alone would incorrectly accept three cases.
- [ ] **3. Implement.** Derive the expected set independently from the source project and configuration. Check each package's start, completion, error, and plugin loading records. Read the binaries back with NodeIO and decode the atlases with Sharp. Check URLs, members, Binder registrations, shared enums, and declared roles. Classify separately only known messages that match the headless startup context. For `native`, use structured results and independent readback without requiring official logs. Reject missing items, extra writes with no identifiable owner, and digest mismatches.
- [ ] **4. See the tests pass.** Rerun T3.2. In a licensed environment, run `node scripts/consumer/official-smoke.mjs --profile <受信配置>`. Use separate copies to test single-package, multi-package, and full publishing and the four failure cases. Keep logs, inventories, and before-and-after digests of protected directories outside the project. Record public sample and real plugin results separately. Never mark an unrun test as passed.
- [ ] **5. Commit.** `git commit -m "以实际产物和插件契约拦截发布假成功"`.

### Task 4: Initial Adoption, Live Commits, and Recovery

**Files:** Create `B/services/output-ownership.ts`, `B/services/commit-journal.ts`, and `packages/backend/test/commit-journal.integration.test.ts`. Reuse `B/services/session-operation-queue.ts` and `B/path-policy.ts`. Keep Node file operations in `B/node.ts` or its dedicated dependencies.

**Interfaces:** `planCommit(draft:Draft, verified:Verification, baseline:Ownership): ChangeSet`. `Ownership` records the digest of the raw bytes from the last live commit by logical root, relative path, and role. `ChangeSet` contains creations, replacements, and controlled deletions for source files and artifacts, before-and-after digests, and a list of blockers. `commitChanges(changes:ChangeSet, host:CommitHost):Promise<string>` returns the journal ID. `recover(id:string, action:'resume'|'rollback'|'undo'|'redo', host:CommitHost):Promise<void>`. The host provides an exclusive write window and a private journal directory.

- [ ] **1. Write tests.** `adopt baseline only` preserves `.meta`, `.asmdef`, handwritten `Behavior.cs`, and manual edits to files with the same names as generated outputs, with `t.deepEqual(protectedAfter,protectedBefore)`. Keep the original line ending style of known generated files when line endings are the only difference. In `interrupted commit`, interrupt after writing resources but before writing code. After restart and recovery, assert `t.deepEqual(await snapshot(workspace),before)`. If someone has modified a file, assert `await t.throwsAsync(undo)` and do not overwrite the new content.
- [ ] **2. See the tests fail.** `pnpm exec ava packages/backend/test/commit-journal.integration.test.ts`. Without per-file journaling, the test should expose a partially updated set of artifacts.
- [ ] **3. Implement.** On first adoption, republish the unedited input with the same configuration into an empty directory to establish a baseline. Never assume ownership based on file extensions. Handle all discrepancies together during preflight. During the exclusive write window, recheck names, real paths, raw-byte digests of inputs and targets, the candidate, and authorization. Stage files and backups on the same volume. Persist each journal entry before replacing the file. On failure, restore files in reverse order. On conflict, keep the draft and backups and return a list of items not restored. Unrecovered transactions block new commits. Do not promise instantaneous atomicity across directories.
- [ ] **4. See the tests pass.** Rerun T4.2 and `pnpm exec ava packages/backend/test/path-safety.integration.test.ts packages/backend/test/locking.integration.test.ts`. Verify replay from the point of interruption, undo followed by redo, and zero writes to live directories when exclusive access is unavailable.
- [ ] **5. Commit.** `git commit -m "以归属清单和恢复日志保护正式工程及产物"`.

### Task 5: Connect User Entry Points and Constrain Side Effects

**Files:** Create `B/services/authoring-run.ts`. Modify `B/runtime/authoring.ts`, `B/node.ts`, `packages/cli/src/commands/{author,publish}.ts`, `packages/cli/src/contracts.ts`, and `packages/mcp/src/server.ts`. Tests: `packages/cli/test/author.integration.test.ts` and `packages/mcp/test/host-composition.integration.test.ts`.

**Interfaces:** `runAuthoring(projectPath:string, request:AuthorRequest, host:AuthorHost):Promise<AuthorResult>`. Extend the P2 host to combine the capabilities above with `preview?: (draft:Draft) => Promise<{ok:boolean,digest:string,evidence:string[]}>`. The host exposes `recover` by journal ID and does not accept arbitrary file paths supplied by the model. On `blocked` or `unchanged` from staging, return the result directly. The host records each probe, deduplicates independent blockers and returns one decision list before any edit.

- [ ] **1. Write tests.** `intent modes do not bleed`: For plan, preview, and draft-only modes, assert `t.deepEqual(live,before)`. For an explicit save-only request, assert `t.is(publishCalls,0)`. Do not publish automatically when nothing has changed. Return `blocked` if a required preview is missing. `official stays official`: On plugin failure, the SDK, CLI, and authorized MCP must all preserve the same diagnostic category and the draft identifier, with `t.is(fallbackCount,0)`. `all blockers before edit`: `t.deepEqual(blockerStages,['assets','authorization','publisher']); t.is(editCalls,0)`.
- [ ] **2. See the tests fail.** Run `pnpm build` followed by `pnpm exec ava packages/cli/test/author.integration.test.ts`. Confirm that a draft state cannot satisfy a commit assertion.
- [ ] **3. Implement.** By default, high-level edits proceed through preflight, staging, required preview, isolated publishing, verification, and live commit. Explicit modes limit side effects. Standalone publishing uses the saved project and the same safeguards. Each required piece of evidence must match the candidate digest. When the user has requested publishing, never treat `staged` as success. MCP has no publishing permission by default and must not gain write access through registration of read-only tools.
- [ ] **4. See the tests pass.** Run `pnpm contracts:generate` and `pnpm build`, then rerun T5.2 and the MCP tests. Run `pnpm docs:check` and `pnpm check:ci`. Report verification in the official environment separately from general CI. Hand off unmet preview requirements to [P4](./2026-12-29-p4-runtime-preview.md).
- [ ] **5. Commit.** `git commit -m "以统一宿主完成可恢复的创作与发布流程"`.
