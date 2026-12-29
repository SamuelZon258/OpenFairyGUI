# P3 双发布器、产物验收与可恢复提交 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让一个明确授权的项目用指定发布器生成并验证资源和代码；失败时保留草稿而不留下半套正式结果。

**Architecture:** Functions 规划影响并验证产物，Node 宿主独占进程和路径权限，Backend 管理操作日志与恢复。统一入口消费 [P2](./2026-12-29-p2-authoring-intent.md) 的 `Draft`，独立发布请求也必须从保存工程生成受控副本。

**Tech Stack:** TypeScript、Node.js 22+、pnpm 10.14.0、AVA、NodeIO、Sharp、可选 Windows FairyGUI Editor 6.1.4。

**Spec:** [设计 §5–8](../specs/2026-12-29-headless-authoring-design.md)

## Global Constraints

- `native` 和 `official` 显式互斥，禁止自动切换。官方软件、授权、项目插件和正式路径由宿主提供，均不写入开源 Skill 或从模型参数获取。
- 无法限制工程、全局插件、代码目录、外部绝对路径或延迟写入时，在编辑前阻断。副本不是系统沙箱；`-o` 不能隔离代码。禁止自动接管用户窗口、批量清空目录或上传工程。
- `F` = `packages/functions/src/`，`B` = `packages/backend/src/`。CLI/MCP 不复制执行逻辑。按包 `AGENTS.md` 同步生成契约、双语发布与架构文档。每次提交仅暂存任务文件及相应测试、文档和生成差异。

## Review Focus

1. 单包更新共享枚举，但不应把所有被引用的包都重发（T1）。
2. 未授权机器、未安装编辑器、插件越界或输出经过链接（T1、T2）。
3. 退出码 0、完成日志、甚至插件消息齐全仍可能交付错误代码（T3）。
4. 首次接管旧目录中手写扩展和同名人工改动（T4）。
5. 资源已更新而代码未写入时进程崩溃，恢复期间又有别人修改文件（T4、T5）。

---

### Task 1: 项目发布策略与影响范围

**Files:** 新建 `F/publish/profile.ts`、`F/publish/impact.ts`、`B/services/publish-preflight.ts`、`packages/functions/test/publish-impact.test.ts`，复用 `F/publish/resource-references.ts`、`B/path-policy.ts`。

**Interfaces:** `PublishProfile = {publisher:'native'|'official',target:string,branch:string,requiredPlugins:string[],outputs:OutputRule[],preview:'web'|'unity'|'none'}`。`OutputRule` 描述角色、相对模板、归属和必需标记。`planPublish(project:UamProject, changed:string[], profile:PublishProfile): PublishPlan`，`PublishPlan` 含 `profile`、`loadPackages`、`publishPackages`、`sharedOutputs`、`blockers`，前三组清单为稳定排序字符串数组，阻塞复用 P2 `Blocker[]`。

