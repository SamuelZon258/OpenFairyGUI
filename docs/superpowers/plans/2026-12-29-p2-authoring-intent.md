# P2 声明式创作与局部编辑 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一个只懂面板、节点和页面名称的 Agent 可以创建或精确修改奖励面板，在独立副本得到可回读的草稿。

**Architecture:** Functions 把描述和局部指令编译成同一批正式 UAM 操作，Backend 复用会话完成暂存。CLI 和 MCP 只适配输入输出；P3/P4 就绪前不冒充已发布。

**Tech Stack:** TypeScript、Node.js 22+、pnpm 10.14.0、AVA、JSON，CLI 文本导入使用 `yaml` 的受限数据模式。

**Spec:** [设计 §3–5、§8](../specs/2026-12-29-headless-authoring-design.md)；输入：[P1](./2026-12-29-p1-project-fidelity.md) 的保真事务。

## Global Constraints

- 先读根与相关包 `AGENTS.md`。先执行 [P6 T1](./2026-12-29-p6-skill-acceptance.md) 的无新 Skill 对照准备。所有命令、字段及文件名都是计划，不是现有 API。
- 只以当前保存工程为真源。未指定不修改，不允许脚本表达式、自动选取同名目标、隐式删除、直接编辑 XML、整体保存用户活动窗口或绕过宿主路径授权。
- `F` = `packages/functions/src/authoring/`，`B` = `packages/backend/src/`。纯编译器不得引用 Node。所有新增函数从所属包的合适入口导出；新增契约运行 `pnpm contracts:generate` 与 `pnpm contracts:check`。

## Review Focus

1. 工程中两处同名对象、作用域内也有重名对象，只有前者可按唯一局部名称定位（T1）。
2. 修改一个状态不能覆盖另一页、原始 Gear 或已有关键帧（T2）。
3. 九宫格中心恰好为零或父级改变后不能维持声明的布局（T3）。
4. 描述重放不能重建对象或恢复美术调整前的坐标（T2、T4）。
5. 预演后换了磁盘内容但新 CLI 会话 revision 仍为 0（T4）。

---

### Task 1: 意图数据、目标定位和一次性阻塞清单

**Files:** 新建 `F/types.ts`、`F/resolve.ts`、`F/compile.ts`、`packages/functions/test/intent-resolve.test.ts`；修改 `packages/functions/src/index.ts`。

**Interfaces:** `AuthorRequest = {component:string, create?:{size:[number,number]}, mode?:'plan'|'draft'|'preview'|'save'|'publish', children?:Child[], patch?:Patch[], states?:States, transitions?:Transitions}`；编辑结构按 T2/T3 定义。`compileIntent(project: UamProject, request: AuthorRequest): EditPlan`，`EditPlan = {operations:UamTransactionOperation[], blockers:Blocker[], affected:string[], warnings:string[]}`；`Blocker = {code:string, target:string, candidates:string[], next:string}`。`resolveNode(project, scope: UamComponentSelector, ref:string): UamDisplayNodeSelector | Blocker`；支持组件内唯一名称或显式 ID，资源按包名及路径或 URL 解析。 `create` 允许新建缺失的根组件，否则缺失即阻塞。已有根组件仅在身份与意图明确匹配时复用。

