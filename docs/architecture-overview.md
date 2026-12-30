# OpenFairyGUI 架构总览

UAM 是公开的声明式创作契约；Document / Property Graph 是 Core 的内部物化与协议适配模型。导入工程时，原文件及读取诊断决定完整性；查询、预演、保存和发布是不同能力。

| 包 | 拥有的职责 |
|---|---|
| Core | 正式属性、UAM、selector、事务语义、XML/二进制读写及平台 I/O |
| Functions | 无状态事务结果、验证、图集、发布和受限恢复工作流 |
| Backend | 会话、锁、revision、存储协调及读取/创作/运行时服务；根入口 browser-safe |
| CLI | 参数、退出码、JSON envelope；复用 Functions/Backend |
| MCP | Backend 传输映射、预算、文档和 prompts；可选发布回调由宿主显式注入 |
| test-utils | 测试辅助与固定提交的公开 fixture |

Node 能力从 /node 入口提供。Backend 入口在同一模块格式内共享运行时；ESM/CJS 是独立图，不承诺跨格式类身份。安装包分发构建入口、声明与离线文档；CLI 不内联私有依赖副本。

## 数据流

```mermaid
flowchart TD
    XML[工程文件] --> Reader[Core Reader] --> Document[Document / Property Graph]
    Binary[可信二进制] --> Reader
    Document <-->|lift / materialize| UAM[UAM]
    Client[CLI / MCP / SDK] --> Session[Backend 会话与 revision]
    Session --> Functions[Functions authoring] --> Transaction[Core transaction]
    Transaction --> UAM
    Session -->|saveSession| Writer[Core Writer] --> XML
    Session -->|saveComponent| Component[Core serializeComponentXml] --> Replace[Node replaceComponentFile] --> XML
    UAM --> Host[Node / Web 发布宿主] --> Publish[Functions publish] --> Artifacts[发布物]
    Client -->|显式宿主发布| Host
```

事务在私有工作副本上执行，失败不提交；预演执行后丢弃，不预留 revision。Backend 对会话操作排他调度，apply/save 各自核对 revision。只读完整模型不包含主资源字节，字节通过独立 revision 绑定接口读取。

Functions 的 `indexProject(project, key)` 从可读 UAM 重建项目索引，`key` 由工程 ID、分支和摘要组成。索引区分分支实际来源 `identity` 和引用用的 `referenceId`，保留正反向引用及布局、文本、控制器和动效统计；`settings.common` 的明确字体、字号和文本色优先。索引不保存主资源字节、宿主凭据或缩略图像素。`findReuse` 按 `targetPackageId` 和资源类型 `purpose` 查询，可限定名称、能力、尺寸和按钮模式。`offset` 从零开始，每页至多 5 项；优先列出可用项，再按同包、引用次数和身份排序。不可直接复用的项带原因，分页前标记同名歧义，不自动选择。

`referenceCount` 包含工程设置中解析到的资源 URL 次数 `settingsReferenceCount`。这些引用计入共享影响，但不在 `consumers` 中虚构资源所有者。索引保留外部字体的工程引用；包循环检查只排除原生发布时会替换为字体名的字体字段精确 ID 引用，不排除指向同包的其他链接。

无法安全表示的明确样式只在 `styleRestrictions` 中列出设置字段名，不保留原值，也不根据统计值替代。仅按包查询无法确认跨包分支独有图片的使用方分支。若通过主干引用创建的实例与分支资源的能力或尺寸不符，也不能按分支资源直接复用。这两类候选保留身份和受限原因。

Backend Node 的 `readAuthoringIndex` 用宿主指定的分支（空串为主干）打开新的已保存工程会话，核对授权范围和源文件清单。使用前，将原查询和明确选定的 `{key, identity}` 交给 `resolveReuse`：它重新读取、验证并核对同一页，不信任缓存中的 `usable`。来源、分支或授权过期必须重新调查。匹配结果和图片缩略图索引都不授予读取素材、修改共享定义或发布的权限；仍需独立的宿主授权与事务检查。

