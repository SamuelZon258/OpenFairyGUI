# P0 编辑器功能盘点与基线 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立可复查的 FairyGUI Editor 6.1.4 操作清单，回答“能否读、改、存、发、预览、由 Agent 使用和自动验证”，不把 API 数量当成功能覆盖率。

**Architecture:** 在仓库维护工具中实现离线盘点，不改运行时。把编辑器动作、OpenFairyGUI 操作和实际证据分开；从同一份数据生成基线、缺口和分组统计。

**Tech Stack:** Node.js 22+、pnpm 10.14.0、ESM、`node:test`、固定 gitlink 样例、现有 CLI JSON 报告。

**Spec:** [无头创作与发布设计 §3、§9–10](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- 这是计划，不是当前功能说明。只读检查固定样例；不修改子模块，不提交个人路径、私有工程、原始日志、反编译实现或商业软件。
- Unity 优先；`native` 和 `official` 分开统计，不自动切换；保留 Laya、Cocos 既有验证。多语言字符串导入、导出、合并不在范围内。
- 以根目录为命令起点，先读 `AGENTS.md` 和[开发指南](../../guide/development.md)。本 fork 目标为 `origin/main`；换 PR 目标时同步替换所有基准。

## Review Focus

1. 缺少或修改过的子模块不能被解释为“没有此功能”（T1）。
2. 多个面板对应同一动作，不能按控件数量重复计数（T1）。
3. 只存在 `setImageResourceProps`，不能推断分格平铺已通过预览（T2）。
4. 旧证据、错误平台和未说明理由的“不适用”不能抬高分数（T2）。
5. 一条模型规则可能触发多次；原始错误数、不同根因和功能缺口必须分开（T3）。

---

## 交付顺序与文件分工

| 计划 | 输入 → 独立交付 |
|---|---|
| P0 本文 | 公开样例和支持声明 → 动作矩阵、可复查诊断基线 |
| [P1](./2026-12-29-p1-project-fidelity.md) | P0 的阻塞样例 → 保真读写、跨包引用和资源移动 |
| [P2](./2026-12-29-p2-authoring-intent.md) | P1 的正式操作 → 一份描述或局部修改，生成可回读草稿 |
| [P3](./2026-12-29-p3-verified-publishing.md) | P2 的草稿或未改工程 → 双发布器、验收、提交和恢复 |
| [P4](./2026-12-29-p4-runtime-preview.md) | P2/P3 隔离产物 → 状态和逐帧预览，打通奖励面板 |
| [P5](./2026-12-29-p5-design-intake.md) | P2–P4 → 设计稿、复用、素材准备和从零搭建弹窗 |
| [P6](./2026-12-29-p6-skill-acceptance.md) | P0–P5 → 补齐差距、可分发 Skill、多宿主与模型验收 |

先完成 P0。P6 的无新 Skill 对照、安装检查和任务判据在 P2 首次写 Skill 之前启动，随各阶段更新。每阶段都先用公开小工程；真实工程回归另行授权。所有阶段的提交仅暂存本任务路径，不使用 `git add .`。下文 `Tn` 对应 Task n。

### Task 1: 建立证据来源和动作清单

**Files:** 新建 `agent/editor-matrix/actions.json`（动作）、`agent/editor-matrix/surfaces.json`（来源到动作映射）、`scripts/editor-matrix/inventory.mjs`（核对）；测试 `scripts/editor-matrix/inventory.test.mjs`；修改 `package.json` 的 `test:repo` 显式加入本测试。

**Interfaces:** 消费 `scripts/repo-doctor.mjs` 的 `inspectReferences(root)` 与 `scripts/repo-utils.mjs` 的 `git(root,args)`。导出 `inventory(root: string): {actions: Action[], unmapped: string[], pins: Record<string,string>}`。`Action` 为 `{id, domain, verb, subject, sourceVersion, preconditions, contexts, operations}`；`contexts` 是适用的目标与发布器组合，`operations` 只记录已有操作名，可为空。每个 `Surface` 记录相对来源、具体控件或文档锚点、编辑器版本依据和 `actionIds`，排除项必须有理由。来源版本与编辑器版本分别记录。 `sourceVersion` 标识审过的编辑器版本与适用的来源修订。

- [ ] **1. 写失败测试。** 在临时 Git 工程复用 `scripts/repository.test.mjs` 的引用构造方式。写 `dirty input is not absence`：`assert.throws(() => inventory(dirtyRoot), /dirty/)`；写 `many controls one action`：两个入口绑定 `image.scale9.set`，`assert.equal(report.actions.filter(a => a.id === 'image.scale9.set').length, 1)`。增加一个未登记面板时断言 `report.unmapped` 只含新增路径。
- [ ] **2. 见红。** `node --test scripts/editor-matrix/inventory.test.mjs`；先确认缺少 `inventory` 入口，补空入口后看到上述业务断言失败。
- [ ] **3. 实现核对。** `pnpm refs:verify` 必须显示三个 `ready`。仅从 `inspectReferences` 取提交号，用 Git 跟踪列表对照 `FairyGUI-Editor/ui/assets/Builder` 的对话框、检查器、时间轴、控制器、工具栏和菜单；静态 UI 找不到的右键命令与向导步骤用公开 API、手册和配对样例补录。验证重复 ID、悬空映射和无来源动作，输出按 ID 排序。
- [ ] **4. 分解清单。** 逐项处理设计 §9 的五类范围。按“对象 + 可独立验证的变化”拆分，例如 `image.scale9.set`、`image.scale9.tile`、`image.trim.disable`、`image.instance.tint`、`loader.group.set`、`resource.move.crossPackage`；单项分别记录来源、默认值证据和反例。公开资料未能决定规则时保留未验证项，不发明协议。每个来源文件至少有映射或明确排除说明；文件有映射不等于动作穷尽。
- [ ] **5. 见绿。** `node --test scripts/editor-matrix/inventory.test.mjs` 全过；另对三个已核实样例做真实盘点，检查新增来源和未解释入口清单，不能在没有固定样例的环境伪造空清单。 在根目录运行 `node --input-type=module -e "import {inventory} from './scripts/editor-matrix/inventory.mjs'; console.log(inventory(process.cwd()).unmapped)"`，预期 `[]`。
- [ ] **6. 提交。** `git add -- agent/editor-matrix/actions.json agent/editor-matrix/surfaces.json scripts/editor-matrix/inventory.mjs scripts/editor-matrix/inventory.test.mjs package.json && git commit -m "建立编辑器动作和公开来源清单"`。

### Task 2: 分离能力声明、验证证据和覆盖率

**Files:** 新建 `agent/editor-matrix/evidence.json`、`scripts/editor-matrix/matrix.mjs`、`scripts/editor-matrix/report.mjs`、`scripts/editor-matrix/matrix.test.mjs`；修改 `package.json` 注册测试。

**Interfaces:** 使用 T1 的 `inventory`。定义 `Context = {target: string, publisher: 'native'|'official'}`，`Axis = 'read'|'edit'|'roundTrip'|'publish'|'preview'|'agent'|'test'`；`Evidence = {id, context, axis, status, sourceVersion, testRef, reason}`。状态为 `verified | partial | unsupported | unverified | na`。`buildMatrix(inventory, evidence: Evidence[], context: Context): {cells: Cell[], totals: Record<Axis,{verified:number,applicable:number}>, gaps: Cell[]}`，`Cell` 为带有效状态和原因的 `Evidence`。

- [ ] **1. 写失败测试。** `declaration is not evidence`：只有编辑声明时断言 `assert.equal(preview.status, 'unverified')`。`independent denominators`：五种状态各一格，断言 `assert.deepEqual(report.totals.edit,{verified:1, applicable:4})`；`assert.throws(() => buildMatrix(index, unjustifiedNA, unity), /reason/)`。旧版本或仅 `native` 验证的记录在 `official` 不得为 `verified`。
- [ ] **2. 见红。** `node --test scripts/editor-matrix/matrix.test.mjs`，确认空证据和错误的分母能使测试失败。
- [ ] **3. 实现计算。** 每个适用组合展开七格；唯一键为动作、目标、发布器和列。缺证据保留 `unverified`；`verified` 必须有可复查的测试或已授权的脱敏验证记录、适用版本和来源；缺失、过期则降为未验证并说明。无适用项显示分数 `0/0` 而非 100%。拒绝重复键和未知动作。对现有 UAM、CLI、MCP、样例和测试分别取证，不用工具数量作分母。
- [ ] **4. 验证报告。** `node --test scripts/editor-matrix/matrix.test.mjs` 通过。`node scripts/editor-matrix/report.mjs --json` 只向 stdout 输出一份排序稳定的 `{pins,unmapped,matrices}`；同输入两次逐字节相同。缺样例、非法清单或未解释来源时退出非零；正常基线允许有明确缺口。
- [ ] **5. 提交。** `git add -- agent/editor-matrix/evidence.json scripts/editor-matrix/matrix.mjs scripts/editor-matrix/report.mjs scripts/editor-matrix/matrix.test.mjs package.json && git commit -m "按目标和发布器区分证据与覆盖缺口"`。

### Task 3: 建立可重放基线并给 P1 排序

**Files:** 新建 `scripts/editor-matrix/baseline.mjs`、`scripts/editor-matrix/baseline.test.mjs`、`agent/editor-matrix/baseline.json`；修改 `package.json`、`docs/guide/development.md` 与 `docs/en/guide/development.md`。

**Interfaces:** `summarizeValidation(report): {status:string,complete:boolean,total:number,groups:Array<{code:string,rule:string,count:number}>}` 消费 `ofgui validate --json` 的 `result`；`collectBaseline(projectPath: string): Promise<ReturnType<typeof summarizeValidation>>` 使用现有 CLI。公开基线仅含可再生成的汇总、输入版本及对应动作编号。 `node scripts/editor-matrix/baseline.mjs --json` 只跑公开样例；`--project <path>` 需明确本地授权，只向 stdout 打印脱敏报告，不刷新公开基线。

- [ ] **1. 写失败测试。** `counts are not causes` 输入两次 Loader 分组、一次未知动作目标、一次未解析的图片引用；`assert.equal(summary.total,4); assert.deepEqual(summary.groups.map(g=>g.count).sort(),[1,1,2])`。`no private paths` 断言 `assert.ok(!JSON.stringify(summary).includes(projectPath))`。`incomplete is not valid` 必须保留 `complete:false`。
- [ ] **2. 见红。** `node --test scripts/editor-matrix/baseline.test.mjs`；按错误码一刀切时两种 `invalid_uam` 会合并，测试必须能检出。
- [ ] **3. 实现基线。** 对照 `examples/reward-panel-states/index.mjs` 的未修改工程和公开测试构造的 Loader 分组、跨包图片、字体属性、悬空引用、错误图像反例。调用 `packages/cli/bin/cli.cjs` 的 `validate`，区分退出 1 的无效报告、3 的不完整和无报告的执行失败。按错误码和规则分类，保留未知项；读写保真与发布另列，不从 validate 推断。真实工程仅在额外授权下只读汇总到仓库外。按阻断写回、影响发布、易用性排序回填 P1 输入。
- [ ] **4. 见绿。** `pnpm build` 后 `node --test scripts/editor-matrix/baseline.test.mjs`；临时工程前后文件集和字节必须一致。`pnpm test:repo`、`pnpm docs:check`、`pnpm check:fast --base origin/main` 均应退出 0。开发指南注明报告入口、数据来源和重新采证规则。
- [ ] **5. 提交。** `git add -- scripts/editor-matrix/baseline.mjs scripts/editor-matrix/baseline.test.mjs agent/editor-matrix/baseline.json package.json docs/guide/development.md docs/en/guide/development.md && git commit -m "固定公开工程诊断基线和回归入口"`。
