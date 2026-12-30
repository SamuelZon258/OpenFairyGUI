# OpenFairyGUI

<p align="center"><img src="./docs/public/logo.svg" alt="OpenFairyGUI logo" width="160"></p>

[English](./README_EN.md) · [Agent 接入指南](./docs/guide/getting-started.md) · [上游文档](https://fairygui.dev/) · [更新日志](./CHANGELOG_CN.md) · [MIT](./LICENSE)

**无头创作预览版 · SamuelZon258/OpenFairyGUI**。无需启动桌面编辑器，即可用 CLI 检查 FairyGUI 工程、在副本中预演文案修改，或用 MCP 和 TypeScript SDK 接入有版本检查的编辑会话。

> **与 FairyGUI 的关系：** OpenFairyGUI 是围绕 FairyGUI 工程格式与工具链开发的非官方开源项目，并非 FairyGUI 官方产品。“FairyGUI”名称、Logo 及相关品牌标识的权利归其权利人所有；官方产品与信息请访问 [FairyGUI 官网](https://fairygui.com/)。

## 安装此分支的预览版

从 [GitHub 预发布页](https://github.com/SamuelZon258/OpenFairyGUI/releases/tag/headless/v0.8.0-preview.1) 下载 `OpenFairyGUI-*.zip`（不是源码 ZIP）。**此预览版未发布到 npm**；npm 的 `@openfairygui/*` 和 `@next` 指向上游，不要混装。

将整个 ZIP 解压到独立目录，查看 `README.txt`，按 `SHA256SUMS` 核对 `.tgz`。保留随附的私有 `package.json` 和所有压缩包的相对位置；`file:` 依赖和 `pnpm.overrides` 让各包使用同一套本地预览版。准备 Node.js 22.24.0 和 pnpm 10.14.0，在该 `package.json` 所在目录执行：

```bash
pnpm install --ignore-scripts
```

先确认解压目录中有 `node_modules/.bin/ofgui`（Windows 为 `ofgui.cmd`）和下方 MCP 启动器，避免误用全局命令。

```bash
pnpm exec ofgui --version
pnpm exec ofgui docs ls --json
pnpm exec ofgui doctor --json
```

核对 CLI 版本和文档的 `result.packageVersion` 均为 `0.8.0-preview.1`。版本不符或检查不完整时先排查，不要继续编辑。下文 CLI 和 SDK 示例都从该目录运行。

### Agent 接入：Pi、Antigravity CLI、Cursor IDE 和 Agent CLI

1. 在客户端工作区[安装共享 Skill](./docs/guide/getting-started.md#安装共享-skill)（可选）：用 Skills CLI，或把 [GitHub 独立版](./skills/openfairygui/SKILL.md)所在的 `skills/openfairygui/` 整个复制到 `.agents/skills/openfairygui/`。它只提供操作指南，不安装服务、不授予读写权限。`pnpm exec ofgui docs cat skill` 仍显示 ZIP 内原有的导航版。
2. 按[客户端配置表](./docs/guide/getting-started.md#按客户端配置与重载)选择工作区文件、合并服务项并重载。不要覆盖其他服务；`agy mcp add` 写全局。以下为新文件示例，将两个绝对路径分别换成解压目录中的启动器和获准访问的工程副本根目录：

```json
{
  "mcpServers": {
    "openfairygui": {
      "command": "node",
      "args": ["/absolute/path/to/preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs"],
      "env": {"OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS": "/absolute/path/to/MyProject"}
    }
  }
}
```

先让 Agent 执行[只读验收](./docs/guide/getting-started.md#最小连接检查)，对照解压目录中的 CLI：

> 读取 `openfairygui://docs/index`（仅支持工具时调用 `openfairygui_docs_read`，传入 `{"id":"index"}`），按索引读取 `workflow` 和 `skill`，报告安装版本、文档摘要和可用工具。不要打开工程会话、修改文件或安装依赖。工具不可用时停止并报告，不手改 XML。

### CLI：检查工程，预演文案修改

将 `./MyProject` 换成已授权的测试工程副本。运行 `pnpm exec ofgui validate ./MyProject --json`，仅在 `result.status` 为 `valid` 且 `result.complete` 为 `true` 时继续。若 `Main/MainView` 中只有一个名为 `title` 的文本节点，将以下内容保存为 `intent.json`：

```json
{"component":"Main/MainView","patch":[{"kind":"set","target":"title","props":{"text":"Reward"}}]}
```

```bash
pnpm exec ofgui author ./MyProject --request intent.json --mode plan --json
```

`plan` 不改源工程。要在隔离副本中应用计划，见[在副本中创作](./docs/guide/getting-started.md#在副本中创作)。不要省略 `--mode`：默认请求发布。未注入可信宿主时仅可显式使用 `plan`、`draft`。含 `openfairygui.json` 的工程使用 `ofgui publish` 时需要可信发布宿主。

### SDK：只读检查

在解压目录保存 `inspect.mjs`，替换工程路径后运行 `node inspect.mjs`：

```js
import { NodeIO } from '@openfairygui/core/node';
import { inspect } from '@openfairygui/functions';

const document = await new NodeIO().readProject('./MyProject/MyProject.fairy');
const report = inspect(document);
console.log(report.projectType, report.totals.packages);
```

## 一个 Agent 任务示例

> 将授权工程的奖励面板配置为“未达成 / 可领取 / 已领取”三种状态：用控制器和 gear 联动按钮文字、交互与已领取标记，保持其他内容不变。先查询并预演整批操作，获准后提交并验证，通过后另获授权再保存并回读。遇到目标不唯一、revision 冲突、验证失败或不完整时停止并报告，保留未保存的修改。

[接入指南](./docs/guide/getting-started.md#完成首个编辑任务)提供待编辑工程和三状态验收表；[奖励面板](./docs/guide/examples.md#三状态奖励面板)、[布局和入场动画](./docs/guide/examples.md#奖励面板布局与入场动画)、[模板生成卡片](./docs/guide/examples.md#从模板生成奖励卡片)均已纳入 SDK 和真实 MCP 消费者验证。

## 为什么适合 Agent

- **先查契约再调用**：operation、方法输入输出和诊断来自正式类型与安装版本文档，CLI 与 MCP 共用同一份语料。
- **修改有依据**：查询返回实际属性与 revision，预演给出变更影响，提交和保存分别检查 revision；冲突需要刷新并重新规划。
- **如实报告失败**：缺少源字节、保真写回受限、路径拒绝或验证不完整都有明确结果，宿主可保留会话并处理原因。
- **消费未保存状态**：`readSessionState` 与 `readResourceBytes` 提供有界、独立的模型和主资源字节副本，按编辑 revision 校验；读取不会触发保存或补读磁盘。

**[单组件保存](./docs/guide/contracts.md#单组件保存)需单独授权**。`saveComponent` 要求原始 Node 持锁会话、无分支、完整读取、`full` 保真和可逐字节规范回写的目标 XML。整个会话只能用 `setDisplayNodeProps` 独立修改 `text` 节点的 `props.text`，新旧文本均不能含 `ui://`。默认 stdio 不提供此工具；MCP 宿主须显式配置 `toolPolicies.openfairygui_backend_save_component`。其他修改可能仍待保存，切勿自动关闭脏会话或回退到全量保存。

[任务评测](./docs/guide/agent-evaluations.md)检查真实编辑、冲突处理与安全停止。CI 中的 reference 运行验证工具链和判定器；真实模型评测单独执行，不以确定性检查代替模型成功率。

[编辑器动作覆盖与缺口](./docs/guide/agent-evaluations.md#编辑器动作覆盖与缺口)按目标、发布器和动作逐列记录公开证据。Unity 原生编辑与回读测试不能替代官方发布、实机预览或真实模型验收；目前尚未达到完整发布门槛。

## 包导航

| 包（链接指向上游 npm） | 用途 |
|---|---|
| [`@openfairygui/mcp`](https://www.npmjs.com/package/@openfairygui/mcp) | MCP tools、resources 与 prompts |
| [`@openfairygui/cli`](https://www.npmjs.com/package/@openfairygui/cli) | 检查、验证、发布、恢复及离线文档命令 |
| [`@openfairygui/backend`](https://www.npmjs.com/package/@openfairygui/backend) | 会话、revision、查询、预演、事务提交与保存 |
| [`@openfairygui/core`](https://www.npmjs.com/package/@openfairygui/core) | UAM、工程读写与二进制协议 |
| [`@openfairygui/functions`](https://www.npmjs.com/package/@openfairygui/functions) | 检查、验证、发布与恢复工作流 |

默认 MCP 提供 Backend 会话编辑，不开放发布。发布已保存工程与可信本地产物的受限恢复可使用单独授权的 CLI / Node 工作流。SDK 入口与宿主边界见[包与工具](./docs/guide/packages.md)，发布与恢复范围见[可运行示例](./docs/guide/examples.md)。

## 推荐项目

### FairyGUI Editor Online

[FairyGUI Editor Online](https://editor.fairygui.dev/) 是基于 OpenFairyGUI 构建的浏览器端 FairyGUI 工程编辑器，支持从本地文件夹或 ZIP 导入工程，并在浏览器中编辑、保存、发布与预览。

[在线体验](https://editor.fairygui.dev/) · [GitHub 仓库](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online)

## 深入使用

| 方向 | 文档 |
|---|---|
| 接入与示例 | [Agent 接入指南](./docs/guide/getting-started.md) · [包与工具](./docs/guide/packages.md) · [可运行示例](./docs/guide/examples.md) |
| Agent 契约与诊断 | [安装版本文档](./docs/guide/installed-docs.md) · [契约查询](./docs/guide/contracts.md) · [诊断与恢复](./docs/guide/diagnostics.md) · [任务评测](./docs/guide/agent-evaluations.md) |
| 架构与协议 | [架构总览](./docs/architecture-overview.md) · [完整文档索引](./docs/README.md) · [API Reference](https://fairygui.dev/api/) |
| 参与开发 | [开发与验证](./docs/guide/development.md) · [开发任务指引](./docs/guide/task-recipes.md) |

**设计与计划（不代表预览版已实现全部能力）**：[面向 AI 的无头创作与发布](./docs/superpowers/specs/2026-12-29-headless-authoring-design.md) · [P0–P6 实施计划](./docs/superpowers/plans/2026-12-29-p0-editor-coverage.md) · [历史引用兼容、Unity 预览与项目原生发布](./docs/superpowers/specs/2026-12-30-unity-preview-and-native-publishing-design.md)

## 当前状态与边界

预览版 API 仍可能演进。浏览器宿主使用运行时无关入口或明确的 `/web` 入口，并注入宿主能力。无法保真写回时会拒绝保存；预演或状态读取成功不保证后续写盘、发布或渲染成功。

## 本地开发

准备 Git、`.node-version` 推荐的 Node 和 `package.json` 指定的 pnpm，然后在仓库根目录执行：

```bash
pnpm repo:setup
```

日常修改按[开发指南](./docs/guide/development.md#验证入口)选择验证入口；完整 CI 复现使用 `pnpm check:ci`。

## License

[MIT](./LICENSE)

<!-- product-facts:start -->
Package: `0.8.0-preview.1` · Backend contract: `4.0.0` · Capability schema: `16`

Operations: 42 · Backend methods: 18 · CLI commands: 18 · Diagnostic codes: 107
<!-- product-facts:end -->

[贡献](./CONTRIBUTING.md)
