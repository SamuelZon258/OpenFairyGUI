# 契约事实源与操作查询

Core 的 `UamTransactionOperation` 与 UAM 模型拥有参数结构和事务语义；Backend 的公开方法签名拥有会话输入、结果和错误类型；CLI 拥有进程 JSON envelope，各 result 复用原工作流类型；MCP 只拥有工具元数据、JSON 传输转换及传输预算。

`pnpm contracts:generate` 使用仓库已有 TypeScript 编译器读取这些类型，生成 MCP 的结构 schema、operation catalog、契约快照和本页表格。MCP 复用已有 Zod 从 JSON Schema 创建校验器；Core 不依赖 Zod。`pnpm contracts:check` 只比较、不写文件，检查映射完整性和生成物漂移，已接入仓库自测与 `docs:check`。

## 读取当前会话模型与资源字节

需要消费当前完整 UAM 时，调用 `readSessionState({ sessionId, expectedRevision? })`；只需局部属性时使用下文的 `queryEntity`。完整读取返回本次调用时已提交状态的独立副本，包含 `project`、实际 `revision`、`dirty`、`lastSavedRevision`、`readComplete`、`readDiagnostics` 和 `uamFidelity`。

`project` 直接派生自 Core 的公开 UAM 类型，只移除每个 asset resource 的正式 `sourceBytes` 字段，保留 `sourcePath`、组件完整内容及 Reader 保留的 JSON 扩展字段。不会按属性名递归删除扩展数据中的 `sourceBytes`。只有这份完整只读模型的输出 schema 允许未列名的对象字段；已列名字段仍保留正式类型，事务输入及现有查询契约不变。读取不重新验证引用、不规范化或修复工程，也不返回内部 Document、锁、文件系统、缓存或清理队列。

通过 `readResourceBytes({ sessionId, expectedRevision, selector: { packageId, resourceId } })` 获取单个 asset resource 已在会话中的主文件字节。返回实际 revision、selector 和独立 `Uint8Array`；MCP 对应数字数组。不读取磁盘、不加载辅助文件、不补齐缺失字节；component 不提供此字节读取。

```ts
const state = runtime.readSessionState({ sessionId });
if (!state.ok) throw new Error(state.error.code);
const bytes = runtime.readResourceBytes({
  sessionId,
  expectedRevision: state.data.revision,
  selector: { packageId, resourceId },
});
if (!bytes.ok) throw new Error(bytes.error.code);
```

每次资源读取必须携带模型的 revision。`stale_read` 同时返回 `expectedRevision` 和 `actualRevision`；出现后丢弃这一轮未完成的模型/字节组合并重新读取，不能混用不同编辑 revision 的资源。读取不等待尚未提交的事务、不保留历史版本、不预留 revision。保存会更新公开 `sourcePath`、dirty 等状态，但不推进编辑 revision，因此相同 sessionId + revision 不代表永远相同的完整原始 UAM。

`readComplete` 与 `uamFidelity` 如实反映现有会话标记；纯内存会话即使未提供资源字节也可能是 `true` / `full`。这些字段不证明字节齐全、可渲染或可保存。失效/关闭会话返回 `session_not_found`；其他拒绝使用 `session_read_failed.reason`：`invalid_query`、`not_found`、`ambiguous`、`unsupported_resource`、`bytes_unavailable`、`response_budget_exceeded` 或 `non_json_value`。失败不会截断数据为成功结果。

| 预算 | 上限 |
|---|---|
| `read.sessionState.limits` | 完整 `data` 的紧凑 JSON UTF-8 为 4 MiB，深度 64，节点 500000；克隆前检查 |
| `read.resourceBytes.maxBytes` | 单个主文件 1 MiB；复制前检查，空字节数组可以读取 |
| 两个新 MCP 工具 | 每个完整 `CallToolResult` 序列化为 JSON 后为 16 MiB，包含紧凑文本和 structuredContent 两份内容；超限返回 `mcp_response_budget_exceeded`，不改变 Backend 预算或其他工具 |

仓库固定 fixture 的实测规模如下（字节；模型为 `readSessionState.data`，响应为完整 `CallToolResult`，请求 ID 长度等可造成小幅变化）。这决定了模型与资源分开读取的粒度；不是无限工程大小的承诺。

| 工程 | 模型 JSON | 模型 MCP 响应 | 最大主文件 | 该资源 MCP 响应 |
|---|---:|---:|---:|---:|
| FairyGUI-Experiments | 15357 | 33882 | 460259 | 3254840 |
| FairyGUI-layabox demo | 938862 | 2049115 | 254483 | 1818508 |
| FairyGUI-unity UIProject | 1173851 | 2561306 | 350200 | 2049424 |
| FairyGUI-Editor ui | 2717892 | 5935515 | 18048 | 114842 |

## CLI 机器输出

所有业务命令和 `docs` 子命令使用同一结构：成功为 `{schemaVersion:1,command,success:true,result}`；失败为 `{schemaVersion:1,command,success:false,error:{code,message},result?}`。`command` 是规范命令路径（如 `docs cat`），未知顶层命令为 `ofgui`。`validate` 无效/不完整和 `doctor` 错误/不完整仍在 `result` 保留完整报告；启动/读取异常没有伪造 result。

退出码统一为 0 成功、1 工作流失败、2 参数错误、3 验证不完整。`--json` 可位于命令前后；stdout 只有一个 JSON，普通日志进入 stderr。帮助和版本仍为文本。无 `--json` 时保留人类报告，使用同一退出码。

