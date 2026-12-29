# P4 无窗口预览和布局诊断 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 不安装桌面编辑器即可验证面板状态、动效和点击；需要精确 Unity 验证时用独立的目标运行时证据。

**Architecture:** [P2](./2026-12-29-p2-authoring-intent.md) 草稿经临时预览适配器交给真实 FairyGUI Runtime；以可控时钟采集画面、几何和交互。结果绑定候选摘要，接入 [P3](./2026-12-29-p3-verified-publishing.md) 的预览门槛，不把模拟画面当成目标产物。

**Tech Stack:** TypeScript、Node.js 22+、pnpm 10.14.0、AVA、可选 Playwright Chromium、LayaAir 与 FairyGUI Web Runtime，独立 Unity Runtime 探针。

**Spec:** [设计 §3、§7、§10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- 保持核心库、浏览器入口和默认安装不依赖 Unity、官方编辑器或下载浏览器。宿主固定运行库版本、字体、视口、像素比和资源，拒绝任意页面 URL 及项目脚本。
- `F` = `packages/functions/src/`。固定公开样例不写入；商业引擎、字体和私有素材不随包分发。没有运行环境时返回缺口，不能用伪截图或测试替身当视觉证据。
- 首例使用 `Main/RewardPanel`、`Locked / Claimable / Claimed`、`intro`、30 fps、0.4 秒。按任务限定路径提交，遵守根及相关包的 `AGENTS.md`。

## Review Focus

1. 截图存在但全透明或只有背景，不能证明组件可见（T1）。
2. 可领取页的点击被透明遮罩吞掉，不能只检查 `touchable`（T1）。
3. 按墙钟等待导致不同机器拿到不同帧（T2）。
4. 刻意裁剪、阴影或不可交互装饰被误判为阻挡（T2）。
5. Web 不支持的材质、缺字形、旧摘要或伪 Unity 报告不能通过精确验证（T3）。

---

### Task 1: 真实三态与命中测试

**Files:** 新建 `F/preview/contracts.ts`、`F/adapters/node/web-preview.ts`、`examples/reward-preview/index.mjs`、`scripts/consumer/preview-smoke.mjs`；修改 `F/node.ts`、`scripts/pack-smoke.mjs`；测试 `packages/functions/test/preview-evidence.test.ts`。

**Interfaces:** `PreviewSpec = {component:string, pages:Record<string,string>[], viewports:[number,number][], transition?:string, frames:number[]}`。`captureWeb(input:PreviewInput, spec:PreviewSpec, host:WebPreviewHost):Promise<FrameEvidence[]>`。`PreviewInput` 指向只读候选、资源清单和摘要；宿主提供受限页面、引擎资源和独立结果目录。每个 `FrameEvidence` 含模式、摘要、运行库版本、视口、页、帧号、节点几何、透明度、PNG 引用和点击事件。 冒烟入口使用已准备的消费者工作区，与 `scripts/pack-smoke.mjs` 使用相同的 Playwright 固定版本；本地授权的引擎包由宿主提供，不由模型传入。

- [ ] **1. 写测试。** `visible pages require pixels`：最终页传透明图或背景图，`t.false(accepted)`。`only claimable takes a real click`：固定 520×420 视口，按三个页面依次点击按钮中心，`assert.deepEqual(clickCounts,[0,1,0]); assert.deepEqual(labels,['未达成','领取奖励','已领取']); assert.deepEqual(markVisible,[false,false,true])`；覆盖透明拦截层时应失败。 节点元数据正确但候选摘要不符的帧也须拒绝。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/preview-evidence.test.ts` 和 `node scripts/consumer/preview-smoke.mjs`，确认只有文件存在或状态值不能通过。
- [ ] **3. 实现。** 参考 `scripts/consumer/browser-check.mjs` 的浏览器清理和 `examples/reward-panel-layout/index.mjs` 的临时打包。在获准宿主中加载兼容的 LayaAir 3.3.10 和配对 FairyGUI，先加载依赖再创建组件；需要转换则明确标记 Web 模拟。收集运行时节点值和真实输入事件，解码组件区像素；可见状态检查已知特征及背景差分。仅临时包，绝不改项目发布器或提交预览资源。
- [ ] **4. 见绿。** 重跑 T1.2，记录 PNG、事件及原始状态，确认没有引擎资源时明确报告不可用。真实渲染冒烟与原有 OPFS 测试分别计分。
- [ ] **5. 提交。** `git commit -m "用真实 Web 运行时捕获三态和点击证据"`。

### Task 2: 可复现的时间轴和几何诊断

**Files:** 新建 `F/preview/sample.ts`、`F/preview/diagnose.ts`、`packages/functions/test/preview-layout.test.ts`；修改 `F/adapters/node/web-preview.ts` 和 `scripts/consumer/preview-smoke.mjs`。

**Interfaces:** `sampleFrames(durationFrames:number, fps:number, seconds:number[]):number[]`；`diagnoseFrames(frames:FrameEvidence[], policy:LayoutPolicy):LayoutIssue[]`，`LayoutIssue` 包含 `code, node, page, frame, viewport, observed, expected, severity`。`LayoutPolicy` 声明允许裁剪和指定的交互目标，不按名称猜测用途。

- [ ] **1. 写测试。** `quad out by frame`：`t.deepEqual(sampleFrames(12,30,[0,0.2,0.4]),[0,6,12])`；实机三帧 `assert.deepEqual(alpha,[0,0.75,1]); assert.deepEqual(offsetY,[24,6,0])`，使用运行时精度容差 `0.001` 后取值。`intentional clipping`：`t.deepEqual(issues.map(x=>x.code),['text_truncated','hit_blocked'])`，受控样例还包含合法滚动裁剪和装饰层。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/preview-layout.test.ts`，无视裁剪及命中语义的包围盒检测应失败。
- [ ] **3. 实现。** 每个采样点重置相同初态并使用可控时钟推进，禁用墙钟猜帧。按宿主相对坐标计算偏移；透明度为 0 的合法首帧用后续帧、事件和日志确认。按实际可见区、变换、文本测量和点击接收者诊断。不能确定的遮挡只报告，不自动移动对象。
- [ ] **4. 见绿。** 重跑 T2.2 和 `node scripts/consumer/preview-smoke.mjs`；在 520×420、1040×840 下各跑两次，核对同一逻辑帧和相对坐标，不要求不同设备 PNG 字节相同。
- [ ] **5. 提交。** `git commit -m "按帧验证动效及布局交互"`。

### Task 3: 绑定实际候选、目标证据和提交门槛

**Files:** 新建 `packages/backend/src/services/preview-service.ts`、`examples/unity-preview/Runtime/PreviewProbe.cs`、`packages/backend/test/preview.integration.test.ts`；修改 `packages/backend/src/services/authoring-run.ts`、`packages/cli/src/commands/author.ts`、`packages/mcp/src/server.ts` 及中英文 `docs/guide/examples.md` 对应页。

**Interfaces:** `verifyPreview(draft:Draft, spec:PreviewSpec, host:PreviewHost):Promise<{ok:boolean,digest:string,evidence:string[]}>` 实现 P3 端口。`PreviewHost` 注入 Web 或 Unity 采集器，Unity 适配器消费配对临时 Unity 产物，返回同一 `FrameEvidence[]`，不使用场景名称查找。 宿主组装时将 `spec` 和采集器绑定到 P3 的 `preview` 回调。需要目标产物才能验收时复用该摘要对应的已验证 `PublishRun`。

- [ ] **1. 写测试。** `required unity cannot accept web`、`stale pixels`、`missing glyph` 均断言 `t.false(result.ok); t.is(commits,0)`；`preview only` 断言 `t.deepEqual(after,before)`。测试输出既含图像索引也含无视觉模型可读的诊断。
- [ ] **2. 见红。** `pnpm exec ava packages/backend/test/preview.integration.test.ts`，确认旧摘要或错误运行时的成功记录被拒绝。
- [ ] **3. 实现。** 探针通过明确绑定加载包，按控制器、指定帧和输入采集同源日志与截图。要求 Unity 精确验证时先在隔离区生产相应目标包，再验证同一份候选，防止重复发布。缺授权、字体、材质和目标运行时在预检汇总；不能验证的状态不算通过。限制在已授权范围内最多一次确定性修正，重编译后作废旧证据并复验。
- [ ] **4. 见绿。** 重跑 T3.2、`pnpm docs:check` 和 `pnpm pack:check`。获授权时在配对 Unity 样例执行三态与三帧检查，按设计 §10 独立看图并对照日志；报告中把实际运行与仅 Web 验证分列。
- [ ] **5. 提交。** `git commit -m "绑定预览证据与正式提交条件"`。向 [P5](./2026-12-29-p5-design-intake.md) 提供只读预览和结构化诊断。
