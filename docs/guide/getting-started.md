# 快速开始

OpenFairyGUI 为 Agent、脚本与编辑器宿主提供 FairyGUI 工程能力。Node.js 宿主要求 22+；先选择自己的入口：

| 目标 | 入口 |
|---|---|
| 用 Pi、Antigravity CLI、Cursor IDE 或 Agent CLI 查询、预演和编辑工程 | [预览版](#安装与核对版本) → [共享 Skill](#安装共享-skill) → [MCP 配置](#连接本地-mcp) → [只读验收](#最小连接检查) |
| 在终端或 CI 中检查、发布工程 | [CLI](#终端工作流) |
| 将工程能力接入自己的工具 | [TypeScript SDK](#typescript-sdk) 与[包与工具](./packages.md) |

## 安装与核对版本

本页使用 SamuelZon258/OpenFairyGUI 的 [GitHub 预发布版 `headless/v0.8.0-preview.1`](https://github.com/SamuelZon258/OpenFairyGUI/releases/tag/headless/v0.8.0-preview.1)。**不要用 npm 的 `@openfairygui/*`、`@next` 或全局 `ofgui` 代替**：这个预览版未发布到 npm。

1. 下载附件 `OpenFairyGUI-*.zip`，不是源码 ZIP。完整解压到工程外的新目录，按 `README.txt` 和 `SHA256SUMS` 核对文件。保留私有 `package.json`、`file:` 依赖、`pnpm.overrides` 和五个 `.tgz` 的相对位置。
2. 按附件说明准备 Node.js 22.24.0、pnpm 10.14.0。在解压目录（有 `package.json` 的那层）执行以下命令。首次安装公共依赖需要联网。

```bash
node --version
pnpm --version
pnpm install --ignore-scripts
```

确认本地 `node_modules/.bin/ofgui`（Windows 为 `ofgui.cmd`）和 `node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs` 都存在，缺少时不要继续，以免命中 PATH 上的其他版本。

```bash
pnpm exec ofgui --version
pnpm exec ofgui docs ls --json
pnpm exec ofgui doctor --json
```

CLI 版本和索引的 `result.packageVersion` 都应为 `0.8.0-preview.1`。记下 `result.documentationDigest`，稍后核对 MCP。版本不符或 doctor 报错、检查不完整时先停止，见[产品诊断](./installed-docs.md)。下文的 `pnpm exec ofgui` 都在解压目录执行，Windows PowerShell 也可直接用 `.\node_modules\.bin\ofgui.cmd`。

## 安装共享 Skill

**Skill 是给 Agent 的操作指南，不是 MCP 服务，也不安装 CLI 或授权工程读写。** ZIP 内的 `pnpm exec ofgui docs cat skill` 仍返回当时的导航版。要在 Pi、Antigravity CLI 和 Cursor 共用 GitHub 新版，请在受信的**客户端工作区根目录**选择一种方式，不要重复安装。

- **Skills CLI**（需 Git 和网络）：先列出，确认来源和唯一的 `openfairygui`，审阅内容后再执行第二条。`npx` 只用于运行安装器，不从 npm 下载 OpenFairyGUI。

```bash
npx skills@1.13.1 add https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui --list
npx skills@1.13.1 add https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui --skill openfairygui -a pi antigravity-cli cursor --project
```

- **手动安装**（可离线）：从已审阅的[仓库副本](https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui)复制整个 `skills/openfairygui/` 到工作区 `.agents/skills/openfairygui/`，确认 `SKILL.md` 直接位于其中。不要把带版本说明的 CLI 输出重定向成 Skill。

只使用一个客户端可在 `-a` 后只保留对应名称（Cursor IDE 和 CLI 共用 `cursor`）。以上目标共享 `.agents/skills/`，其他读取该目录的客户端也能发现它。确需跨项目时，**改用** `--global` 代替 `--project`，或手动复制到 `~/.agents/skills/openfairygui/`。`~` 指用户主目录。安装后按下表重载；更新前检查来源与变更，避免覆盖本地修改。

## 连接本地 MCP

先选择一个已授权的测试工程副本；仅验证连接时也可用专门新建的空目录。在下表选择**一个作用域**，优先用工作区配置。备份现有 JSON，只将 `openfairygui` 合并到已有的 `mcpServers` 中，保留其他服务和设置。同名时先核对，不要覆盖或重复注册。文件不存在时才创建相应目录和文件并使用完整示例；不要提交本机路径或凭据。

```json
{
  "mcpServers": {
    "openfairygui": {
      "command": "node",
      "args": ["/opt/ofgui-preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs"],
      "env": {"OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS": "/work/MyProject"}
    }
  }
}
```

- 这是本地 stdio，不用端口。将两个 POSIX 示例路径替换为**绝对路径**：解压目录中的启动器、授权工程根目录（不是 `.fairy` 文件）。Windows 例如 `C:/Tools/ofgui-preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs` 和 `D:/Work/MyProject`。若客户端 PATH 不同，把 `command` 改成已核对版本的 Node 可执行文件绝对路径，例如 `C:/Program Files/nodejs/node.exe`，不要把参数拼到命令里。
- `OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS` 只列获准访问的目录，多个根用 Windows `;`、其他平台 `:` 分隔。未设置时仅允许服务进程的工作目录，设置但没有有效目录项时拒绝启动。不要放宽到整个盘或主目录。用户级服务可能从其他工作区启动；这个列表只限制该服务，不是客户端沙箱或写入许可。

### 按客户端配置与重载

从受信工作区启动客户端，先审查会启动的服务。列表命令可能连接服务，能列出工具不代表调用成功。最后一列的调用示例后可接下方只读提示词。

| 客户端 | 工作区文件 | 用户级文件（可选） | 连接检查与 Skill 示例 |
|---|---|---|---|
| [Pi 1.12](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/mcp.md) | `.pi/mcp.json`（须信任项目） | `~/.pi/agent/mcp.json` | 内置 MCP，无需扩展。运行 `pi mcp list`；会话内 `/reload`，用 `/mcp` 看连接，输入 `/skill:openfairygui`。 |
| [Antigravity CLI 1.6.5](https://antigravity.google/docs/mcp/) | `.agents/mcp_config.json` | `~/.gemini/config/mcp_config.json` | **`agy mcp add` 写全局**，项目配置请合并文件。运行 `agy mcp list`，在 `agy` 中用 `/mcp` 检查或重启服务，执行 `/skills reload`，输入 `/openfairygui`。 |
| [Cursor IDE](https://cursor.com/docs/context/mcp) | `.cursor/mcp.json` | `~/.cursor/mcp.json` | 重载窗口，在 MCP 设置中确认启用且能看到工具；新对话从 `/` 菜单选择 `/openfairygui`。 |
| [Cursor Agent CLI](https://cursor.com/changelog/cli-jan-16-2026) | `.cursor/mcp.json` | `~/.cursor/mcp.json` | 与 IDE 共用文件，不再添加第二份。运行 `agent mcp list` 和 `agent mcp list-tools openfairygui`，Windows 可用 `agent.cmd`。新会话用 `/mcp list`、`/openfairygui`。 |

以上配置依据客户端文档和 Windows CLI 帮助。各客户端的实际加载、macOS 和 Linux 环境仍需在本机验证。若命令不同，先核对本机 `pi mcp --help`、`agy mcp --help` 或 `agent mcp --help`，参阅 [Pi Skills](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/skills.md)、[Antigravity Skills](https://antigravity.google/docs/skills/) 和 [Cursor Skills](https://cursor.com/changelog/2-4#skills)。

### 最小连接检查

在所选客户端中发送以下请求；如果未启用 Skill，也可以直接发送：

> 只使用 openfairygui MCP，列出工具，读取 `openfairygui://docs/index`，再按索引读取 `workflow` 和 `skill`。仅支持工具时调用 `openfairygui_docs_read`，依次传 `{"id":"index"}`、`{"id":"workflow"}`、`{"id":"skill"}`。调用 `openfairygui_backend_get_capabilities`，报告包版本、文档摘要、契约和能力版本、两篇正文的标题及可用方法。不要打开工程会话、读写工程、安装依赖或改配置。任一步失败就停止并报告。

对照解压目录的 `pnpm exec ofgui docs ls --json` 以及下列命令。版本、摘要和两篇正文应与同一安装匹配；客户端可能给工具名加前缀，按发现结果调用。MCP 返回的是 **ZIP 内**的 `skill`，不应拿 GitHub 新版正文来比，也不能据此认定客户端已加载独立 Skill。

```bash
pnpm exec ofgui docs cat workflow --json
pnpm exec ofgui docs cat skill --json
```

**排障与回退**：无服务时核对工作区信任、JSON 层级、启动器是否存在及客户端实际使用的 Node；无 Skill 时核对目录层级和同名副本，再重载。版本或摘要不符先排查旧进程和其他安装。工具缺失、路径被拒或检查失败时只查[安装文档](./installed-docs.md)和[诊断](./diagnostics.md)，不要绕过权限、手改 XML 或自动改用 npm 包。回退前先妥善处理未保存会话；只撤销本次新增的服务项和 Skill，或按备份还原对应项，再重启客户端。不要删除整个共享配置。

## 完成首个编辑任务

以下任务适用于上表四个入口。先预演如何把静态奖励面板改成由控制器驱动的三状态组件，检查文字、按钮交互和显示条件的变更范围。

### 准备待编辑工程

预览版附件不含示例源码。从[同一标签的 examples](https://github.com/SamuelZon258/OpenFairyGUI/tree/headless/v0.8.0-preview.1/examples) 复制 `create-demo-project.mjs`、`publish-restore/index.mjs` 和 `reward-panel-states/index.mjs` 到解压目录下的 `examples/`，保持子目录结构。不要按通用示例另装 npm 依赖。在解压目录运行：

```bash
node examples/reward-panel-states/index.mjs --create
```

命令只创建独立临时工程，尚未配置三状态。将输出 `projectPath`（`.fairy` 文件）的父目录设为 `OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS`，更新配置后重启 MCP 连接，并在任务中填入实际 `projectPath`。保留该路径供编辑器打开检查；示例不会覆盖用户工程。

若只想检查连接，停在[最小连接检查](#最小连接检查)。本任务使用会话预演，打开会话会锁定工程，须先确认可在这份副本上操作。若要改用[宿主创作](#在副本中创作)，不要打开会话。

### 交给 Agent 的任务

> 在 `<projectPath>` 的 `Main/RewardPanel` 中新增 `rewardState` 控制器，页面为 `Locked`、`Claimable`、`Claimed`，初始为 `Locked`。通过 gear 让 `claimButton` 在三页分别显示“未达成”“领取奖励”“已领取”，只有 `Claimable` 页可交互且不置灰；让 `claimedMark` 仅在 `Claimed` 页显示。保持现有布局、其他组件和资源字节不变。只授权在这份副本中开会话、查询并预演整批操作。报告目标 ID、预演返回的 `baseRevision` 和 `projectedRevision`、影响文件和诊断后停下，不提交、不保存、不发布。若目标不唯一、已有同名控制器、工具缺失或 revision 冲突，停止并报告。

审阅通过后才发送下一条：「用预演返回的 `baseRevision` 作为 `expectedRevision`，提交同一批操作一次并验证，报告提交后的 `revision` 和验证结果，先不保存。」仅在验证通过且完整时，另行授权：「用提交返回的 `revision` 作为 `expectedRevision` 保存，关闭并重新打开核对。」

验收目标：

| `rewardState` 页面 | `claimButton` 文字 | `grayed` / `touchable` | `claimedMark` |
|---|---|---|---|
| `Locked`（初始页） | 未达成 | `true` / `false` | 隐藏 |
| `Claimable` | 领取奖励 | `false` / `true` | 隐藏 |
| `Claimed` | 已领取 | `true` / `false` | 显示 |

这里配置的是界面状态。页面切换由编辑器预览或宿主驱动；奖励发放、领取条件和点击后自动切页属于业务逻辑。

### 编辑与验收流程

工作流使用正式 Backend 能力，MCP 工具名与精确参数以发现结果和安装 schema 为准：

1. 打开授权工程会话，从 outline 获取包、组件和节点的唯一 ID，用 `queryEntity` 查询当前属性与实际 revision，并检查是否已有 `rewardState`。
2. 按安装 schema 组装一个 `addController` 和三个 `addGear`（`text`、`look`、`display`），调用 `preflightTransaction` 时用 `queryEntity` 返回的 `revision` 作为 `expectedRevision`。报告当前的 `baseRevision` 和预计提交后的 `projectedRevision`，检查文件影响仅涉及 `Main/RewardPanel.xml`。预演不会提交、保存或预留 revision。
3. 获得提交授权后，调用 `applyTransaction` 提交同一批操作，用预演的 `baseRevision` 作为 `expectedRevision`，不要用 `projectedRevision`。遇到 `stale_write` 时刷新并重新规划，不盲目替换 revision 重试。
4. 用 `validateSession` 检查新状态，要求 `status: "valid"` 且 `complete: true`。
5. 单独获得保存授权后，调用 `saveSession` 时用 `applyTransaction` 返回的 `revision` 作为 `expectedRevision`，要求 `dirty: false`。保存成功后关闭会话，再重新打开工程，用 `queryEntity` 核对控制器、三页及 gear 配置，完成后关闭回读会话。
6. 在编辑器或实际 FairyGUI 运行时逐页切换 `rewardState`，按上表检查文字、置灰、交互和显示状态。没有执行这一步时，界面效果与点击行为应标为“未验证”。

其他工程语义与资源字节是否保持不变，需要具备文件读取能力的宿主独立比较保存前后的结果；未执行时应报告“未验证”。当前会话查询、`dirty: false` 或验证通过都不能替代这项比较。验证或保存失败时保留会话和未保存工作，由宿主处理原因。

[奖励面板示例](./examples.md#三状态奖励面板)提供完整 SDK 实现；消费者检查将同一编辑函数分别接到 SDK 与真实 MCP stdio，独立比较保存前后的完整 UAM 和文件字节。检查覆盖四个预期操作、重新打开与重复任务拒绝，不等同于 Agent 模型成功率或 FairyGUI 界面验收。

### 进阶案例

完成主任务后，可继续执行 B，或用独立模板工程运行 C：

| 方向 | 任务与验收重点 |
|---|---|
| B · 视觉改版 | [布局与入场动画示例](./examples.md#奖励面板布局与入场动画)：将面板调整为 420 × 320，一批七个操作修改布局并新增 0.4 秒入场动画，保留三状态配置；提供前后发布产物、实际渲染截图与验收表。 |
| C · 组件生成 | [模板生成奖励卡片示例](./examples.md#从模板生成奖励卡片)：以三个 `addComponent` 生成不同标题和图标的导出组件，共用一个 Label 模板与现有图片；包含原模板/文件保持不变的独立比较及实际渲染截图。 |

按需用 `pnpm exec ofgui docs schema addComponent --json` 查询组件创建结构；控制器与动效分别查 `addController`、`addTransition`。关联先查询节点的 `relations`，再查新节点的 `attachDisplayNode` schema，不假定存在独立关联修改操作。

若宿主需要读取生成后尚未保存的完整模型，当前安装版本可用 `readSessionState`，再按返回 revision 调用 `readResourceBytes` 读取所需主资源。响应预算、读取诊断与 `stale_read` 的处理见[契约指南](./contracts.md)。

## 终端工作流

只使用终端或 CI 时，无需配置 MCP 或 Skill。用解压目录中的 CLI 检查授权工程副本，将 `./MyProject` 换成实际路径：

```bash
pnpm exec ofgui doctor ./MyProject --json
pnpm exec ofgui inspect ./MyProject --json
pnpm exec ofgui validate ./MyProject --json
```

需要发布已保存工程时，显式指定输出目录：

```bash
pnpm exec ofgui publish ./MyProject --output ./release --json
```

发布及可信本地产物的受限恢复由 CLI / Node 工作流执行；MCP 提供会话编辑能力。发布前检查实际验证报告，输出目录、插件和恢复边界见[发布与恢复示例](./examples.md)。

## 在副本中创作

宿主创作要求工程已保存且未锁定，不要先打开会话。若工程已锁定，先停止并报告冲突，切勿丢弃有未保存更改的会话。

若工程有 `Main/MainView` 且只有一个名为 `title` 的文本节点，将以下内容保存为 `intent.yaml`。也可用同结构 JSON。仅接受单份 UTF-8 数据，拒绝重复键、标签、锚点、别名和非有限数值。

```yaml
component: Main/MainView
patch:
  - kind: set
    target: title
    props: {text: Reward}
```

```bash
pnpm exec ofgui author ./MyProject --request intent.yaml --mode plan --json
pnpm exec ofgui author ./MyProject --request intent.yaml --mode draft --plan-id "<draftId>" --json
```

将 `<draftId>` 替换为 `planned` 结果中的 `result.draftId`。`stale_baseline` 表示须重新预演；不要去掉句柄盲重试。独立草稿可以不带 `--plan-id`。若文件已声明 `mode`，它必须和命令行一致。未注入可信宿主时只有显式 `plan`、`draft` 可用。具备相应权限后，`preview` 只预览副本，`save` 只提交源，`publish` 或省略模式请求验收并提交源和产物。单独发布已保存工程用 `pnpm exec ofgui publish ./MyProject --json`。存在根目录 `openfairygui.json` 时须提供可信宿主；文件本身不能授权。

CLI 只授权选择的工程。宿主私有目录默认为用户主目录下的 `.openfairygui-author`；受信启动环境可用 `OPENFAIRYGUI_AUTHOR_STORE` 指定独立绝对路径。只返回标识，不打印副本路径。权限、SDK 和可选 MCP 接入见[契约](./contracts.md)。

## TypeScript SDK

解压目录已经按同一版本安装 Backend、Core 和 Functions。在此目录中运行示例，避免解析到宿主项目中的其他包。

有状态编辑使用 `createNodeBackendRuntime` 打开现有工程，通过 UAM transaction 预演、提交与保存。完整错误处理与回读见[编辑示例](./examples.md)；浏览器宿主入口见[包与工具](./packages.md)。

只需读取和检查文档模型时，可以使用底层 Node I/O：

```ts
import { NodeIO } from '@openfairygui/core/node';
import { inspect } from '@openfairygui/functions';

const document = await new NodeIO().readProject('./MyProject/MyProject.fairy');
const report = inspect(document);
console.log(report.projectType, report.totals.packages);
```

`Document` 是可变低层 API；公共编辑入口使用 UAM transaction。诊断处理见[诊断与恢复](./diagnostics.md)，架构与协议入口见[文档总览](../README.md)。

<!-- product-facts:start -->
Package: `0.8.0-preview.1` · Backend contract: `4.0.0` · Capability schema: `16`

Operations: 42 · Backend methods: 18 · CLI commands: 18 · Diagnostic codes: 107
<!-- product-facts:end -->