`packages/cli/src/contracts.ts` 是输出事实源。生成器提供全部命令路径（含 `ofgui`/`docs` 的解析失败）的 schema，`test:repo` 检查命令注册遗漏，消费者按生成 schema 校验真实输出。运行 `ofgui docs schema cli/validate --json` 或 `ofgui docs cat "cli/docs cat" --json` 读取自包含 schema；内容位于 envelope 的 `result.text`。MCP 对应 `openfairygui://docs/cli/{command}`，空格用 `%20` 编码。生成快照只收集类型，不增加 Backend 到 CLI 的运行时依赖。

## 设计准备

`ofgui design <sourceId> --json` 和仅在 `createOpenFairyGuiMcpServer({ designHost })` 注入后可见的 `openfairygui_host_design`（参数仅 `{sourceId}`）调用 Backend Node 的 `prepareRegisteredDesign`。CLI 由受信启动器预载 `globalThis[Symbol.for('openfairygui.cli.designHost')]`。只接受 1–96 个字母、数字、下划线或连字符组成的登记 ID（按 Unicode 码点计数），不接受路径、链接、凭据或授权参数。CLI 的 `result` 与 MCP 的 `structuredContent` 都是 `DesignResult`；见 `ofgui docs schema cli/design --json` 与 `getInstalledContractSnapshot().design.output`。这不是新增的 Backend 会话方法。

宿主在同一个 `@openfairygui/backend/node` 实例中把 `DesignSource` 放入 `designHost.sources`，调用 `grantDesign(source, permissions, authorized)`，再用 `prepareDesign(source.input, designHost)` 调查与准备。`input` 为 `{kind, sourceId}`；`kind` 为 `intent`、`component`、`screenshot`、`lanhu` 或 `psd`。Agent 先把自然语言转成明确意图。宿主绑定具体输入和适配器；这里没有内置视觉模型、联网服务或通用 PSD 解析器。适配器必须只返回可公开的图层文字、标识和样式，不能把私有信息放入这些字段。

- 清单列出版本、源 SHA-256、`unit: 'project-px'`、未能表达的 `effects`、已知 `assets`、`fonts`、`availableFonts`、`offers` 和访问要求 `access`。`inspect` 只能做免费的本地只读检查；`read` 负责核对实际输入并返回图层。图层用整数 `[x,y,width,height]`、唯一 ID 和父 ID（根为 `null`）；支持 `font`、`fontSize`、`color`。过期来源、未知单位、无法转换的效果、缺失父节点或环均阻断。提供器必须如实声明全部已知需求，即使 `read` 本身需要付费。
- `cost`、`upload`、`network`、`generate` 和 `placeholder` 分别授权，不默认授予。宿主负责实际费用上限、发送范围和次数，`authorized()` 必须持续有效，适配器在延后操作前再查 `grant.current()`。准备前汇总独立缺口。免费读取中授权失效时保留已知问题，不返回提供器图层。项目选择过期会阻塞整批，但不把当前索引中其他有效别名判为失效。若只能在授权读取后发现新问题，立即停下，不自动扩权或尝试其他来源。
- 每个素材别名按项目、设计切图、指定库、生成、占位的顺序选择；同级多选需明确裁决。项目来源需宿主工程绑定、原始查询和明确选择的 `{key, identity}`。`shared: false` 不代表可修改。`acquire` 在受控环境返回指定版本的 RGBA8；校验尺寸与像素 SHA-256，仅生成或占位允许首次取得时固定摘要。占位始终标记来源，不代表成品。
- `blocked` 不返回部分图层或素材。`prepared` 的 `layer.asset` 对应 `assets[].ref`；素材只有不透明引用、摘要、尺寸和来源。宿主可用 `readPreparedAsset(ref, designHost)` 复查并取得像素副本。单批最多 16 MiB，单宿主内存最多 16 批且不超过 32 MiB 像素；淘汰、重新授权或进程退出后需重新准备。CLI 输出的引用不能在另一进程直接读取。此步骤不编辑、不保存、不授予后续使用或发布权限。

### 奖励弹窗预设

Functions 根入口 `composePopup(layers, assets, index)` 返回 `{request, blockers}`。阻塞时不得提交。此预设要求主干上一个原点为 `(0,0)` 的根和六个直接子图层，单位为项目像素、置信度为 `1`。准备成功后由**受信宿主**而非提供器添加 `root.popup: PopupBinding`：

