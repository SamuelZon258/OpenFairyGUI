# Agent 集成 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一份可安装的 OpenFairyGUI Skill 与四个客户端入口的中英文教程。

**Architecture:** Backend 维护 Skill，`contracts:generate` 同时生成离线语料和公开分发目录。客户端仅使用安装版本的能力，不在公共仓库写入用户配置。

**Tech Stack:** Node.js 22+、pnpm 10.14.0、node:test、Skills CLI、VitePress、MCP stdio。

**Spec:** [接入设计](../specs/2026-12-30-agent-integration-design.md)

## Global Constraints

- 保持 `0.8.0-preview.1`，不改发布附件、标签或 npm 通道。只修改正式源，生成物不手改。
- 现有 ZIP 与 GitHub 独立安装的 Skill 分开说明。不得把未授权项目、真实凭据、客户端私有策略或个人路径带进仓库。
- 未验证的平台与能力必须明示，不以文档检查冒充实机验收。

## Review Focus

1. 旧 ZIP 未包含独立版增强指南，不能引用其索引没有的文档 ID（T1）。
2. 根目录分发与 Backend 主文件不一致、打包缺件或生成漂移（T1）。
3. 客户端把安装 Skill 当成工程写入许可，或在工具失败后改写 XML（T1）。
4. `agy mcp add` 意外写到用户级，或配置覆盖其他服务（T2）。
5. Windows 路径、启动器和 Node 版本不匹配，误用上游 npm 包（T2）。

## T1：单源 Skill 与分发验证

**Files:** `packages/backend/docs/skills/openfairygui/SKILL.md`、`scripts/contracts/output.mjs`、`scripts/contracts.test.mjs`、生成的 `skills/openfairygui/SKILL.md` 和 `packages/backend/src/generated/docs.ts`。

**Interfaces:** `generatedFiles(contract, root)` 返回的相对路径到正文映射增加公开入口；`skill` 文档 ID 保持不变。

- [ ] 在隔离样例中记录旧版、无 Skill 对照：让 Agent 定位奖励面板、计划三态和入场动画、遇到工具不可用与重复目标时停止。记录失败原话；不为未观察到的问题增加行为规则。
- [ ] `scripts/contracts.test.mjs` 加入 `distributed Skill matches installed Skill`：断言 `files['skills/openfairygui/SKILL.md'] === source`，源换行归一，且与 `docs.skill` 一致。`node --test scripts/contracts.test.mjs` 应因缺少分发文件失败。
- [ ] 在 `generatedFiles` 重用已校验的 `skillDocuments` 正文。保持目录名、YAML name `openfairygui`，description 以 `Use when` 开始，按实测缺口补任务索引、最小范例、易错点与阻断条件；不复制 schema。
- [ ] `pnpm contracts:generate`、`node --test scripts/contracts.test.mjs`、`pnpm contracts:check` 均成功；在临时消费者目录用 `npx skills@1.13.1 add <本地仓库绝对路径> --list` 发现唯一 `openfairygui`，手工复制与生成结果相同。
- [ ] 用同题复测。行为措辞每组至少 5 个新上下文，检查全部异常，修正并复测；不把本地对照当作特定模型发布评测。按明确路径提交源、测试及生成物。

## T2：双语接入与合并

**Files:** `README.md`、`README_EN.md`、`docs/{,en/}guide/getting-started.md`、`docs/{,en/}guide/installed-docs.md`，检查 `docs/{,en/}README.md` 导航。

**Interfaces:** 复用 T1 的 `skills/openfairygui/`，stdio 进程为 `node <解压目录>/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs`。`OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS` 仅填用户授权目录。

- [ ] 对照当前指南记录缺项：四入口项目/全局配置、Skill 安装/重载和只读验收。先在独立临时目录验证命令和 ZIP 内路径；用 `pi mcp`、`agy mcp`、`agent mcp` 帮助和官方资料核验参数。
- [ ] 首页保留原有 SDK、CLI 与边界说明，前置预览版和 Agent 接入。指南给出按客户端合并配置表、项目优先与用户级选项、Skills CLI 与手动安装、只读提示词、预演任务、诊断与回退。分别标注 MCP 与 Skill 的权限和作用域。
- [ ] `pnpm docs:check`、`pnpm check:fast --base origin/main` 与 `pnpm check:ci` 通过；只读握手要能读 index、workflow、skill 并与本地 CLI 比较。按路径提交双语文档，审查变更和测试证据。
- [ ] 重新核实远端与工作区，只有主分支仍是已验证工作分支祖先时才 `git merge --ff-only feat/headless-authoring`。在合并结果复验后正常推送 `origin main`，用 `git ls-remote origin refs/heads/main` 核对 SHA。若失败或分叉则停止，不强推、不删工作分支。
