# P1 工程保真与资源迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让正常工程可以精确修改并重读，遇到无法表示的数据或断链时保留原件。

**Architecture:** 从 [P0](./2026-12-29-p0-editor-coverage.md) 复现样例出发，贯通 Core 的 Reader、UAM、两条事务路径和 Writer。Backend 保留文件会话、保真检查及回滚；不另写 XML 修补脚本。

**Tech Stack:** Node.js 22+、pnpm 10.14.0、TypeScript、AVA、NodeIO。

**Spec:** [设计 §4–6、§9](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- 先读根及 Core、Backend 的 `AGENTS.md`。协议判断使用固定公开样例与版本证据，证据不足就暂停该字段，不能猜默认值或通过 `extras` 掩盖缺口。
- 使用临时目录和 `readProjectAsUam(new NodeIO(), path, {hydrateResourceBytes:true})`；不得直接修订用户工程、删除问题引用或跳过 `uam_fidelity_unsupported`。
- 事务保持 `expectedRevision`、失败不提交、验证 `valid` 且 `complete:true`、保存后重新打开。类型变化运行 `pnpm contracts:generate` 后检查生成差异。每次提交按路径只包含该任务、对应的生成文件、双语协议文档与矩阵证据。

## Review Focus

1. 未分组的 Loader 不能因为保存一次就出现伪造的组引用（T1）。
2. 组在同批操作中删除后不得残留引用（T1）。
3. 非默认字体设置被一次无关编辑清空（T2）。
4. 跨包有同 ID 的图片时不能绑定到当前包的同名项（T3）。
5. 引用迁移中途失败、目标 ID 冲突或外部引用不明时源文件不可丢失（T4）。

---

下文 `U` = `packages/core/src/uam/`，`IO` = `packages/core/src/io/`，路径均相对于仓库根。每项在验绿后同步 `agent/editor-matrix/evidence.json`，只有实际执行的列可升为已验证。

### Task 1: Loader 分组与现有模型一致

**Files:** 修改 `U/validate.ts`、`U/transaction-shared.ts`、`U/preflight/display.ts`、`U/preflight/projected-state.ts`、`U/property-updates.ts`；测试 `packages/core/test/uam-transaction-support.test.ts`、`packages/backend/test/xml-fidelity.integration.test.ts`。

**Interfaces:** 复用 `UamLoaderNode.group?: string`、`UamLoader3DNode.group?: string`、`validateUamProject(project)` 与 `applyUamTransaction(project, operations)`；无新公开方法。

- [ ] **1. 写测试。** `loader group survives a sibling edit`：Loader、Loader3D 分别带 `g1`，只改旁边文字；`t.is(reopened.group,'g1'); t.deepEqual(validateUamProject(after),[])`。`absent group stays absent`：`t.false('group' in ungrouped)`。`removed group blocks save`：同批移除 `g1` 未解绑应抛出，`t.deepEqual(project,before)`；同时解绑再删应成功。
- [ ] **2. 见红。** `pnpm exec ava packages/core/test/uam-transaction-support.test.ts -m '*group*'`，确认旧校验拒绝合法分组；核对已有负例，只替换错误假设，不弱化非组、跨组件和自引用拒绝。
- [ ] **3. 实现。** 先比对现有 `U/bridge-lift.ts`、`U/bridge-materialize.ts` 的可选组表示。未分组保持省略，显式解除用空串输入并归一；其余走同组件实际组 ID 校验，按最终投影处理同批删除。保持其他节点原有必填语义。
- [ ] **4. 见绿。** 重跑 T1.2 和 `pnpm exec ava packages/backend/test/xml-fidelity.integration.test.ts`，检查新会话中目标和其他成员未变，旧拒绝码未意外消失。
- [ ] **5. 提交。** `git add -p -- packages/core packages/backend/test agent/editor-matrix/evidence.json`，审阅暂存差异后 `git commit -m "按实际组引用校验和回读 Loader"`。

### Task 2: 字体与图片字段的取证及往返保护

**Files:** `packages/core/src/properties/font-resource.ts`、`packages/core/src/properties/image-resource.ts`、`IO/project-xml-protocol.ts`、`IO/project-package-reader.ts`、`IO/project-writer.ts`、`U/model.ts`、`U/bridge-lift.ts`、`U/bridge-materialize.ts`、`U/normalize.ts`、`U/validate.ts`；测试 `packages/core/test/write-project-package-metadata.test.ts`、`packages/backend/test/xml-fidelity.integration.test.ts`。

**Interfaces:** `writeProjectFromUam(io, project, projectPath, options?)` 与 `readProjectAsUam(io, projectPath, options?)` 不变。字段候选 `italicStyle`、`boldWeight`、`atlasPadding`、`disableTrim` 逐一核对适用标签、类型、缺省与显式值；不要把未证实的候选写成正式协议。

- [ ] **1. 写测试。** 每个候选先补 `unrepresented field blocks destructive write`：`t.deepEqual(sourceAfter,sourceBefore)`，无法表达时明确阻断；有一手配对样本才增加 `preserve <field> on rename`，断言 `t.deepEqual(rereadField,fixtureField)`、缺省字段不被凭空写出。包含非默认样例及分支。
- [ ] **2. 见红。** `pnpm exec ava packages/core/test/write-project-package-metadata.test.ts`；定位 Reader 首次丢失、模型转换或 Writer 省略的环节。若缺足够证据，只保留可证明的防丢测试和未验证记录。
- [ ] **3. 实现。** 先解决整个读写链都忽略字段、因而仅比较两次模型无法发现丢失的情况：在 `IO/project-package-reader.ts` 报告未承载的目标字段并阻止有损保存。对证据齐备的字段在最窄的正式类型建模，贯通读写和完整快照校验；有正式承载后切换为保真回读断言。不得借此改变其他标签的默认值。
- [ ] **4. 见绿。** 重跑 T2.2、Backend 保真测试及 `pnpm contracts:check`。未证实的字段仍是 P0 缺口，不能随整个文件的测试通过而关闭。
- [ ] **5. 提交。** 按每个已验证字段执行 `git commit -m "保护工程资源属性的读取与无损写回"`，仅提交审过的任务文件和生成差异。

### Task 3: 跨包图片的正式编辑支持

**Files:** `U/preflight/support.ts`、`U/preflight/projected-state.ts`、`U/reference-validation.ts`、`U/transaction-shared.ts`、`U/transaction-document-apply.ts`、`U/transaction-uam-apply.ts`；测试 `packages/core/test/uam-transaction-parity.test.ts`、`packages/core/test/write-binary.test.ts`。

**Interfaces:** 保留现有 `UamImageNode.resource` 的 `packageId` 和 `resourceId`。复用 `attachDisplayNode` 与 `setDisplayNodeProps`，按包身份查资源，不添加传输层私有字段。

- [ ] **1. 写测试。** `foreign image with local id collision`：A、B 均含 `icon`，A 明确使用 B 导出的图。`t.is(node.resource.packageId,'B'); t.is(node.resource.resourceId,'icon')`，两种应用路径及发布回读相同；B 未导出、错误类型、缺包时 `t.throws(apply); t.deepEqual(input,original)`。
- [ ] **2. 见红。** `pnpm exec ava packages/core/test/uam-transaction-parity.test.ts -m '*foreign image*'`，合法用例触发当前 `unsupported_cross_package_image_ref`。
- [ ] **3. 实现。** 以最终投影中的包、目标类型、导出状态和分支解析替代笼统拒绝。未指包时才是本包。保留像素命中只能使用同包图片等约束；资源改名联动文件提示和引用，不能只改 URL 文本。
- [ ] **4. 见绿。** 重跑 T3.2 与 `pnpm exec ava packages/core/test/write-binary.test.ts`，从独立二进制读取核对依赖包、资源身份和像素来源。
- [ ] **5. 提交。** 仅暂存本任务后 `git commit -m "按包身份校验跨包图片并保持引用"`。

### Task 4: 可预演的迁移与失败保护

**Files:** 新建 `packages/functions/src/resource-move.ts`，修改 `packages/functions/src/index.ts`、`U/transaction-contracts.ts`, `U/transaction-shared.ts`, `U/preflight/operation-shape.ts`, `U/index.ts`、`U/preflight/lifecycle.ts`、`U/transaction-preflight.ts`、`U/transaction-uam-apply.ts`、`U/transaction-document-apply.ts`；测试 `packages/functions/test/resource-references.test.ts`、`packages/backend/test/save-semantics.integration.test.ts`。

**Interfaces:** `planResourceMove(project: UamProject, request: MoveRequest): MovePlan`。`MoveRequest` 含 `source: UamResourceSelector`、`destination: {packageId:string,path:string}`、`external: 'clear'|'unknown'|'referenced'`；`MovePlan` 含 `operations: UamTransactionOperation[]`、`references: string[]`、`blockers: string[]`。外部状态由宿主核查，不能由模型自证。

- [ ] **1. 写测试。** `move preserves identity or blocks`：`t.deepEqual(conflict.operations,[]); t.true(unknown.blockers.length>0)`；迁移后重读所有使用方，包括 Gear、列表和实例。`failed move leaves source intact`：在临时目录注入目标写入失败，`t.deepEqual(await snapshot(root),before)`；不得漏掉旧文件移除的失败。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/resource-references.test.ts`，用同包改目录、跨包目标 ID 已占用和未知外部引用分别定位原操作缺口。
- [ ] **3. 实现。** 复用同包 `moveResource` 和已有 `moveComponent` 语义。跨包资源及引用图不能由现有批次无损表示时，定义正式 `relocateResource`，只收 `selector` 与 `destination`，在 Core 重新解析受影响的引用，保留资源 ID，并报告变化的包限定身份。检查目标冲突、缺字节、循环、外部引用和未支持的引用类型；不能完整迁移即拒绝。多资源目录按同一事务处理，不能先删后加。
- [ ] **4. 见绿。** 重跑 T4.2 和 `pnpm exec ava packages/backend/test/save-semantics.integration.test.ts`，同步[任务指引](../../guide/task-recipes.md)列出的 schema、诊断、双语说明及契约。`pnpm check:ci` 通过后才能宣称完整回归；私有工程验证另列。
- [ ] **5. 提交。** 审阅暂存范围，`git commit -m "按引用图预演并事务化迁移资源"`。把仍无法取证的字段和无法安全迁移的引用保留为阻塞项。
