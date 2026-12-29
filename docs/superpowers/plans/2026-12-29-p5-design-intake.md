# P5 项目复用与设计稿输入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 从文字、已有组件、截图、蓝湖和 PSD 输入创建三格奖励弹窗，开工前查齐资源与授权，后续只改指定页面。

**Architecture:** Functions 提供可重建索引和结构化图层适配，宿主负责素材访问与授权。所有输入最终编译为 [P2](./2026-12-29-p2-authoring-intent.md) 的 `AuthorRequest`，复用 [P3](./2026-12-29-p3-verified-publishing.md) 的正式提交和 [P4](./2026-12-29-p4-runtime-preview.md) 的预览。

**Tech Stack:** TypeScript、Node.js 22+、pnpm 10.14.0、AVA、可选外部设计和素材提供器。

**Spec:** [设计 §3–5、§7–10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- 不默认联网、上传、使用付费服务、写入占位图或持久化凭据。没有外部服务仍可处理本地结构化设计、文字意图与已有素材。
- 不把用户工程、蓝湖链接、私有风格或具体组件名作为产品默认值。`F` = `packages/functions/src/`，`B` = `packages/backend/src/`。遵守根与包级 `AGENTS.md`，逐任务限定提交范围。
- 同一请求先调查全部独立缺口，集中问一次；无法预见的失败停止并保留草稿，不能自行扩大授权。未确定公共影响时不改共享定义。

## Review Focus

1. 同路径的不同分支或人工改动后复用了旧索引（T1）。
2. 外观相同但导出性、行为、尺寸或依赖不同的组件不可自动互换（T1）。
3. 缺图、缺字体、费用和外部上传许可必须同时列出（T2）。
4. 设计链接过期、资源内容在批准后改变、模型无视觉能力（T2）。
5. 自动九宫格不确定、重复生成、只改一页却覆盖人工排版（T3）。

---

### Task 1: 建立项目知识索引和可解释候选

**Files:** 新建 `F/authoring/index-project.ts`、`F/authoring/find-reuse.ts`、`B/services/authoring-index.ts`；修改 `F/index.ts`；测试 `packages/functions/test/authoring-index.test.ts`。

**Interfaces:** `indexProject(project:UamProject, key:IndexKey):ProjectIndex`，`IndexKey` 为 `{projectId:string,branch:string,digest:string}`。`findReuse(index:ProjectIndex, query:ReuseQuery):Candidate[]`，候选含精确身份、资源类型、来源、引用数量、匹配依据、限制和可选缩略图索引；查询接受目标包、用途、必须能力和条数上限。

- [ ] **1. 写测试。** `branch and content invalidate`：`t.notDeepEqual(main.key,variant.key); t.notDeepEqual(before.key,moved.key)`。`similar but private`：未导出资源不能作为跨包可直接使用项，`t.false(candidate.usable)`；同分同名返回两个候选，不选第一个。`explicit style wins`：`t.is(selected.fontSize,24)`，即使工程中 20 更常见。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/authoring-index.test.ts`，证明路径或名称单键无法区别两分支。
- [ ] **3. 实现。** 从可读模型构建正反向引用、资源类型、常见布局、字体、颜色、控制器和动效模式。按明确项目规则、用途和可访问性过滤并稳定排序。大集合分页，首批最多 5 项；缩略图延迟生成，执行前按当前会话重新定位，不把缓存当授权。
- [ ] **4. 见绿。** 重跑 T1.2，核对丢弃缓存后候选顺序及依据一致；索引不含主资源字节或用户凭据。
- [ ] **5. 提交。** `git commit -m "提供按版本失效的项目组件和样式索引"`。

### Task 2: 将设计和素材准备放在编辑之前

**Files:** 新建 `F/authoring/design.ts`、`F/authoring/assets.ts`、`B/services/design-intake.ts`、`B/runtime/design.ts`、`packages/backend/test/design-intake.integration.test.ts`；接入 `B/node.ts`、`B/services/authoring-run.ts`。 通过 `packages/cli/src/commands/author.ts` 和 `packages/mcp/src/server.ts` 暴露入口，在 `packages/mcp/test/host-composition.integration.test.ts` 补充宿主测试。

**Interfaces:** `DesignInput` 为 `intent | component | screenshot | lanhu | psd` 联合。宿主按类型注入 `DesignProvider.read(input, grant):Promise<DesignLayer[]>`，图层携带身份、父子关系、矩形、文本样式、资源引用、置信度和来源版本。`prepareAssets(layers, index, grants):Promise<{assets:PreparedAsset[],blockers:Blocker[]}>`；`PreparedAsset` 只含宿主引用、内容摘要、尺寸与来源。 统一采用项目像素，`DesignLayer = {id:string,parentId:string|null,bounds:[number,number,number,number],text?:string,style?:Record<string,string|number>,asset?:string,confidence:number,version:string}`。单位不明则阻止转换。 `prepareDesign(input:DesignInput, host:DesignHost):Promise<{layers:DesignLayer[],assets:PreparedAsset[],blockers:Blocker[]}>` 的宿主绑定本地引用、提供器与授权。CLI 和 MCP 只接受已登记的设计源 ID。

- [ ] **1. 写测试。** `all questions before edit`：`t.deepEqual(codes.sort(),['asset_missing','cost_approval','font_missing','upload_approval']); t.is(chargedCalls,0); t.is(editCalls,0)`。`stale design`：下载版本或摘要改变时 `t.is(status,'blocked')`。`nonvisual agent`：同一结构化图层无需图片上传即可解析。公开小 PSD、截图分层结果与脱敏蓝湖响应使用独立固定期望值。 `same source across hosts`：`t.deepEqual(cliLayers,mcpLayers)`，未注入提供器时必须阻断。
- [ ] **2. 见红。** `pnpm exec ava packages/backend/test/design-intake.integration.test.ts`，在只报告第一个缺口时必须失败。
- [ ] **3. 实现。** 自然语言由 Agent 转意图；本地复用走 T1。授权提供器将截图、蓝湖、PSD 转只读图层，无法解析的效果显式列出。按项目资源、设计切图、指定素材库、授权生成或明确占位的顺序解析。分开只读调查、费用/外发确认、实际下载生成与摘要固定；只在受控区准备。外部不可达且无本地输入时停止，不伪造图层。
- [ ] **4. 见绿。** 重跑 T2.2；用离线样例核对无网络路径。获授权后按提供器分别验证实际导入和缺权限，未实测服务标记未验证，不把离线响应当联网成功。
- [ ] **5. 提交。** `git commit -m "在编辑前集中解析设计源、素材缺口和授权"`。

### Task 3: 从空白创建弹窗并保留人工修改

**Files:** 新建 `F/authoring/recipes.ts`、`examples/reward-popup/index.mjs`、`scripts/consumer/reward-popup.mjs`、`packages/functions/test/authoring-recipes.test.ts`；修改 `F/authoring/compile.ts`、`scripts/pack-smoke.mjs`、`scripts/consumer/runtime.mjs`、`examples/README.md`。

**Interfaces:** `composePopup(layers:DesignLayer[], assets:PreparedAsset[], index:ProjectIndex): {request:AuthorRequest,blockers:Blocker[]}`。`suggestScale9(pixels:Uint8Array, width:number, height:number): {insets:[number,number,number,number]|null,reason:string}`。首例输入固定为 300 宽容器、三个 64 宽格子、16 间隔、共享按钮、80×60 的可平铺背景样例；三态沿用设计 §3。 输入像素约定为按行存储的 RGBA8；弹窗不存在时带上 P2 的 `create` 指令。

- [ ] **1. 写测试。** `no guessing on ambiguous borders`：`t.is(ambiguous.insets,null)`；已知边界 `t.deepEqual(clear.insets,[8,6,12,4])`。`preserve manual edits`：重放不增加资源；手动把按钮 X 改为 97，再把已领取页文字改为灰色，`assert.equal(button.x,97); assert.equal(otherPage.color,beforeColor); assert.equal(slotCount,3)`。断言仅一个共享按钮资源，入场与退场各一条。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/authoring-recipes.test.ts`。用对称纯色图、重复边框和手动位移反例验证检测器不会强行生成。
- [ ] **3. 实现。** 只在边框唯一且中心有效时给出自动九宫格。弹窗预设发出普通 P2 请求并复用现有组件、原生布局、颜色 Gear 和动效；另一任务只发局部页补丁。批量换肤、从图片建按钮、去重合并、对齐修复按同一编译入口逐项在矩阵登记，公共影响未定时输出候选而不执行。
- [ ] **4. 见绿。** 重跑 T3.2、`pnpm pack:check`。独立消费端核对三格坐标 38、118、198，验证三页点击和进退场首尾图，比较重放前后文件。`native` 和获授权的 `official` 验收分别记录到 [P6](./2026-12-29-p6-skill-acceptance.md)。
- [ ] **5. 提交。** `git commit -m "用可重放的奖励弹窗验证设计输入和局部修改"`。
