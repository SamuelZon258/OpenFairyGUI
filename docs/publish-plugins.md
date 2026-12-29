# Publish 插件

本文记录 OpenFairyGUI Node 发布链路当前支持的插件口径。这里的插件只面向
OpenFairyGUI 自动化发布链路，不等同于 FairyGUI 编辑器插件。

## 宿主边界

Node 的 `preflightPublish` 是独立的只读检查，不扫描或加载插件。宿主提供本次受限环境的完整插件与模块清单（名称、所属发布器、是否获准、依赖名），必须恰好覆盖策略要求的传递闭包。缺项、多项、同名、跨协议或未获准均阻断。宿主还必须确认全局插件与延迟写入受控。清单不是实际加载或生成成功的证据。

隔离入口 `runPublisher` 不发现插件，副本不含 `plugins/`。宿主在受限环境中固定依赖与模块身份，只给策略直接指定的原生插件提供已加载的 hooks，按策略顺序传给 `publishNode`（没有则传 `[]`）。启动 hook 不能重写选择、输出或候选模型；hook 失败中止执行。每个必需插件至少要有一个可执行的 hook；若只提供 `genCode` 且全局 `allowGenCode` 为 `false`，则在原生发布前阻断。原生适配器在各 hook 调用前后和暂存资源目录替换前检查超时。官方路径不接收 Node hooks，宿主必须约束编辑器实际可加载的项目、用户和全局插件。无法约束加载或后续写入时不得运行。

需要验收时，宿主必须在发起作业时提供 `PublisherLease.inspection`。有代码输出的官方或自定义插件配置还须提供独立的 `expectedCode(candidate, plan)`，在启动前只根据候选源和已批准规则返回完整 UTF-8 文本及声明、组件 URL 和成员类型、逐 URL 的 Binder 注册语句、共享枚举条目。每个类文件对应一个组件；不能证明映射就阻断。验收核对实际代码，只有 CRLF/LF 可归一化，不接受注释中的标记替代代码。无插件的内建生成使用源模型与目标模板并另查 API；纯资源作业不要求代码契约。

内建生成器在验收发布的编辑或分派前检查 C# 或 TypeScript 最终类名、字段名和类型名。使用普通 ASCII 标识符，避免语言关键字、`URL` 等模板固定成员及生成访问器的名称。Unity 还逐段检查生成的命名空间。非法名称以 `codegen_identifier` 阻断。这不等于编译用户代码，也不对自定义契约强加内建语法。

官方模式还要求宿主提供经该版本验证的 `parseOfficialLog(bytes)`，解析完整原始日志，不能直接返回成功标志。遇到未知诊断必须拒绝。验收要求所有插件及依赖在首包前都有加载记录，每包恰有一次开始及随后结束；错误、未知事件和重复记录均阻断。仅区分启动期已知的 NullGfxDevice 着色器事件。这里的结构化事件不是官方日志语法；仓库没有默认官方解析器或项目插件实现。

授权回归脚本保留原始 `authorized()` 动态授权检查及其调用对象。不存在的包场景须同时满足退出码 1、无产物文件和受信解析器从本次绑定日志提取的 `{type: "error", reason: "unknown-package"}` 事件。缺模板场景须有必需类或 Binder 契约差异（除 `code_contract` 外还有 `code_contract:<role>:<path>`）；只有共享文件不符不算。这些是离线证据检查，不代表真实官方回归已通过。

只有 Node adapter（`@openfairygui/functions/node` 的 `publishNode()`）会从工程 `plugins/` 目录自动发现和加载 publish 插件。

- 低层 `publish()` 内核不访问 Node 文件系统；它只执行调用方通过 `PublishOptions.plugins` 注入的 hooks。
- `publishBrowser()` 不注入插件，因此 browser-safe 发布不会加载 Node 插件。
- `genCode` 仍是通用发布后的处理能力；Node adapter 默认启用，browser adapter 默认关闭。

CLI `ofgui publish project.fairy --no-plugins` 禁用工程插件发现和执行；Node SDK 使用 `publishNode({ plugins: [] })`。默认插件以当前进程权限执行 JavaScript，加载模块本身即可产生副作用，只应对可信工程启用。`--packages` 中任何未知名称都会导致失败，主流程 hooks 不会执行；默认插件模块加载仍发生在包名校验之前。

指定 `-o` 时，Node adapter 暂存并提交该输出目录。省略 `-o` 时，按工程配置写入各输出位置，不保证跨目录原子性；代码生成和插件在输出目录外的写入也不在回滚范围内。

## 插件目录