- [ ] **1. 写测试。** `dependency is not a rebuild`：Main 的按钮用 Shared 图，只改 Main 文案，`t.deepEqual(plan.loadPackages,['Main','Shared']); t.deepEqual(plan.publishPackages,['Main'])`，共享枚举只出现一次。修改导出类型则包含重建绑定的消费者。缺策略、外部路径、分支含糊、未获准插件要一次列全，`t.is(launches,0)`。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/publish-impact.test.ts`；用把依赖全部重发的反例确认判据。
- [ ] **3. 实现。** 宿主解析显式选定的项目配置 `openfairygui.json`，不自动创建；只读全局及包设置，校验真实路径、输出角色、插件依赖与执行环境。计算变更资源、反向引用、图集和生成文件闭包；区分空操作与全量授权。范围未知只提议全量，不执行。无配置的既有低层原生用法保持原语义；接入策略后入口不能绕开 `official`。
- [ ] **4. 见绿。** 重跑 T1.2，确认不执行插件，不创建输出文件；未授权的全量方案不能成为空 `-b` 参数。
- [ ] **5. 提交。** `git commit -m "按项目发布策略计算包和共享产物影响"`。

### Task 2: 两个发布器只写隔离输出

**Files:** 新建 `F/adapters/node/official.ts`、`F/adapters/node/run-publisher.ts`、`packages/functions/test/publisher-host.test.ts`；从 `F/node.ts` 导出。复用 `F/adapters/node/publish.ts` 的 `publishNode`。

**Interfaces:** `runPublisher(plan:PublishPlan, sandbox:PublishSandbox, host:PublisherHost):Promise<PublishRun>`。`PublishSandbox` 含独立 `projectPath`、`resourceRoot`、`codeRoot`、`logPath` 和候选 `digest`；`PublisherHost` 固定可信程序、插件集、隔离策略、超时与授权探测。`PublishRun` 含模式、摘要、退出码、是否超时、实际文件清单和逐包事件。

- [ ] **1. 写测试。** `official uses explicit packages`：在临时目录用只记录参数的测试进程检查 `t.deepEqual(args.slice(0,2),['-batchmode','-nographics']); t.is(args[args.indexOf('-b')+1],'Bag,GameSetting')`；全量才省略 `-b`。缺授权、超时和路径穿越均拒绝，`t.is(nativeCalls,0)`。另用真实小工程跑 `native`，核对输出只在副本内。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/publisher-host.test.ts`，确认缺安装不能变为默认原生发布。
- [ ] **3. 实现。** 两条路径均使用空输出、真实副本和经验证的插件集合。Node 只传入获准 hooks，不隐式扫描插件。官方程序通过参数数组调用，固定 `-p`、独立 `-logFile`，只用已验证的分支参数；对未验证的非默认分支停在预检。授权探测仅在授权准备阶段运行。只等待和清理本次子进程；副作用不可约束则拒绝启动。
- [ ] **4. 见绿。** 重跑 T2.2 和 `pnpm exec ava packages/functions/test/publish.test.ts`。测试进程只证明参数与隔离，不能代替 T3 的真实官方回归；Web 入口不得引入进程依赖。
- [ ] **5. 提交。** `git commit -m "在授权副本上分派原生和官方发布"`。

### Task 3: 识别假成功

**Files:** 新建 `F/publish/verify-output.ts`、`F/adapters/node/inspect-output.ts`、`packages/functions/test/publish-verification.test.ts`、`scripts/consumer/official-smoke.mjs`；复用 `scripts/consumer/artifact-eval.mjs` 的独立消费思路。

**Interfaces:** `verifyOutput(plan:PublishPlan, run:PublishRun, observed:OutputFacts): Verification`。`OutputFacts` 记录文件相对路径、摘要、解码后的包/资源/组件身份、图集尺寸与像素、代码符号及共享文件；`Verification = {ok:boolean,digest:string,failures:string[],files:OwnedFile[]}`，`OwnedFile = {root:string,path:string,role:string,digest:string}`，`root` 是授权根的逻辑标识。

- [ ] **1. 写测试。** `reject four false results`：包不存在返回 1，路径冲突返回 0 且无产物，插件未载入却报完成，缺模板有插件消息但缺类和 Binder 标记；逐例 `t.false(report.ok); t.deepEqual(report.files,[])`。单有 NullGfxDevice 启动着色器信息、其余证据完整时 `t.true(report.ok)`。补错误 ID、丢图集、混入旧产物的负例。
- [ ] **2. 见红。** `pnpm exec ava packages/functions/test/publish-verification.test.ts`，证明只按退出码或完成日志判断会错放三个用例。
- [ ] **3. 实现。** 从源工程和配置独立推导期望集合，校验每包开始、结束、错误及插件加载记录。NodeIO 回读二进制，Sharp 解码图集；核对 URL、成员、Binder 注册、共享枚举与声明角色。只把匹配无图形启动上下文的已知消息单列。`native` 使用结构化结果和独立回读，不要求官方日志。拒绝缺项、不可归属的额外写入与摘要不符。
- [ ] **4. 见绿。** 重跑 T3.2。在授权环境运行 `node scripts/consumer/official-smoke.mjs --profile <受信配置>`，独立副本试单包、多包、全量和四个故障；日志、清单、受保护目录前后摘要都在工程外。公开样例与真实插件分别记录，未运行不能记通过。
- [ ] **5. 提交。** `git commit -m "以实际产物和插件契约拦截发布假成功"`。

### Task 4: 首次接管、正式提交与恢复

**Files:** 新建 `B/services/output-ownership.ts`、`B/services/commit-journal.ts`、`packages/backend/test/commit-journal.integration.test.ts`。复用 `B/services/session-operation-queue.ts`、`B/path-policy.ts`，Node 文件操作留在 `B/node.ts` 或其专用依赖。