- [ ] **1. 写测试。** `scope before name`：`t.deepEqual(selected, {packageId:'main',componentResourceId:'reward01',displayNodeId:'claim-button'})`。`collect every blocker`：同组件重名、缺图及未定的公共资源作用域一次返回，`t.deepEqual(plan.blockers.map(b=>b.code).sort(),['ambiguous','asset_missing','shared_scope']); t.deepEqual(plan.operations,[])`。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/intent-resolve.test.ts`，先证明简单的首项匹配不能通过重名反例。
- [ ] **3. 实现。** 第一次遍历登记批内新对象别名，第二次解析作用域和引用；拒绝重复别名、非法属性、循环依赖和无界展开。缺失前置只阻塞相关分支，扫描其余独立项；有阻塞不发可执行批次。返回稳定排序的候选与简短行动建议。
- [ ] **4. 见绿。** 重跑 T1.2，断言原始输入深度不变、未访问磁盘或网络。
- [ ] **5. 提交。** 仅暂存上述文件，`git commit -m "用作用域和意图定位组件与节点"`。

### Task 2: 三页控制器、Gear 和入场动画

**Files:** 新建 `F/states.ts`、`F/transitions.ts`、`packages/functions/test/intent-panel.test.ts`；修改 `F/types.ts` 和 `F/compile.ts`。用 `examples/reward-panel-states/index.mjs` 的面板结构制作测试数据，不用其编辑函数计算期望值。

**Interfaces:** `States = Record<string,Record<string,Record<string,string|boolean|number>>>`，叶子是 `节点.属性`；`Transitions = Record<string,{target:string,duration:string,ease:string,alpha?:[number,number],offsetY?:[number,number]}>`。`compileStates(component: UamComponentModel, states: States, scope: UamComponentSelector): EditPlan`、`compileTransitions(component: UamComponentModel, transitions: Transitions, scope: UamComponentSelector): EditPlan`。

- [ ] **1. 写测试。** `reward state and intro` 直接使用设计 §3 的输入：`t.deepEqual(pageNames,['Locked','Claimable','Claimed']); t.deepEqual(touchable,[false,true,false]); t.deepEqual(markVisible,[false,false,true]); t.deepEqual(durations,[12,12])`。再断言 `t.deepEqual(replay.operations,[])`；只改一页时 `t.deepEqual(otherPage,originalPage); t.deepEqual(otherTrack,originalTrack)`。额外保留未参与的 actions 和页面 ID。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/intent-panel.test.ts`，确认只增不合并的实现不能通过重放和单页更新。
- [ ] **3. 实现。** 依次编译 controller、text/look/display Gear 及 `intro`。按顺序分配不冲突的局部 ID，已存在的复用；未指定不重置首页。`self` 为组件自身，0.4 秒、30 fps、QuadOut、透明度 0→1、相对 Y 24→0；已有动画用实际 fps，非整帧就近取整并报告。以当前快照合并，轨道身份不唯一或与其他控制器争用属性时阻断；本任务不接受任意脚本。
- [ ] **4. 见绿。** 重跑 T2.2，在应用后的新模型再次编译；首轮为一个控制器、三个 Gear、一个动效，重放为空。核对默认页、文案和禁用态。
- [ ] **5. 提交。** `git commit -m "编译控制器页面和原生动效并支持幂等更新"`，限本任务文件。

### Task 3: 创建、布局、图片与精确补丁

**Files:** 新建 `F/children.ts`、`F/layout.ts`、`F/images.ts`、`packages/functions/test/intent-layout.test.ts`；修改 `F/types.ts`、`F/compile.ts`。

**Interfaces:** `Child = {name:string,kind:UamDisplayNode['kind'],resource?:string,repeat?:number,layout?:Layout}`；`Layout` 为具名锚点、间距、行列及 `fixed | responsive` 的可辨别联合。`Patch` 按 `set | insert | reorder | delete | replace | scale9` 区分目标和对应正式属性输入。`scale9(size:[number,number], insets:[number,number,number,number], tiles:string[]): Pick<UamImageResourceProperties,'scale9Grid'|'scaleOption'|'tileGridIndice'>`；边距顺序左、上、右、下。