`publishNode()` 默认从工程根目录下的 `plugins/` 目录加载 publish 插件：

```text
MyProject/
  MyProject.fairy
  assets/
  plugins/
    my-openfairygui-plugin/
      package.json
      index.mjs
```

读取工程后，`publishNode()` 会优先按文档的工程根目录查找该目录。若文档没有工程根目录，
但传入的 `assetsPath` 可定位到工程根目录，则按该根目录查找；两者都不可用时不加载插件，
发布流程继续执行。

## Manifest

每个 OpenFairyGUI publish 插件必须放在独立子目录中，并提供 `package.json`：

```json
{
  "name": "my-openfairygui-plugin",
  "main": "index.mjs",
  "required": true
}
```

当前规则：

| 字段 | 规则 |
|---|---|
| `name` | 必填，用于日志和插件标识 |
| `main` | 必填，必须解析到当前插件目录内部 |
| `required` | 可选；`true` 时覆盖 `failureMode` 并在加载或执行失败时中止发布 |
| `failureMode` | 可选，`abort`（默认）或 `warn`；`warn` 仅适用于允许失败后继续发布的可选插件 |

缺少 `main` 的非 OpenFairyGUI 插件目录会被跳过，因此 FairyGUI 编辑器插件仍可共存。已声明 `main` 的插件若入口越界、入口加载失败或执行失败，默认中止发布；只有显式设置 `failureMode: "warn"` 才记录 warning 并继续。

## 插件 API

插件可以使用 default object export：

```js
export default {
  async genCode(doc, settings, options) {
    // custom code generation
  },
};
```

也可以使用 named export：

```js
export async function genCode(doc, settings, options) {
  // custom code generation
}
```

当前支持的 hook：

| Hook | 签名 | 说明 |
|---|---|---|
| `onPublishStart` | `(doc, options)` | 发布主流程开始前执行 |
| `genCode` | `(doc, settings, options)` | 代码生成阶段执行 |
| `onPublishEnd` | `(doc, options)` | 发布主流程结束前执行 |

`genCode` 的参数含义：

| 参数 | 说明 |
|---|---|
| `doc` | 当前 `Document` |
| `settings` | 已解析并补齐默认值的代码生成设置 |
| `options` | 发布时传入的代码生成上下文，包含 `fs`、`packages`、`basePath`、`plugins` 等 |

## 生命周期与降级规则

当前执行顺序：

```text
onPublishStart -> built-in publish preflight -> atlas / binary publish -> genCode -> onPublishEnd
```

`onPublishStart` 接收宿主的可写文件系统，并且会在 OpenFairyGUI 内置发布 preflight 之前执行，以便插件对 `Document` 的修改进入本次发布。标准 Node adapter 的显式 `output` 会映射到同级 staging 目录，但插件写到 `basePath`、codegen 路径或其他输出目录外位置的副作用不会自动回滚。需要失败时保持零副作用的插件应只写 `options.output` 下的路径，或自行使用临时目录和提交步骤。

代码生成阶段的规则：

| 场景 | 行为 |
|---|---|
| 没有 `genCode` 插件 | 使用 OpenFairyGUI 内置代码生成 |
| 至少一个 `genCode` 插件成功执行 | 视为插件已接管代码生成，跳过内置代码生成 |
| `genCode` 插件执行失败 | 默认中止发布；`failureMode: "warn"` 时记录 warning 并继续 |
| 所有 `failureMode: "warn"` 的 `genCode` 插件都失败 | 回退到内置代码生成 |
| publish hook 执行失败 | 默认中止发布；`failureMode: "warn"` 时记录 warning 并继续 |

## 与 FairyGUI 编辑器插件的关系

OpenFairyGUI publish 插件和 FairyGUI 编辑器插件不是同一种插件协议，不能直接通用。

两类插件可以放在相同的 `plugins/` 目录下，不会互相影响：

- OpenFairyGUI 只按本文档的 manifest 与 API 约定加载 publish 插件。
- FairyGUI 编辑器按编辑器自身的插件规则加载编辑器插件。
- 不符合 OpenFairyGUI publish 插件约定的目录会被跳过，不应影响自动化发布。

如果同一个功能需要同时支持 FairyGUI 编辑器和 OpenFairyGUI 自动化发布，需要分别开发
两套插件入口或适配层。两边可以共享内部业务代码，但插件入口、生命周期和 API 契约必须
分别实现。

## 当前限制

- 插件加载依赖 Node 环境。
- 插件不属于 browser-safe authoring session 的能力。
- 插件 API 以当前实现为准，不承诺与 FairyGUI 编辑器插件 API 兼容。
