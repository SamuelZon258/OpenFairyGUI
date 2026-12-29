# P4 Headless Preview and Layout Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Verify panel states, animations, and clicks without installing the desktop editor. When exact Unity verification is required, use independent evidence from the target runtime.

**Architecture:** A temporary preview adapter passes [P2](./2026-12-29-p2-authoring-intent.md) drafts to the actual FairyGUI Runtime. A controllable clock drives the capture of images, geometry, and interactions. Bind the results to the candidate digest and feed them into the [P3](./2026-12-29-p3-verified-publishing.md) preview gate. Do not treat simulated visuals as target artifacts.

**Tech Stack:** TypeScript, Node.js 22+, pnpm 10.14.0, AVA, optional Playwright Chromium, LayaAir and FairyGUI Web Runtime, and a standalone Unity Runtime probe.

**Spec:** [Design §3, §7, §10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- Keep the core library, browser entry point, and default installation independent of Unity, the official editor, and browser downloads. The host pins runtime versions, fonts, viewport, pixel ratio, and assets, and rejects arbitrary page URLs and project scripts.
- `F` = `packages/functions/src/`. Do not write to the pinned public samples. Do not distribute commercial engines, fonts, or private assets with the packages. If the runtime environment is unavailable, report what is missing. Never use fabricated screenshots or test doubles as visual evidence.
- Use `Main/RewardPanel`, `Locked / Claimable / Claimed`, `intro`, 30 fps, and 0.4 seconds for the first example. Limit each commit to the paths specified for the task and follow `AGENTS.md` at the repository root and in the relevant packages.

## Review Focus

1. A screenshot that is fully transparent or shows only the background does not prove the component is visible (T1).
2. A transparent overlay can intercept clicks on the Claimable page. Checking `touchable` alone is not enough (T1).
3. Waiting by wall-clock time yields different frames on different machines (T2).
4. Intentional clipping, shadows, or non-interactive decorations can be mistaken for obstructions (T2).
5. Materials unsupported on the Web, missing glyphs, stale digests, and fabricated Unity reports must not pass exact verification (T3).

---

### Task 1: Test all three states and hit detection in the actual runtime

**Files:** Create `F/preview/contracts.ts`, `F/adapters/node/web-preview.ts`, `examples/reward-preview/index.mjs`, and `scripts/consumer/preview-smoke.mjs`; modify `F/node.ts` and `scripts/pack-smoke.mjs`; test in `packages/functions/test/preview-evidence.test.ts`.

**Interfaces:** `PreviewSpec = {component:string, pages:Record<string,string>[], viewports:[number,number][], transition?:string, frames:number[]}`. `captureWeb(input:PreviewInput, spec:PreviewSpec, host:WebPreviewHost):Promise<FrameEvidence[]>`. `PreviewInput` points to the read-only candidate, asset manifest, and digest. The host provides a restricted page, engine assets, and a separate results directory. Each `FrameEvidence` includes the mode, digest, runtime version, viewport, page, frame number, node geometry, opacity, PNG reference, and click events. Run the smoke entry in a prepared consumer workspace with the same Playwright pin as `scripts/pack-smoke.mjs`. Pass the locally authorized engine bundle through the host, not in the model request.

- [ ] **1. Write tests.** `visible pages require pixels`: Supply a transparent image or a background-only image for the final page and assert `t.false(accepted)`. `only claimable takes a real click`: With a fixed 520×420 viewport, click the center of the button on each of the three pages in order: `assert.deepEqual(clickCounts,[0,1,0]); assert.deepEqual(labels,['未达成','领取奖励','已领取']); assert.deepEqual(markVisible,[false,false,true])`. The test should fail when a transparent layer intercepts clicks. A frame with the right node metadata but the wrong digest must also be rejected.
- [ ] **2. See red.** Run `pnpm exec ava packages/functions/test/preview-evidence.test.ts` and `node scripts/consumer/preview-smoke.mjs`. Confirm that file existence or state values alone are not enough to pass.
- [ ] **3. Implement.** Refer to `scripts/consumer/browser-check.mjs` for browser cleanup and `examples/reward-panel-layout/index.mjs` for temporary packaging. In an approved host, load compatible versions of LayaAir 3.3.10 and its matching FairyGUI runtime. Load dependencies before creating the component. If conversion is necessary, explicitly label the result as a Web simulation. Collect runtime node values and real input events, and decode the pixels in the component region. Check visible states for known features and differences from the background. Use temporary packages only. Never change the project publisher or commit preview assets.
- [ ] **4. See green.** Rerun T1.2, record the PNGs, events, and raw state, and confirm that the preview is explicitly reported as unavailable when engine assets are missing. Score the real rendering smoke test separately from the existing OPFS tests.
- [ ] **5. Commit.** `git commit -m "用真实 Web 运行时捕获三态和点击证据"`.

### Task 2: Reproducible timeline and geometry diagnostics

**Files:** Create `F/preview/sample.ts`, `F/preview/diagnose.ts`, and `packages/functions/test/preview-layout.test.ts`; modify `F/adapters/node/web-preview.ts` and `scripts/consumer/preview-smoke.mjs`.

**Interfaces:** `sampleFrames(durationFrames:number, fps:number, seconds:number[]):number[]`; `diagnoseFrames(frames:FrameEvidence[], policy:LayoutPolicy):LayoutIssue[]`. `LayoutIssue` includes `code, node, page, frame, viewport, observed, expected, severity`. `LayoutPolicy` declares where clipping is allowed and specifies interaction targets. Do not infer an object's purpose from its name.

- [ ] **1. Write tests.** `quad out by frame`: `t.deepEqual(sampleFrames(12,30,[0,0.2,0.4]),[0,6,12])`. For the three frames captured on an actual device, apply a tolerance of `0.001` to account for runtime precision before asserting `assert.deepEqual(alpha,[0,0.75,1]); assert.deepEqual(offsetY,[24,6,0])`. `intentional clipping`: `t.deepEqual(issues.map(x=>x.code),['text_truncated','hit_blocked'])`. The controlled sample also includes valid clipping in a scrollable area and a decorative layer.
- [ ] **2. See red.** Run `pnpm exec ava packages/functions/test/preview-layout.test.ts`. Bounding-box checks that ignore clipping and hit-testing semantics should fail.
- [ ] **3. Implement.** Reset to the same initial state at each sample point and advance a controllable clock. Never estimate the frame from wall-clock time. Compute offsets in host-relative coordinates. Use later frames, events, and logs to confirm that a first frame with zero opacity is legitimate. Base diagnostics on the actual visible region, transforms, text measurements, and the object that receives the click. If an obstruction is uncertain, report it without automatically moving objects.
- [ ] **4. See green.** Rerun T2.2 and `node scripts/consumer/preview-smoke.mjs`. Run twice each at 520×420 and 1040×840 and verify that the logical frames and relative coordinates match. Do not require byte-identical PNGs across devices.
- [ ] **5. Commit.** `git commit -m "按帧验证动效及布局交互"`.

### Task 3: Bind target evidence and the commit gate to the actual candidate

**Files:** Create `packages/backend/src/services/preview-service.ts`, `examples/unity-preview/Runtime/PreviewProbe.cs`, and `packages/backend/test/preview.integration.test.ts`; modify `packages/backend/src/services/authoring-run.ts`, `packages/cli/src/commands/author.ts`, `packages/mcp/src/server.ts`, and both the Chinese and English versions of `docs/guide/examples.md`.

**Interfaces:** `verifyPreview(draft:Draft, spec:PreviewSpec, host:PreviewHost):Promise<{ok:boolean,digest:string,evidence:string[]}>` implements the P3 port. `PreviewHost` injects a Web or Unity collector. The Unity adapter consumes the matching temporary Unity artifacts and returns the same `FrameEvidence[]` format without using scene names for lookup. Bind `spec` and the renderer to the P3 `preview` callback at host composition. If the target publish is required for verification, reuse the verified `PublishRun` for that digest.

- [ ] **1. Write tests.** For `required unity cannot accept web`, `stale pixels`, and `missing glyph`, assert `t.false(result.ok); t.is(commits,0)`. For `preview only`, assert `t.deepEqual(after,before)`. Include both an image index and diagnostics that models without vision capabilities can read in the test output.
- [ ] **2. See red.** Run `pnpm exec ava packages/backend/test/preview.integration.test.ts` and confirm that success records with a stale digest or the wrong runtime are rejected.
- [ ] **3. Implement.** Have the probe load packages through explicit bindings and capture logs and screenshots from the same run for the specified controller states, frames, and inputs. When exact Unity verification is required, first produce the corresponding target package in isolation, then verify that same candidate to avoid publishing twice. Summarize missing authorizations, fonts, materials, and target runtimes during preflight. States that cannot be verified do not count as passing. Allow at most one deterministic correction within the authorized scope. After recompiling, invalidate the old evidence and verify again.
- [ ] **4. See green.** Rerun T3.2, `pnpm docs:check`, and `pnpm pack:check`. When authorized, check all three states and three frames in the matching Unity sample. Independently inspect the images and compare them with the logs as specified in Design §10. Report actual Unity runs separately from Web-only verification.
- [ ] **5. Commit.** `git commit -m "绑定预览证据与正式提交条件"`. Provide read-only previews and structured diagnostics to [P5](./2026-12-29-p5-design-intake.md).