- [ ] **1. 写测试。** `insets not scale`：`t.deepEqual(scale9([80,60],[8,6,12,4],['center']),{scaleOption:1,scale9Grid:[8,6,60,50],tileGridIndice:16})`；`t.throws(()=>scale9([20,60],[8,6,12,4],[]))`。`three centered children`：父宽 300、三个宽 64、间距 16，`t.deepEqual(xs,[38,118,198])`。改父宽 340 后响应式中心整体右移 20；表达不了时明确阻塞而非固定坐标。 `missing root needs create`：`t.deepEqual(missing.operations,[]); t.is(withCreate.operations[0].kind,'addComponent')`。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/intent-layout.test.ts`，分别检查零面积、重复别名和响应式布局。
- [ ] **3. 实现。** 编译新增组件、节点和批内依赖，原生组/列表/关联优先。区分资源与实例颜色、基础值与页覆盖；快照保留质量、平滑和扩边。用固定 Unity 样例 `Assets/Scripts/Core/Image.cs` 核对具名分格，资源写出再以配对样本核对。删除与重排需要明确指令和引用检查；不支持的结构应返回可定位缺口。
- [ ] **4. 见绿。** 重跑 T3.2 和 T2.2。核对生成的原生关联而非仅比较初始坐标，无新游戏侧依赖。
- [ ] **5. 提交。** `git commit -m "支持原生布局、九宫格和显式局部修改"`，限本任务文件。

### Task 4: 同一草稿经 SDK、CLI 和受控 MCP 操作

**Files:** 新建 `B/services/authoring-draft.ts`、`B/runtime/authoring.ts`、`packages/cli/src/commands/author.ts`；接入 `B/node.ts`、`B/docs.ts`、`packages/cli/src/{cli,contracts}.ts`、`packages/cli/package.json`、`pnpm-lock.yaml`、`packages/mcp/src/server.ts`、`scripts/contracts/{schema,transport}.mjs`。测试 `packages/backend/test/authoring-draft.integration.test.ts`、`packages/cli/test/author.integration.test.ts`、`packages/mcp/test/host-composition.integration.test.ts`。

**Interfaces:** `Draft = {id:string,baseline:string,digest:string,projectPath:string,plan:EditPlan}` 仅在宿主内流转；`stageAuthoring(projectPath:string, request:AuthorRequest, host:AuthorHost):Promise<Draft|AuthorResult>`，`AuthorHost` 提供授权根、私有暂存目录、运行时工厂和摘要存储。对外 `AuthorResult = {status:'blocked'|'planned'|'staged'|'unchanged'|'committed',blockers:Blocker[],draftId?:string,evidence:string[]}`。只暴露宿主生成的标识。

- [ ] **1. 写测试。** `new session stale baseline`：预演后人工移位，`t.is(result.blockers[0].code,'stale_baseline'); t.deepEqual(liveFiles,afterHumanEdit)`。`draft roundtrip`：`t.deepEqual(changedSources,['assets/Main/RewardPanel.xml']); t.deepEqual(liveFiles,before)`；重复意图只报 `unchanged`。`host parity`：相同 JSON 三入口读回等价，未注入宿主时 MCP 没有高层写入口。
- [ ] **2. 见红。** 先跑 `pnpm exec ava packages/backend/test/authoring-draft.integration.test.ts`；确认仅凭 revision 0 不够。
- [ ] **3. 实现。** 在受控副本打开现有 Backend 会话，预演、应用、验证、保存、重读。每次核对实际 revision；`baseline` 覆盖输入和授权，`digest` 绑定候选内容。CLI `ofgui author <project> --request <file> --mode draft --json` 将受限 YAML/JSON 解成同一结构，拒绝重复键、标签、别名和非数据值。MCP `openfairygui_host_author` 只在宿主显式注入时映射同一契约；计划不写正式文件。完整发布/预览能力缺失就报阻塞，不能偷换为草稿。
- [ ] **4. 见绿。** `pnpm contracts:generate`、`pnpm build` 后重跑 T4.2，再跑 `pnpm exec ava packages/cli/test/author.integration.test.ts packages/mcp/test/host-composition.integration.test.ts`。三入口都没有直接写真实 UI 文件；`pnpm docs:check` 验证同步的双语接入页和契约。
- [ ] **5. 提交。** 检查新增文件、生成物和安装依赖范围后 `git commit -m "通过同一授权宿主提供创作预演与隔离草稿"`。将证据交给 [P3](./2026-12-29-p3-verified-publishing.md)。