- `packageId` 与 `name` 指向包根目录组件。仅在其他分支被占用的名称也不是空位。已有普通组件须确认 `resourceId`。非空时还须用 `childIds` 确认 `background`、`slot1` 到 `slot3`、`claimButton`、`claimedMark` 的身份，引用和相对绘制顺序必须一致。已有 `rewardState` 必须恰有 `Locked`、`Claimable`、`Claimed` 三页，发布首页须为 `Locked`（默认第一页或按 ID 指定）。不依据编辑器选中页判断，动态首页策略会阻塞组合。`roles` 将各角色映射到不同图层 ID（`slots` 按顺序排列）。背景铺满，三个格子居中等距且共用一张图，复用的普通模式按钮有直接文本子节点 `title`，领取标记是图片。按钮图层指定 `style.color`（`#RRGGBB`）及可选的可领取文案。其他样式需另拟意图。
- 领取按钮及其直接标题必须可见，Display 绑定不得排除页面。预设不会改写美术设定的显隐。标题自身的 Text Gear，以及指向按钮自身或标题的 Text 动效，都与分页面文案冲突，阻塞标题状态编辑。缺少 `childIds` 和九宫格授权时会同时报告。
- `button` 和各 `images[].reuse` 指定原查询和当前 `{key, identity}`。宿主将每个项目图片来源绑定到已准备的 `ref` 和像素 `digest`，不能凭不透明引用推断身份。同一物理图片用于多个角色时，摘要和尺寸须一致。`suggestScale9` 只给按行 RGBA8、全不透明且有唯一边界和至少 2×2 纯色中心的样本建议左上右下边距；`null` 需人工确认。`grid` 须独立确认背景 `identity`、`ref`、`digest`、批准的边距及 `scope: 'resource'`，平铺中心。范围未定只返回候选，不授权写入。需调查共享及外部影响，使用和提交前复核实际来源、已准备引用、精确选择与授权。
- 宿主显式指定 `exported` 才传入 `create.exported`。省略则保留默认值，已有组件导出状态不同时阻塞而不改写。发布规划须计入公共 API 影响。引用资源的子节点可用 `initial.position`（左上角）和/或 `initial.size`（正尺寸）指定初始几何，与 `layout` 互斥。`layout.crossOffset` 指定行的初始 Y 或列的初始 X。使用整数像素，存储位置会计入继承的锚点，包括缩放按压效果按钮的中心锚点。尺寸超出继承的最小或最大限制时阻塞放置。重放声明保留人工几何；显式 `set` 仍修改已保存字段。
- 用完整当前工程调用 `compileIntent` 修改 `states.rewardState.Claimed['claimButton.titleColor']`，生成实例的原生 Color Gear 操作而非更改共享按钮。按钮自身或其标题上的 Color 动效会阻塞修改。描边依次取已有页面值、Gear 默认值或标题描边。局部修改前确认指定控制器和页面已存在，不要为改单字段重发整个预设。[示例](./examples.md#奖励弹窗)区分暂存、原生发布和实机证据。

## 隔离创作契约

`intent` 是 [CLI 示例](./getting-started.md)中的请求数据。Node 宿主配置授权根、独立的私有存储和权限版本；授权变更时必须更新 `permissionId`。`privateRoot` 是绝对路径，父目录须存在且可信；宿主负责 ACL 和保留期限，POSIX 已有目录必须归当前用户且组和其他用户无权限。链接、与工程重叠的存储、已知会话锁都会阻塞。

```ts
import { runAuthoring, type AuthorHost } from '@openfairygui/backend/node';

const host: AuthorHost = { allowedProjectRoots: [projectRoot], privateRoot, permissionId };
const plan = await runAuthoring(projectRoot, { ...intent, mode: 'plan' }, host);
if (plan.status === 'planned' && plan.draftId) {
  const draft = await runAuthoring(projectRoot, { ...intent, mode: 'draft' }, { ...host, planId: plan.draftId });
  console.log(draft.status, draft.blockers, draft.draftId);
}
```

仅当 `createOpenFairyGuiMcpServer({ authorHost: host })` 显式注入时才有 `openfairygui_host_author`，输入 `{projectPath, request, planId?}`，返回同一个 `AuthorResult` 到 `structuredContent`。授权与低层 runtime、发布回调独立；工具参数不能提供根、权限或输出目录。输入输出 schema 来自 `@openfairygui/backend/docs` 的 `getInstalledContractSnapshot().author` 及同一快照的 `$defs`。CLI 结果嵌在 `result`，可查 `ofgui docs schema cli/author --json`。

`planned` 只保存预演记录，`staged` 表示已在副本保存并回读，`unchanged` 不产生新草稿，`blocked` 返回 `blockers`；编辑阶段失败时保留恢复标识。这些状态均不表示正式提交成功；收尾失败而阻塞时可能已写入正式文件。计划句柄绑定规范工程路径、原始输入文件集与字节、权限、工具版本及除模式外的请求（保留页面等字段顺序）。`planId` 不是授权；失效后应重新规划。

若回收临时副本失败，原有 `blocked` 或 `unchanged` 状态不变，`evidence` 会包含 `scratch_cleanup_failed`。此时 `draftId` 只是宿主定位本次遗留目录的清理标识，不是有效计划或已暂存候选。没有匹配的 `planned` 清单，作为 `planId` 传入会被拒绝。

只有受信宿主可直接调用 `stageAuthoring` 取得含副本路径、计划、基线与候选摘要的 `Draft` 或未暂存结果。宿主可在私有目录的标识子目录中检查 `manifest.json` 和保留的 `project` 副本。被阻塞的副本仅供恢复检查，不能视为已验证草稿。

### 授权工作流

- `runAuthoring(projectPath, request, host)` 默认编辑并验收发布，等同于显式 `mode: 'publish'`。无变化返回 `unchanged`，不重发。`save` 只提交源变更。两者都需要[工作流宿主](../editor-publish-settings.md)和策略要求的预览。显式 `preview` 要求 `host.preview`，只操作副本，成功返回 `previewed` 而非 `committed`。即使有完整宿主，`plan`、`draft` 也不会升级执行。
- `runSavedPublish(projectPath, host)` 是独立请求。MCP 须另行传入 `savedPublishHost`，此时 `openfairygui_host_publish` 仅接收 `{projectPath}`。不能与旧 `publish` 回调混用。默认 stdio 不开放这些宿主工具。注册创作工具时未授予工作流权限，之后不能直接补授，须重新创建服务。
- 受信 CLI 启动器可在进程启动前将 `AuthorHost` 注入 `globalThis[Symbol.for('openfairygui.cli.authorHost')]`。意图、参数和项目配置均不能指定模块。注入后 `publish` 拒绝包括包过滤和 `--no-plugins` 在内的覆盖参数，envelope 返回相同的 `AuthorResult`。未注入时，存在策略文件即阻断（含格式错误）；两者皆无时，既有原生 `publish` 仍返回 `PublishNodeResult`。
- 只有 `status: 'committed'` 表示正常提交成功。`changes` 列出逻辑根、相对文件和动作。保留 `commitId` 供宿主恢复，`draftId` 定位私有候选。提交阻塞时先核对 `outcome`，不要盲重试；释放失败也可能已经 `committed`，`unknown` 须调查。`unrecovered` 仅列出计划内授权文件的根、角色和相对路径。`additional_private_conflicts` 提示宿主查看私有记录。恢复只按 ID 操作，不接受模型提供的文件路径。

## 查询精确参数

MCP `resources/list` 提供 `openfairygui://contracts/operations`，列出正式 operation 及对应 schema URI；使用 `resources/read` 读取 `openfairygui://contracts/operations/{kind}`，例如 `openfairygui://contracts/operations/addComponent`。单项 schema 包含它需要的全部 `$defs`，不需要仓库源码。

`tools/list` 中的 Backend 工具使用对应方法的输入/输出 schema，不再共享宽泛的结果定义。工具 `_meta` 中的 `openfairygui/contractDigest`、operation catalog 和下表摘要对应同一份生成快照。参数或注解变化后，未更新快照或双语表格会使检查失败。

自动生成的目录列出全部 Backend 方法，不代表 MCP 默认开放所有工具。[单组件保存](#单组件保存)需宿主单独启用。实际可用工具以 `tools/list` 为准。

发现声明使用已有 Zod 的 draft-07 `definitions` 与本地 `$ref` 复用重复结构，不展开整份事务子树。所有引用包含在单个 schema 内，无需网络解析。调用继续使用原 Zod 校验器和预算检查；这是传输表达优化，不新增或省略字段。原始安装契约/单项操作文档仍提供 draft-2020-12 `$defs`。

`apply_transaction` / `preflight_transaction` 的工具说明给出以 `kind` 区分的最小 operation 示例，并指向上述 catalog 与单项 schema URI。按 `kind` 区分的联合校验失败时，MCP 只报告输入 `kind` 选中分支的问题，路径保持完整；operation 分支的问题消息附带 `openfairygui://contracts/operations/<kind>`。缺少或未知 `kind` 时只在 `…kind` 路径报告一个 `invalid_value` 问题，`values` 与消息列出全部有效 kind，operation 联合另附单项 schema URI 模板。其他联合保留 Zod 原始问题；`callOpenFairyGuiBackendTool` 直接调用抛出相同的问题列表。真实客户端的发现和执行检查见[Agent 评测](./agent-evaluations.md)。

## 查询当前实体

`queryEntity` / `openfairygui_backend_query_entity` 在现有只读服务中查询当前值，返回 `sessionId`、实际 `revision`、`target` 和 `entity`。例如：

```json
{
  "sessionId": "当前会话 ID",
  "target": {
    "kind": "displayNode",
    "selector": { "packageId": "pkg001", "componentResourceId": "cmp001", "displayNodeId": "n1" }
  }
}
```

只提供固定的属性投影，不接受任意字段表达式；支持的类型由 `read.entityQuery.kinds` 声明：

| target.kind | 正式 selector | entity.properties |
|---|---|---|
| `project` | 不传 selector，target 仅为 `{ "kind": "project" }` | `projectId` 和完整工程 `settings` |
| `package` | `packageId` | 包 `id`、`name` 和完整 `settings`（`compressPNG`、`jpegQuality`、`publish`） |
| `resource` | `packageId`、`resourceId` | 资源身份、名称、路径、导出/收藏/分支，以及存在的文件名、尺寸、image/movieClip 属性；不含 source bytes、sourcePath、任意 metadata 或组件内容 |
| `component` | `packageId`、`componentResourceId` | 组件 `size`、`properties`、`customData`；不展开 displayList、controllers、transitions |
| `displayNode` | `packageId`、`componentResourceId`、`displayNodeId` | 正式 UAM 节点属性（含已建模的引用、relations、gears） |
| `controller` | `packageId`、`componentResourceId`、`controllerName` | 完整 `UamControllerModel`，含当前选择、初始页设置、pages（ID/名称/备注）和 actions |
| `transition` | `packageId`、`componentResourceId`、`transitionName` | 完整 `UamTransitionModel`，含播放设置、fps 和有序 items（目标引用、起止值等） |

`updateProjectSettings` 和 `updatePackageSettings` 都替换完整设置快照。先查询对应的 `project` 或 `package`，复制 `entity.properties.settings`，仅修改请求字段，保留其余嵌套设置和可选字段；将完整 `settings` 与查询得到的 revision 一起提交。包设置还需使用原 `packageId` selector。出现 `stale_write` 后重新查询并规划，避免用旧快照覆盖其他编辑。设置查询与其他实体共享相同的响应预算。

查询不改变工程、revision、dirty、缓存或业务事件，返回对象与会话深度隔离。selector 不猜测、不按名称模糊匹配：控制器和动画使用组件范围内区分大小写的精确名称，不虚构 ID；不同组件中的同名对象不冲突。结构不正确、目标不存在或指定范围内身份不唯一时返回 `entity_query_failed`，`reason` 分别为 `invalid_query`、`not_found`、`ambiguous`；关闭或失效会话返回 `session_not_found`。

`updateController` 和 `updateTransition` 接收完整快照，而非局部 patch。复制查询的 `entity.properties`，仅修改请求字段；保留页面 ID、顺序、备注、actions、动画 items 顺序及目标引用，使用原 selector 和查询 revision 提交。事务更新保留未修改页面备注及动画在组件内的顺序。出现 stale_write 后重新查询、重新规划完整快照，不盲目替换 revision。读取成功不代表引用有效；预演与正式校验仍独立执行。gears 已随 displayNode 返回，不需要独立查询工具。

动画 item 的 `startValue` / `endValue` 沿用 Core 的 `unknown[]`，查询不会猜测动作类型或强制数值化。当前 XML 读取器将 CSV 值读为字符串数组；例如数值 `[120, 64]` 写入后回读为 `["120", "64"]`。修改时保留未授权字段的原始表示，验收按正式保存回读结果比较。

`data` 的紧凑 JSON UTF-8 大小不得超过 262144 字节，遍历深度不得超过 32，节点数不得超过 100000；边界已在 `read.entityQuery.limits` 中声明。不截断属性：超限返回 `response_budget_exceeded`，非 JSON 值返回 `non_json_value`，均位于 `entity_query_failed.reason`。预算在克隆前检查，MCP envelope 和文本副本不计入此数据预算。

## 更改图片引用

插入图片时设置 `attachDisplayNode.node.resource`。已有图片通过 `setDisplayNodeProps` 的 `props: { resource: { packageId: "B", resourceId: "icon" } }` 整体替换引用。省略 `packageId` 表示组件所在包，不沿用上一次的目标包。其他节点类型拒绝该字段。

图片快照可省略 `fileName`；新提供的提示必须与包内相对路径一致。只改外观时保留原提示，即使已过时。重新指定引用或重命名图片时只更新包和资源 ID 均匹配的已有提示。图片重命名后，未修改的受检查名称型 URL 必须仍唯一指向原包 ID 和资源 ID；需要更换 URL 时同批更新使用方，不执行通用引用迁移。

## 资源移动与 Backend 4.0.0 迁移

先用 `readProjectAsUam(io, path, { hydrateResourceBytes: true })` 读取副本，再调 Functions 的 `planResourceMove(project, { source: { packageId, resourceId }, destination: { packageId, path }, external })`。`external` 是宿主调查结果，只有 `clear` 可产生操作；`unknown`、`referenced` 或其他阻塞返回空 `operations`。检查 `references` 的包限定身份变化和使用方，以及 `blockers`。计划不写入、不授权。

同包用 `moveResource`，不需改引用且路径不变的独立组件可用 `moveComponent`。跨包 `relocateResource` 只接收 `selector` 和 `destination`（另有通用 `opId`），保留 ID，改变所属包。使用 `/`、`/icons` 或 `/icons/` 等安全路径。原生图片查找支持两种目录写法，移动保留传入的写法，便于精确逆操作。迁移限图片和组件，跨包要求已导出且未排除；可定位的直接引用、已有文件提示、URL、Gear 图标、列表、实例和 Icon 动效一起更新。目标冲突、缺字节、循环、涉及分支变体、歧义 URL 或无法识别的引用均需停止。多项移动放在**同一批次**，按原始身份选择，不混入其他编辑；`moveResourceFolder` 仍只适用于空目录。检查整个批次的预演结果，不按单项计划逐个提交。

列表和树的裸 `src` 必须仍然指向原包内的同一资源，使用方和目标需一起迁移，否则停止。位图字体字形的 `img` 也要求包内图片。图片跨包时，源包或目标包中的字形数据无法核实，或移动会使字形失去图片，均拒绝迁移。启用 `includeHighResolution` 时应同批移动关联图片，不得丢失、新增或改绑已启用的 `@2x`、`@3x` 或 `@4x` 槽位。名称型 URL 和隐式图片分支同时检查当前名称与按文件名重读后的名称。

**兼容性变化**：Backend 默认拒绝以上三种移动，包括直接传入的旧操作、内存会话、默认 CLI 和 MCP。宿主通过 `BackendRuntimeOptions.verifyResourceMove` 核查 `phase`、`sessionId`、`revision`、实际 `fileSystem` / `fairyPath`、操作和投影工程副本，独立调查代码、其他工程等外部引用；无法排除则返回 `unknown`，已引用返回 `referenced`。仅明确返回 `clear` 放行，缺少核查或抛错会阻止操作。不能从模型输入复制此结果。Core 是纯变换，不负责授权，不能把直接 Writer 暴露为替代提交路径。

预演、应用、保存或物化均核查当前 revision；有移动的会话须显式提供 `expectedRevision`，保持完整保真、验证 `valid` 且 `complete: true`，持久化要求 `runProjectWriteTransaction`。移动记录随会话保留，后续编辑和另存目标重新核查；同一会话内跨包先删后加或先加后删相同 ID（含包快照）会被拒绝。同包删除后用同一 ID 在不同位置重建也会被拒绝，即使跨 revision；仍可在原位置恢复。`resource_move_blocked` 时保留源文件并交宿主核查，不删除引用来绕过。文件会话区分导入组件的实际文件名和写出的 `.xml` 文件名；保存和物化均在覆盖无关的大小写不同文件前停止。暂存时检查新目标是否已占用，写入或移除旧文件失败执行回滚。保存后关闭并重新打开验证。跨会话历史、外部引用清单和并发修改仍由宿主负责。

仅隔离、可丢弃的临时环境可由宿主显式设置 `isolatedScratchFileSystem`。豁免只适用于绑定到该**同一适配器实例**的旧移动，不适用于未绑定会话、`relocateResource` 或向其他存储导出；不要指定真实工作区适配器。临时移动若无法证明原始引用绑定，该会话即使获得外部核查许可也不能导出。

## 预演一次事务

`preflightTransaction` / `openfairygui_backend_preflight_transaction` 接受与 `applyTransaction` 相同的 `{ sessionId, expectedRevision, operations }`。它不是仅查询支持范围：Backend 的 `AuthoringService` 在现有会话排他队列中检查 revision，深度复制工程和源字节，再调用正式的 `applyUamTransactionAppAsync`，执行后丢弃新工程。

成功返回 `ok: true`，`data` 包含 `sessionId`、`baseRevision`、`projectedRevision`（正式 apply 后的 revision，未预留）、`mode: 'execute-and-discard'`、`impact` 和 `persistence`；失败保留正式事务的 `error.code`、`stage`、operation 定位及 `meta.diagnostics`。当前基准见 `meta.revision`；失效或关闭会话返回 `session_not_found`，revision 不匹配返回 `stale_write`。输入参数在排队前复制，SharedArrayBuffer 支撑的字节也会脱离共享内存。

成功和失败都不改变 authoritative 工程、revision、dirty、待清理文件记录、缓存或业务事件，也不写入磁盘。

`impact.entities` 比较当前与预演后的正式 UAM：每项包含精确 `target`、`change`（added/removed/updated）和变更的顶层 `fields`，不返回属性值或源字节。包与工程有各自 target；子集合在父实体上比较 ID/名称顺序，节点、控制器、动画分别比较自身属性。正式执行产生的引用补全/重写也会列出，不只照抄输入 selector。

`impact.files` 使用正式 ProjectWriter 在内存中分别序列化两份 UAM，再比较文件内容及空目录，返回工程相对 `path`、`kind` 和 `change`。它只表示当前 revision 到预演结果的模型差异，不是自上次保存以来的累计 dirty 差异，也不是磁盘清单、实际写入列表或删除授权；`saveSession` 实际写入时会重写完整工程并按路径策略清理受控文件。

事务前的已有快照允许含待修复的无效引用，其物化只用于内存比较；事务后的快照仍严格校验。Core `materializeUamProject` 默认校验，显式 `{ validate: false }` 仅供检查无效快照。`writeProjectFromUam`、Backend Save 和 Materialize 不跳过校验。无法表示或序列化的快照仍返回 `projection_failed`。

`persistence.requiredAfterApply` 为 true（空批次 apply 也会增加 revision 并标 dirty）。已有存储会话建议 `saveSession`；只有运行时适配器的内存会话需宿主显式指定 `materializeSession.storage`；缺少适配器或 UAM fidelity 不支持时为 `host-action`。`writeVerified` 始终 false。两份内存序列化失败返回 `transaction_preview_failed.reason: projection_failed`；完整摘要超过 2000 项或 `data` 紧凑 JSON 超过 262144 UTF-8 字节时返回 `response_budget_exceeded`，不截断、不伪造成功。

推荐工作流：outline 发现 ID → queryEntity 读取当前属性与 revision → preflightTransaction 预演 → applyTransaction 提交相同批次 → validateSession 检查当前工程 → saveSession 保存。完整可运行代码见[带 revision 的修改、保存与回读](./examples.md#带-revision-的修改、保存与回读)。

预演不预留 revision，不证明后续 apply/save 或发布一定成功。正式 apply 必须再次提交 `expectedRevision`；期间若有编辑，应重新查询并规划，不能把旧预演当作授权凭证。预演复用当前事务执行路径，不额外执行工程保存、文件权限/目标校验或发布检查；缺少文件系统的内存会话也可以预演。

能力通过 `authoring.preflightTransaction` 声明为 `mode: 'execute-and-discard'`、`reservesRevision: false`、`impact: 'model-diff'` 和摘要 `limits`。`read.entityQuery.kinds` 声明七类实体查询，并包含完整正式[诊断恢复指引](./diagnostics.md)；当前契约与能力 schema 版本以 `getCapabilities` 返回值为准。

## 单组件保存

`saveComponent` 只保存原工程中指定组件的 XML，不是事务操作。预演的 `persistence.nextAction` 仍针对整个会话。假设已分别修改 A 和 B，验证后当前 revision 为 2，只获准保存 B：

```ts
const saved = await runtime.saveComponent({
  sessionId,
  expectedRevision: 2,
  selector: { packageId: 'pkg001', componentResourceId: 'cmp002' },
});
if (!saved.ok) throw new Error(saved.error.code);
const { selector, written, revision, lastSavedRevision, dirty } = saved.data;
```

- 三个参数均必填。使用 Node `openSession` 原始持锁会话，要求无分支、读取完整、保真度为 `full`、目标 XML 可逐字节规范回写，且原文件系统支持 `replaceComponentFile`。不接受 `force`、目标路径或适配器覆盖。全量保存或物化实际写入后，须重新打开工程才能再用此方法。
- 要使用单组件保存，会话中的修改必须是相互独立的普通文本修改：用 `setDisplayNodeProps` 仅改 `text` 节点的 `props.text`，新旧文本均不能含 `ui://`。其他组件混入可见性等修改也会阻止单组件保存。
- 成功时 `data` 包含 `sessionId` 和示例中解构的字段。保存 B 后 `written: true`，磁盘 A 不变，内存 A 仍待保存。`(revision, lastSavedRevision, dirty)` 仍为 `(2, 0, true)`；另获授权保存 A 后才变为 `(2, 2, false)`。`lastSavedRevision` 指最后完整保存的会话版本。不要自动关闭仍有待保存修改的会话，也不要回退到全量保存。
- 再次保存 B 可返回 `written: false`：未替换文件，不产生保存事件，也不证明锁仍有效。尝试替换时先发出 `componentSave.started`，随后是 `componentSave.completed` 或 `componentSave.failed`。替换成功后在同一 revision 刷新缓存。失败处理见[诊断与恢复](./diagnostics.md)。

`getCapabilities` 中的 `authoring.saveComponent` 只表示 SDK 支持；`authoring.saveComponentRequirements` 列出前提，不保证会话符合条件，也不授予权限。MCP 宿主须显式设置 `toolPolicies.openfairygui_backend_save_component`；`toolPolicies`、该策略项和策略的 `beforeCall` 函数、Zod `failureSchema` 都必须是各自对象的自有数据属性，不接受访问器或继承属性。`save_session` 策略不适用。授权须绑定本次操作、会话、revision 和组件 selector。

## 传输与语义边界

- Core 中的二进制仍是 `Uint8Array`。MCP 的正式输入二进制字段使用整数数组（0–255），输出二进制字段使用 base64 字符串，通过生成的字段路径显式还原；`replaceResourceBytes`、资源/包快照和导入工程使用同一转换。扩展 JSON 中同名的 `sourceBytes` 不会被改写。
- MCP 不接受宿主对象：`openProjectSession.storage`、`saveSession.fileSystem`、`materializeSession.storage/fileSystem/targetPath` 不在工具输入中。宿主注入继续通过 Backend API 完成。
- 结构 schema 保留正式类型声明的开放字段，例如扩展设置、资源 metadata 和部分动态值；它们不是凭空补齐的协议。未知的封闭对象字段会被拒绝，不静默丢弃。
- 同类型定长元组（例如四个数值的 `scale9Grid` / `cornerRadius`）生成单一 `items` schema，并保留相等的 `minItems` / `maxItems`；MCP 工具发现无需解析位置数组，元素类型和固定长度约束不变。不同类型的位置元组仍保留逐位置约束。
- 输入继续受批次上限（1–1000）、revision 整数、selector 长度及总节点/深度/字符串预算约束。通用预算为深度 32、节点 100000、单个数组/对象 10000 项、单个字符串 1000000 字符、键长 256。仅生成契约声明的字节路径使用整数 0–255 数组，绕过通用数组长度和逐字节节点计数；所有字节字段合计最多 8 MiB。任意 metadata 中同名字节字段不获此豁免。schema 中的单字段限制不覆盖总预算。
- schema 不替代 Core 的引用、资源内容、字段适用性和合法批次检查；校验成功不表示事务可执行或保存会成功。MCP 不增加第二套事务内核，预演也只映射 Backend 的正式入口。
- 同一契约快照还生成 Core 的载荷结构表（`packages/core/src/uam/generated/operation-payload-schema.ts`），因此直接调用 SDK 的事务与 MCP 接受相同的快照结构；传输上限只属于 MCP。
- 方法专属结果保留 Backend 的错误分类；适配层抛出的未处理错误使用 `backend_unhandled_error`，不暴露内部异常详情。响应预算及诊断修复策略不由结构 schema 承诺。
- MCP 工厂的 `toolPolicies` 可为指定工具声明 Host `failureSchema` 和 `beforeCall` 检查。检查在输入校验后收到独立的 wire 参数副本；返回 `undefined` 后以原参数调用 Backend 一次（`saveComponent` 在异步审批后还会确认注册策略及其回调和 schema 未被撤销或替换），返回已声明的 `ok: false` 分支则停止。Host 失败同样受工具响应预算约束；Backend 返回值始终按正式 schema 校验。SDK 动态发现包含后注册的 Host 工具及对应策略的输出扩展，`openfairygui/hostPolicy` 元数据标识策略；固定契约摘要和随包语料仅描述 Backend 分支。

## 当前生成目录

下表只摘要顶层参数；嵌套字段和具体结果请读取对应 schema。SHA-256 变化表示生成契约发生变化，不等同于包版本号。

<!-- contracts:start -->
SHA-256: `bade6bca1992f30f5c0ae2093528571d9589721758f75b9ffaed2b7a4c7ae0af`

| 操作 | 参数（`?` 表示可选） |
|---|---|
| `updateProjectSettings` | `settings`, `opId?` |
| `updatePackageSettings` | `selector`, `settings`, `opId?` |
| `renameResource` | `selector`, `newName`, `opId?` |
| `moveResource` | `selector`, `toPath`, `opId?` |
| `relocateResource` | `selector`, `destination`, `opId?` |
| `setResourceFavorite` | `selector`, `favorite`, `opId?` |
| `setResourceFolderFavorite` | `selector`, `favorite`, `opId?` |
| `setResourceFolderAtlas` | `selector`, `atlas`, `opId?` |
| `setResourceExported` | `selector`, `exported`, `opId?` |
| `addResourceFolder` | `selector`, `path`, `branch?`, `favorite?`, `atlas?`, `opId?` |
| `renameResourceFolder` | `selector`, `newName`, `opId?` |
| `moveResourceFolder` | `selector`, `toPath`, `opId?` |
| `removeResourceFolder` | `selector`, `opId?` |
| `setImageResourceProps` | `selector`, `props`, `opId?` |
| `addResource` | `selector`, `resource`, `atIndex?`, `opId?` |
| `addBranch` | `branch`, `opId?` |
| `renameBranch` | `selector`, `newName`, `opId?` |
| `removeBranch` | `selector`, `opId?` |
| `addPackage` | `package`, `atIndex`, `opId?` |
| `renamePackage` | `selector`, `newName`, `opId?` |
| `removePackage` | `selector`, `opId?` |
| `addComponent` | `selector`, `component`, `atIndex`, `opId?` |
| `removeComponent` | `selector`, `opId?` |
| `moveComponent` | `selector`, `toPackageId`, `toIndex`, `opId?` |
| `replaceResourceBytes` | `selector`, `sourceBytes`, `opId?` |
| `removeResource` | `selector`, `opId?` |
| `setDisplayNodeProps` | `selector`, `props`, `opId?` |
| `setComponentProps` | `selector`, `props`, `opId?` |
| `attachDisplayNode` | `selector`, `atIndex`, `node`, `opId?` |
| `detachDisplayNode` | `selector`, `opId?` |
| `addController` | `selector`, `controller`, `opId?` |
| `updateController` | `selector`, `controller`, `opId?` |
| `removeController` | `selector`, `opId?` |
| `addTransition` | `selector`, `transition`, `opId?` |
| `updateTransition` | `selector`, `transition`, `opId?` |
| `removeTransition` | `selector`, `opId?` |
| `addLookGear` | `selector`, `gear`, `opId?` |
| `updateLookGear` | `selector`, `gear`, `opId?` |
| `removeLookGear` | `selector`, `opId?` |
| `addGear` | `selector`, `gear`, `opId?` |
| `updateGear` | `selector`, `gear`, `opId?` |
| `removeGear` | `selector`, `opId?` |

| Backend 方法 | MCP 工具 | 参数 | 只读提示 |
|---|---|---|---|
| `getCapabilities` | `openfairygui_backend_get_capabilities` | — | `true` |
| `openSession` | `openfairygui_backend_open_session` | `projectPath` | `false` |
| `openProjectSession` | `openfairygui_backend_open_project_session` | `project`, `sessionId?`, `canonicalProjectPath?`, `canonicalPathKey?` | `false` |
| `getSession` | `openfairygui_backend_get_session` | `sessionId` | `true` |
| `getProjectOutline` | `openfairygui_backend_get_project_outline` | `sessionId` | `true` |
| `queryEntity` | `openfairygui_backend_query_entity` | `sessionId`, `target` | `true` |
| `readSessionState` | `openfairygui_backend_read_session_state` | `sessionId`, `expectedRevision?` | `true` |
| `readResourceBytes` | `openfairygui_backend_read_resource_bytes` | `sessionId`, `expectedRevision`, `selector` | `true` |
| `validateSession` | `openfairygui_backend_validate_session` | `sessionId` | `true` |
| `preflightTransaction` | `openfairygui_backend_preflight_transaction` | `sessionId`, `expectedRevision`, `operations` | `true` |
| `applyTransaction` | `openfairygui_backend_apply_transaction` | `sessionId`, `expectedRevision`, `operations` | `false` |
| `saveSession` | `openfairygui_backend_save_session` | `sessionId`, `expectedRevision?`, `targetPath?`, `force?`, `mode?` | `false` |
| `saveComponent` | `openfairygui_backend_save_component` | `sessionId`, `expectedRevision`, `selector` | `false` |
| `materializeSession` | `openfairygui_backend_materialize_session` | `sessionId`, `expectedRevision?`, `mode?`, `reason?` | `false` |
| `closeSession` | `openfairygui_backend_close_session` | `sessionId` | `false` |
| `getEvents` | `openfairygui_backend_get_events` | `sessionId`, `after?`, `limit?` | `true` |
| `getCacheSnapshot` | `openfairygui_backend_get_cache_snapshot` | `sessionId` | `true` |
| `refreshCache` | `openfairygui_backend_refresh_cache` | `sessionId`, `reason?` | `false` |

| CLI 命令 | 已安装输出 Schema |
|---|---|
| `publish` | `cli/publish` |
| `design` | `cli/design` |
| `restore` | `cli/restore` |
| `validate` | `cli/validate` |
| `author` | `cli/author` |
| `inspect` | `cli/inspect` |
| `tx` | `cli/tx` |
| `tx preflight` | `cli/tx preflight` |
| `tx apply` | `cli/tx apply` |
| `ofgui` | `cli/ofgui` |
| `docs` | `cli/docs` |
| `doctor` | `cli/doctor` |
| `backend-capabilities` | `cli/backend-capabilities` |
| `docs ls` | `cli/docs ls` |
| `docs find` | `cli/docs find` |
| `docs cat` | `cli/docs cat` |
| `docs diagnostic` | `cli/docs diagnostic` |
| `docs schema` | `cli/docs schema` |
<!-- contracts:end -->

新增不支持的 TypeScript 构造会使生成失败，不能降级成任意 payload。新增方法必须同时进入 Backend capability 列表和 MCP 元数据；新增 operation 自动来自 Core union。修改后运行 `pnpm contracts:generate`、`pnpm check:ci`，验证范围见[开发指南](./development.md)。

CLI 一次性事务：`ofgui tx preflight <project> --ops ops.json --expected-revision 0 --json` 预演；`ofgui tx apply <project> --ops ops.json --expected-revision 0 --json` 在同一锁内预演、提交、完整验证、保存并关闭。每次调用从新会话 revision 0 开始，不能把前一次命令的 revision 当作磁盘版本令牌；跨调用持久会话请用 Backend/MCP。验证失败不保存，进程退出会丢弃内存编辑；保存错误的恢复路径在 result.save 中保留。MCP 二进制输出为 base64，完整结果只在 structuredContent.backendResult；输入字节仍按生成 schema 使用数组。

MCP 失败调用的文本包含有界的主错误码、消息和嵌套诊断码摘要，供不展示结构化错误的客户端使用；完整结果保留在 `structuredContent.backendResult`。

Label 与 Label 组件实例使用 inputSettings 表达完整输入覆盖：null 表示无输入块，对象保留可空 promptText/restrict、maxLength、keyboardType 和 password。getInstancePromptText/setInstancePromptText 是该正式对象的便捷访问器。
