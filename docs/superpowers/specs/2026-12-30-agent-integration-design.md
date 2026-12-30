# Pi、Antigravity CLI 与 Cursor 接入设计

## 目的与边界

让使用 GitHub 预览版的开发者能安装一次 OpenFairyGUI Skill，在 Pi、Antigravity CLI（`agy`）、Cursor IDE 和 Agent CLI 中分别连接本地 stdio MCP，先验证版本和工具，再处理授权的 FairyGUI 工程。提供中英文入口、项目级与用户级步骤。安装 Skill 不安装程序、不扩大根目录权限，也不代表授权写盘。

## 方案选择

- 仅说明手工复制：简单，但不便发现和更新。保留为离线选项。
- **采用标准 Skill 目录与 Skills CLI**：`packages/backend/docs/skills/openfairygui/` 为唯一维护源；通过现有契约生成流程输出根目录 `skills/openfairygui/`，检查内容漂移。三个客户端可共享 `.agents/skills/openfairygui/`，MCP 注册则按各客户端区分。
- 不做自动写入个人配置的安装器，不把个别使用者的 Hook、机器路径、凭据或工作区策略打进公共包。

## 用户体验与验收

README 引导下载 `headless/v0.8.0-preview.1` 发布附件，区分上游 npm 与本分支。发布附件中的旧导航 Skill 保持不变；独立安装的新版只导航到已安装工具真实提供的能力，不改变历史附件或版本号。列出 Windows 与 POSIX 路径、配置合并、重载、只读验收和常见失败处理。以一个可复现的组件编辑任务展示从能力发现、精确定位、预演到授权执行、验证和回读的过程，按需指向创建、控制器、关联和动效资料。不把手写 XML 当作工具故障的回退方案。

以基线与带 Skill 的对照、契约生成检查、安装消费者测试、双语文档检查和完整仓库验证为验收依据。分别记录客户端文档核对、真实 MCP 调用与实际客户端加载证据，不互相替代。只合入已验证的提交，保留工作分支，不创建标签、Release 或 npm 发布。