设计准备独立于编辑。Functions 校验结构化图层、单位转换后的矩形和父子关系，`inspectAssets` 只调查需求和候选，`prepareAssets` 仅在无阻塞项时调用宿主暂存。Backend Node 的 [设计输入契约](./guide/contracts.md#设计准备) 把登记源、适配器、版本、摘要和实时授权绑定在一起；已有组件和图片经新会话复查。CLI 和 MCP 只传登记 ID，拿不到宿主路径、凭据或原始像素。此入口不生成编辑操作。

Functions 的 `composePopup` 是纯预设，不是提供器或第二套编辑器。受信宿主仅给准备好的根图层补充 `PopupBinding`，核对当前索引和授权，所得普通请求交给 `compileIntent`。索引提供包名与原生子节点身份供明确重放，不保存脚本和素材字节。Core 允许一次组件新增或其逆操作与图片属性快照同批。动效可引用同组件内此前已挂接的节点，移除节点不能让保留轨道原本有效的目标悬空，包括本批未修改的已有动效。须明确移除相关动效或改指有效目标。见[奖励弹窗](./guide/examples.md#奖励弹窗)。

高层 `author` 入口由 Backend Node 宿主协调：仅复制所选 `.fairy`、`settings`、`assets` 与 `assets_<分支>`，在私有副本中通过 Functions 的 `compileIntent` 生成同一批 UAM 操作。CLI 和显式注入的 MCP 共用[隔离创作契约](./guide/contracts.md)。除会话 revision 外还核对源和授权摘要。要求源可逐字节重写、验证完整且有效、实际差异与预演的目标文件一致、回读模型与已应用模型一致；非规范格式也可能被保守拒绝。预演和暂存不运行项目插件。副本不是系统沙箱。

创作编译器按资源身份检查原生组件依赖。滚动区域只追踪启用的资源；`clearOnPublish` 只清除 Loader 基础 URL，不取消 Icon Gear 或嵌套覆盖。编译器保守检查所有可选页面和未覆盖页面的默认图标，不只看编辑器当前页；保留对未清除 Loader3D 基础 URL 的检查。这是静态预检，不等于运行时验证。

[资源移动](./guide/contracts.md)由 Functions 生成只读计划，Core 根据原始包和资源身份重新投影批次引用，原生与 Document 事务共享迁移逻辑。Backend 在会话排他队列中保留移动记录，预演、应用和实际落盘分别调用宿主的外部引用核查，暂存时拒绝占用的新目标。Core 和原生图集流程共用 BMFont 解析器。清理以同一适配器实例和解析后的 `.fairy` 路径最近一次导入或成功写入的路径清单为准。仅绑定存储、内存中的中间修订或失败写入均不授予删除权限。模型和工具输入不能提供授权。

工程读取、UAM 检查和宿主源数据解码分层；invalid 是确定错误，incomplete 是能力或数据不足。全量保存仅处理工程拥有的文件，使用暂存、身份复核和回滚，保留不相关根目录内容；清理失败报告备份位置。路径授权、真实文件身份和锁归 Backend/宿主，MCP 注解不是授权。

[单组件保存](./guide/contracts.md#单组件保存)与应用事务、全量保存和关闭共用会话队列。Backend 从原始持锁导入记录源文件字节，按成功事务跟踪各组件的待保存文本修改。通过 Core 序列化并回读核对目标 XML 后，Node 复核锁归属及 `.fairy`、`package.xml` 和目标文件的字节，只替换该组件，不交换工程目录。保存不增加 revision；其他组件仍待保存时，`dirty` 保持为 true，`lastSavedRevision` 不推进。

单文件替换要求写入者遵守同一把锁、文件系统提供稳定的设备和 inode 标识并支持同目录原子重命名。不支持嵌套挂载（含 bind mount）。检查和重命名不是原子比较交换，不能阻止不遵守锁的并发写入，也不保证崩溃后数据持久。

工程读取器在投影前标记[无法写回的资源属性](./project-validation.md)。Document 与 UAM 在转换和事务中保留原始位置；Functions 将其计入不完整验证，Backend 对文件会话与导入的 UAM 会话执行同一保真保护，Core Writer 也在写入前拒绝。

单独的[发布预检](./editor-publish-settings.md)只读保存工程。Backend Node 的 `preflightPublish` 用受限 Reader 读取宿主指定的工程，核对项目策略、授权、插件清单、隔离证据和输出路径。Functions 的 `planPublish` 在 UAM 快照上按资源身份区分加载依赖与反向重建范围。结果不是执行凭证，不启动发布器，不改变现有低层入口或 Backend 会话方法。

Functions 仅在 Node 入口提供独立的 `runPublisher`。可信宿主先提供一次性隔离环境和执行权限，适配器再对副本重算草稿摘要和计划。`native` 调用 `publishNode`；`official` 仅通过宿主提供的受限进程能力传参。排空写入后记录实际文件、原生二进制写入事件或官方日志索引，不验收也不提交文件。普通目录副本不能替代宿主隔离。

验收同样只在 Functions Node 入口。宿主在执行租约上预先提供 `inspection`；`inspectOutput` 在重新授权的只读隔离期内核对原始清单、重读候选、回读二进制并比较图集像素和生成 API。`verifyOutput` 只消费一次同一进程内的原始证据，同时核对发布器事件与完整交付清单；失败不授予任何文件归属。即使验收成功也没有正式目录写权限。

Functions Node 区分独立严格冒烟 `captureWeb` 与供 Backend 绑定预览使用的 `collectWebObservations`。后者保留完整的失败样本供独立核验和诊断，采集不代表验收。宿主绑定只读候选摘要和临时 Web 资源清单摘要，提供受限浏览器和固定运行库。适配器复制并核对字节，只向独立结果目录写入[Web 模拟证据](./guide/examples.md)，不授予发布或提交权限。

Backend Node 的 `bindPreview` 绑定预览规格和可信采集器。`verifyPreview` 核对暂存清单、Functions 内存 Web 转换或已验证的 Unity 资源，以及本次运行时日志、像素、输入和布局。要求精确 Unity 的发布先验收隔离候选，再预览并复用它提交。公开结果只包含图像索引和结构化诊断，不含私有路径或原始帧。 仅供加载的 Unity 依赖来自同一候选的独立验收任务，提交时复核，但不扩大发布写入范围。

只有 Backend Node 入口可以把原始草稿和已验收的发布结果组合成[逐文件提交](./editor-publish-settings.md#node-提交与恢复)。宿主提供实时授权、独占期和目标卷上的唯一私有日志。会话队列串行化本地调用，不能排除外部写入者。每一步先记录意图再改文件，最终结果和归属一起推进。未恢复的操作阻止新提交。此能力独立于普通会话保存和浏览器 API。

Node 的 `runAuthoring` 为显式授权的宿主串联这些步骤。应用操作前比较保存态与预演后的 UAM，检查策略和产物范围并汇总宿主的独立阻塞；暂存模型须与预演一致，再保存回读。必需的预览证据与验收产物均须匹配候选摘要。仅保存复用同一日志，不发布。`runSavedPublish` 从已验证、未编辑的副本开始，只用宿主指定的包。CLI 和显式接入的 MCP 调用相同 Node 入口；预演或注册只读工具不授予写权限。

发布由 Functions 的 Node/Web 宿主执行。写入前，Functions 按目标包的分支计划解析跨包图片 ID，并将映射交给 Core 编码图片子节点。MCP 默认不开启发布；显式注入的 publish 回调拥有路径授权、输出范围与插件策略，不改变 Backend 方法集合。CLI tx 每次打开新会话，在同一锁内预演、提交、验证、保存并关闭；跨进程预演不保留会话 revision。

事务预校验先由 `preflight/operation-shape.ts` 检查操作外形及 selector 字面量；外形表受正式事务类型约束。`payload-schema.ts` 按生成的 `uam/generated/operation-payload-schema.ts` 逐字段检查快照载荷的类型、必填与未声明字段、有限数值、固定长度数组、字节和循环引用，报告具体字段路径及所属领域诊断码，不引入 MCP 传输上限。任一结构错误停止后续领域语义检查。诊断文本通过 `describeValue` 避免转换调用方对象，执行中的意外异常转为 `execution_failure`。

契约生成器从与 MCP 相同的正式契约快照生成 Core 载荷结构表；`scripts/contracts/payload-schema.mjs` 拥有不含传输上限的投影，Core 不依赖 Zod。

## 契约与文档事实源

Core/Backend/CLI 的 TypeScript 类型生成 operation/schema/CLI envelope；Backend/docs 分发安装版本语料。MCP 按需编译并缓存 schema，输入预算先于深层结构解析；正式二进制输出采用 base64，完整 payload 只放 structuredContent。扩展 JSON 不改写成字节。Host policy 在输入校验后、Backend 调用前执行。

精确字段、限制和恢复流程见[契约](./guide/contracts.md)、[工程验证](./project-validation.md)、[诊断](./guide/diagnostics.md)、[安装文档](./guide/installed-docs.md)、[发布设置](./editor-publish-settings.md)、[二进制协议](./fairygui-binary-package-format.md)和[插件](./publish-plugins.md)。修改入口见[任务指引](./guide/task-recipes.md)，验证见[开发指南](./guide/development.md)。