**Interfaces:** `planCommit(draft:Draft, verified:Verification, baseline:Ownership): ChangeSet`；`Ownership` 按逻辑根、相对路径、角色记录上次正式原始摘要。`ChangeSet` 含源与产物的创建、替换、受控删除、前后摘要和阻塞列表。`commitChanges(changes:ChangeSet, host:CommitHost):Promise<string>` 返回日志 ID；`recover(id:string, action:'resume'|'rollback'|'undo'|'redo', host:CommitHost):Promise<void>`。宿主提供独占写入期和私有日志目录。

- [ ] **1. 写测试。** `adopt baseline only` 保留 `.meta`、`.asmdef`、手写 `Behavior.cs` 与同名人工改动，`t.deepEqual(protectedAfter,protectedBefore)`；只有换行差异的已知生成文件保留原风格。`interrupted commit` 在资源写完、代码写前中断，重启恢复后 `t.deepEqual(await snapshot(workspace),before)`；有人改了文件时 `await t.throwsAsync(undo)` 且不覆盖新内容。
- [ ] **2. 见红。** `pnpm exec ava packages/backend/test/commit-journal.integration.test.ts`，未做每文件日志时应暴露半套产物。
- [ ] **3. 实现。** 首次用未编辑输入和同配置在空目录重发基线，不按扩展名接管。差异在预检集中处理。独占期内复核名称、真实路径、输入/目标原始摘要、候选和授权；同卷暂存及备份，先持久化每步日志再替换，失败逆序恢复。冲突保留草稿和备份，返回未恢复清单，未恢复事务阻止新提交。跨目录不承诺瞬时原子性。
- [ ] **4. 见绿。** 重跑 T4.2 与 `pnpm exec ava packages/backend/test/path-safety.integration.test.ts packages/backend/test/locking.integration.test.ts`，验证断点重放、撤销再重做和无独占条件时正式目录零写入。
- [ ] **5. 提交。** `git commit -m "以归属清单和恢复日志保护正式工程及产物"`。

### Task 5: 串联用户入口并锁定副作用

**Files:** 新建 `B/services/authoring-run.ts`；修改 `B/runtime/authoring.ts`、`B/node.ts`、`packages/cli/src/commands/{author,publish}.ts`、`packages/cli/src/contracts.ts`、`packages/mcp/src/server.ts`。测试 `packages/cli/test/author.integration.test.ts`、`packages/mcp/test/host-composition.integration.test.ts`。

**Interfaces:** `runAuthoring(projectPath:string, request:AuthorRequest, host:AuthorHost):Promise<AuthorResult>`，扩展 P2 的宿主组合上述能力及 `preview?: (draft:Draft) => Promise<{ok:boolean,digest:string,evidence:string[]}>`。宿主按日志 ID 暴露 `recover`，不接受模型提供的任意文件路径。 暂存阶段的 `blocked`、`unchanged` 原样返回。宿主记录各项探测，将独立阻塞去重后在编辑前一次返回决策清单。

- [ ] **1. 写测试。** `intent modes do not bleed`：计划、预览和仅草稿 `t.deepEqual(live,before)`；明确仅保存 `t.is(publishCalls,0)`；无变化不自动发布；缺必需预览返回 `blocked`。`official stays official`：SDK、CLI 和已授权 MCP 遇插件失败均保留同类诊断与草稿标识，`t.is(fallbackCount,0)`。 `all blockers before edit`：`t.deepEqual(blockerStages,['assets','authorization','publisher']); t.is(editCalls,0)`。
- [ ] **2. 见红。** `pnpm build` 后 `pnpm exec ava packages/cli/test/author.integration.test.ts`，确认草稿状态不能满足提交断言。
- [ ] **3. 实现。** 高层默认编辑走预检、暂存、所需预览、隔离发布、核验、正式提交；显式模式限制副作用。独立发布复用保存工程和同一守卫。每项必需证据与候选摘要一致；用户已要求发布时不得把 `staged` 当作成功。MCP 默认无发布权限，不能因注册只读工具获得写权限。
- [ ] **4. 见绿。** `pnpm contracts:generate`、`pnpm build` 后重跑 T5.2 和 MCP 测试；`pnpm docs:check`、`pnpm check:ci`。将官方环境验证与通用 CI 分列，未满足的预览条件交给 [P4](./2026-12-29-p4-runtime-preview.md)。
- [ ] **5. 提交。** `git commit -m "以统一宿主完成可恢复的创作与发布流程"`。
