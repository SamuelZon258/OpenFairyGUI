# 编辑器发布设置

本文只记录 FairyGUI 编辑器侧真实存在的发布属性与设置文件结构，作为发布相关功能开发时的依据。本文只按编辑器真实属性组织内容。

## 项目设置 sidecar

工程设置目录支持以下五个 JSON 文件：

| 文件 | 正式设置字段 |
|---|---|
| `Publish.json` | `publish` |
| `Common.json` | `common` |
| `Adaptation.json` | `adaptation` |
| `CustomProperties.json` | `customProperties`，保存 JSON 对象 |
| `i18n.json` | `i18n`，其中 `langFiles` 保存语言文件的 `name` 与 `path` |

五类设置在工程读写与 UAM 往返中保持完整的嵌套 JSON 数据，编辑器序列化的派生访问器除外：`Publish.json`、`Common.json`、`Adaptation.json` 中的 `fileName` 只重复 sidecar 名称，`Publish.json` 中的 `include2x`、`include3x`、`include4x` 对应 `includeHighResolution` 的位。读取时它们不进入设置快照，写回时也不写出；高分辨率开关只由 `includeHighResolution` 保存。`Publish.json` 顶层的 `jpegQuality`、`compressPNG` 与 `Common.json` 的 `fontAdjustment` 是正式设置字段。`CustomProperties.json` 与 `i18n.json` 是可选文件；源工程不存在对应设置时，规范化和写回不会自行创建它们。`updateProjectSettings` 以完整设置快照更新工程设置，相同快照以 `project_settings_unchanged` 拒绝；从快照删除可选字段时，写回会删除已有 sidecar，并要求文件系统提供 `unlink()`。

## 设置文件与层级

编辑器发布设置至少分为两层：

| 层级 | 编辑器对象 | 作用 |
|---|---|---|
| 全局发布设置 | `GlobalPublishSettings` | 记录项目级默认发布参数，序列化到 `settings/Publish.json` |
| 包级发布设置 | `PublishSettings` | 记录单个包的发布参数、图集列表和排除列表 |

## `settings/Publish.json` 真实属性

### 顶层属性

以下是 `GlobalPublishSettings` 中可见的真实发布属性：

| 属性 | 含义 |
|---|---|
| `path` | 发布输出目录 |
| `branchPath` | 分支发布路径 |
| `fileExtension` | 发布文件扩展名 |
| `packageCount` | 默认包数量 |
| `compressDesc` | 是否压缩描述数据 |
| `binaryFormat` | 是否使用二进制发布格式 |
| `jpegQuality` | JPEG 质量 |
| `compressPNG` | 是否压缩 PNG |
| `allowGenCode` | 是否允许生成代码 |
| `codePath` | 代码输出路径 |
| `classNamePrefix` | 类名前缀 |
| `memberNamePrefix` | 成员名前缀 |
| `packageName` | 代码生成使用的包名 |
| `ignoreNoname` | 是否忽略无名对象 |
| `getMemberByName` | 是否按名称获取成员 |
| `codeType` | 代码生成类型 |
| `includeHighResolution` | 高分辨率资源包含位掩码 |
| `branchProcessing` | 分支处理模式 |
| `atlasMaxSize` | 图集最大尺寸 |
| `atlasPaging` | 是否分页 |
| `atlasSizeOption` | 图集尺寸策略 |
| `atlasForceSquare` | 是否强制正方形 |
| `atlasAllowRotation` | 是否允许旋转 |
| `atlasTrimImage` | 是否裁边 |

### `codeGeneration`

`Publish.json` 中的代码生成子对象包含以下真实属性：

| 属性 | 含义 |
|---|---|
| `allowGenCode` | 是否允许生成代码 |
| `codePath` | 代码输出路径 |
| `classNamePrefix` | 类名前缀 |
| `memberNamePrefix` | 成员名前缀 |
| `packageName` | 目标包名 / 命名空间 |
| `ignoreNoname` | 是否忽略无名对象 |
| `getMemberByName` | 是否生成按名称获取成员逻辑 |
| `codeType` | 代码类型 |

### `atlasSetting`

`Publish.json` 中的图集子对象包含以下真实属性：

| 属性 | 含义 |
|---|---|
| `maxSize` | 图集最大尺寸 |
| `paging` | 是否允许多页图集 |
| `sizeOption` | 图集尺寸策略 |
| `forceSquare` | 是否强制方图 |
| `allowRotation` | 是否允许旋转 |
| `trimImage` | 是否裁边 |

说明：
- 编辑器 `GlobalPublishSettings` 里还存在 `atlasMaxSize`、`atlasPaging`、`atlasSizeOption`、`atlasForceSquare`、`atlasAllowRotation`、`atlasTrimImage` 这些运行时字段，它们对应 `Publish.json` 里的 `atlasSetting` 子对象。
- `extractAlpha` 不属于全局 `Publish.json` 的真实属性；它在包级图集设置里出现。

### SVG 图像发布

当 `package.xml` 的 `image` 资源指向 `.svg`，并声明了正的 `width` 和 `height` 时，发布会先按这两个声明尺寸栅格化，再执行可选裁边和图集合成。发布物只包含 PNG 图集；sprite 的原始尺寸保持为工程声明值。

浏览器发布会在栅格化前执行与 UAM source validation 共用的结构化 XML 校验，并拒绝脚本、事件属性、外部资源引用、DTD/实体、样式、非标准命名空间或带前缀元素，以及超出尺寸或复杂度上限的 SVG。`createImageBitmap` 无法解码已验证 SVG 时，会使用 `HTMLImageElement` 与 Blob URL 回退；Blob URL 在成功和失败路径都会释放。宿主同时缺少可用 DOM 图像解码能力时，发布失败且不写出产物。

## 包级发布设置真实属性

`PublishSettings` 代表单个包的发布设置，真实属性如下：

| 属性 | 含义 |
|---|---|
| `path` | 包级发布路径 |
| `fileName` | 发布文件名 |
| `branchPath` | 包级分支路径 |
| `packageCount` | 包级输出数量 |
| `genCode` | 是否为该包生成代码 |
| `codePath` | 该包代码输出路径 |
| `useGlobalAtlasSettings` | 是否使用全局图集设置 |
| `atlasList` | 包级图集设置列表 |
| `excludedList` | 发布排除列表 |

说明：
- `PublishSettings` 不是 `settings/Publish.json` 的顶层结构，而是单个包发布配置对象。
- 包级设置里可以单独定义图集列表，也可以指定使用全局图集设置。
- 工程 `package.xml` 中的 `publish` 节点正式支持 `name`、`path`、`branchPath`、`packageCount`、`genCode`、`codePath`、`maxAtlasSize`、`sizeOption`、`square`、`rotation`、`multiPage`、`extractAlpha`、`maxAtlasIndex`、`excluded`，以及稀疏的包级图集子节点 `<atlas name="Default" index="0" compression="true"/>`。缺少 `maxAtlasSize` 表示使用全局图集设置；`maxAtlasIndex` 默认是 `10`，图集子节点只记录实际命名或启用压缩的槽位。
- 工程 `package.xml` 的 `packageDescription` 根节点正式支持 `compressPNG`、`jpegQuality` 与派生的 `hasFavorites`；未设置的图片压缩选项保持省略，`hasFavorites` 仅在包内存在收藏资源或资源文件夹时写为 `true`。UAM 同时承载根节点压缩值与完整包级 publish 快照，lift/materialize 不会丢失这些字段。
- `<publish><atlas>` 是工程源配置，与发布/二进制读取后 `Package.listAtlases()` 中的生成 atlas 分离；ProjectWriter 只从源配置写回 `<publish><atlas>`，不会把生成 atlas 反写到 `package.xml`。

`updatePackageSettings` 使用包含 `compressPNG`、`jpegQuality` 和完整 `publish` 的单包快照，删除字段通过提交新的完整快照表达；相同快照以 `package_settings_unchanged` 拒绝。包名和输出路径必须是安全的相对路径，JPEG 质量范围是 1–100，包级 atlas 最大尺寸范围是 1–16384，`maxAtlasIndex` 范围是 0–255；稀疏 atlas 索引必须唯一且不超过该上限。`excludedResourceIds` 保存 CSV-safe 的资源 ID，可以保留当前工程中不存在的 ID，读取与写回不会把它误判为悬空引用。

发布时，显式调用参数优先于包级 atlas 设置，包级设置在 `useGlobal=false` 时优先于全局发布设置；`extractAlpha` 与 `maxAtlasIndex` 始终读取包级正式值。包级设置控制最大尺寸、`pot / npot / mof`、正方形、旋转和分页，Layabox 目标强制禁用旋转。`excludedResourceIds` 从发布闭包移除对应资源；Unity 的 `extractAlpha` 输出无 alpha 的主图集与 `!a.png` alpha 图集。

## 组件 XML 的列表清理与属性覆盖

组件根扩展、ComboBox 组件实例和 List/Tree 显示节点使用正式的 `autoClearItems` 布尔属性；缺省值为 `false`，仅在启用时写出。组件实例与静态列表项的有序 `<property target="..." propertyId="..." value="..."/>` 子节点由 UAM 正式属性承载，读取、物化、保存和重新加载均保持原顺序与原始字符串值，包括前后空白、纯空白和空字符串。`target` 必须非空，`propertyId` 必须是非负安全整数，`value` 必须存在；无效输入在物化或写回前拒绝。

发布投影会执行清理语义：Loader / Loader3D 的 `clearOnPublish` 清空 URL，文本的 `autoClearText` 清空内容，List / Tree 的 `autoClearItems` 和 ComboBox 实例的 `instanceAutoClearItems` 清空静态项；资源闭包按清理后的值收集引用，工程源模型保持不变。

组件根的 `designImage`、`designImageForTest`、`pageController`、`showSound` 和 `hideSound` 作为正式 authoring 属性读写；`designImageAlpha` 缺省为 `50`。设计图必须引用 image 资源，出场/退场音效必须引用 sound 资源，`pageController` 必须指向本组件控制器。Label、ComboBox 和 ProgressBar 组件实例的音效覆盖使用 `sound` 与百分比 `volume`，ComboBox 另以 `titleColor` 和 `direction`（`auto` / `up` / `down`）保存标题颜色与弹出方向。

组件根的自定义扩展 ID 使用编辑器协议拼写 `customExtention`；Controller page 的备注使用 `<remark page="索引" value="..."/>` 子节点；Loader 的错误占位开关使用 `errorSign`。三者均由正式属性模型、UAM 与工程 XML 读写承载，Controller page 备注不进入运行时二进制。

List/Tree 的 `autoItemSize` 缺省值随布局变化：single column/row 为 `true`，flow/pagination 为 `false`；只有与布局缺省值不同时才写出。Button 根扩展使用 `none / dark / scale` 字符串枚举保存 `downEffect`。Transition 使用 `frameRate` 保存非 24 的帧率。

## 组件 XML 的整数几何字段

FairyGUI 工程 XML 中由桌面编辑器按有符号 32 位整数读取的几何值，写出时统一向零截断。非有限值或截断后超出 `-2147483648` 至 `2147483647` 的值会拒绝写出。

整数几何字段包括：

- 显示节点的 `xy`、`size`、`restrictSize`。
- 组件根的 `size`、`restrictSize`、`margin`、`scrollBarMargin`、`clipSoftness` 与 `designImageOffsetX/Y`。
- List/Tree 的 `margin`、`scrollBarMargin` 与 `clipSoftness`。
- `gearXY` 的 x/y，以及 `gearSize` 的 width/height。

`pivot`、`scale`、`skew`、`gearXY` 的百分比和 `gearSize` 的缩放值继续保留小数。

组件根及支持 pivot 的显示标签在 `anchor="true"` 时保留 `pivot="0,0"`，零坐标不取消锚点语义。`.fairy` 的工程类型完整写回 `Unity` 至 `Vision` 的 13 种正式类型；未知类型在写入前拒绝。

UAM 的 XY Gear 状态与默认值使用 `x/y` 和可选的 `px/py`；启用 `positionsInPercent` 时，显式状态值必须提供成对的有限 `px/py`，比例 `0.5` 表示 50%。默认值 `null` 表示未提供默认覆盖，保存时保持省略。每个显示节点的同一种 Gear 只允许绑定一次；需要更换控制器时移除后重新添加，Display 和 Display2 可共存。

Size、Look、Color、Animation 与 FontSize Gear 同样以 `defaultValue: null` 表示未提供默认覆盖，不以固定状态替代。XML 的 `delay` 保留为 `tweenDelay`；关闭补间也保留非默认的 ease、duration 和 delay。组件实例的 `controller` 属性通过正式 UAM `controllerOverrides` 保留，含其控制器及页面选择。

Text/Icon Gear 按页保留未覆盖值、空字符串和普通 `-` 文本，默认值也区分未覆盖与显式清空。工程 XML 的 `values` 以 `|` 分隔页面；每页文本含 `|` 尚无已验证的官方无损表示，ProjectWriter 在任何写入前拒绝该类输出。默认值中的 `|` 不受此分隔限制；UAM、Document 与二进制保留完整字符串。

发布资源闭包包含组件根的 `showSound` / `hideSound`：同包未导出音效会随引用组件发布，跨包音效形成包依赖。

组件实例的 `fileName` 是随工程往返保留的编辑器文件提示，目标引用仍由 `src` 和可选的 `pkg` 标识。未提供提示时保持省略。

组件实例的 `pageController` 引用父组件中驱动该实例分页滚动的控制器，工程往返保持该名称；未配置时省略。UAM 校验拒绝非字符串值和不存在的父控制器。按钮、标签、下拉框、进度条、滑块和滚动条等组件派生实例也保留该字段，支持二进制解码后的 UAM 往返及工程写回。

`gearColor` 的状态及默认值在未配置描边颜色时写为单个颜色；显式空的第二字段同样规范化为单个颜色。已配置的描边颜色和 `-` 未覆盖状态保持原有含义。

`gearAni` 写回时省略末尾为空的动画名和皮肤名，但保留帧、播放状态及非末尾空字段。`gearSize` 缺省的 scaleX/scaleY 均按 1 处理；写出需要显式缩放字段时补齐，不需要时省略单位缩放。以上规则同时适用于状态和默认值，使原始工程与 UAM 往返的写出一致；`-` 未覆盖状态和缺省默认值保持不变。

## 工程资源树元数据

工程源数据位于 `.fairy`、`settings/`、`assets/` 与 `assets_<branch>/`。工程保存保留根目录下无关文件和目录（包括 `.git`、`Library`）；这些内容不参与工程资源树的符号链接检查。工程资源和设置内的符号链接仍拒绝读取与保存。

`package.xml` 与 `package_branch.xml` 的 component/asset 资源节点使用 `exported="true"` 与 `favorite="true"` 记录导出和收藏状态；未导出、未收藏时省略对应属性。SWF 使用正式的 `SwfResource` 模型读写 `<swf>` 节点，并通过 UAM `swf` 资源保留源文件、导出状态与收藏状态。UAM 通过 `resource.exported`、`resource.favorite` 承载这些字段，公开事务分别使用幂等的 `setResourceExported`、`setResourceFavorite` 设置目标布尔值。

每个 package 通过正式的 `branchNames` 顺序记录自身出现的资源分支，并以 `package.xml` 根节点的同名 JSON 数组属性持久化。工程读取时使用该顺序建立映射；二进制发布时同一顺序定义该 package 的 `branchItemIds` 槽位，不能按工程根分支顺序重新推导。未显式设置包内表的 Document 调用会从实际分支资源按工程分支顺序推导后再发布。

公开事务 `addBranch`、`renameBranch`、`removeBranch` 维护按名称排序的工程分支注册表。重命名会原子更新资源、资源文件夹和包内分支表，但保持每个包已有槽位位置不变；删除只允许空且没有变体 ID 映射的分支。分支名必须是安全、非保留的单个路径段。编辑器当前激活分支属于本地界面状态，不在这些工程事务中修改。

ProjectWriter 会为每个工程分支保留 `assets_<branch>/`，并为包内空分支槽位写出空的 `package_branch.xml`，因此空分支和包内分支子集都能在 ProjectReader reload 后恢复。重命名或删除成功保存后，仅以非递归目录删除清理已移除的受控分支目录。

旧文件与目录清理使用存储适配器提供的现有路径身份；大小写别名解析到当前输出时不删除，大小写敏感存储仍区分不同文件。包和分支的全部图片排序提示在首次文件写入前验证，缺失、跨包、跨分支或循环锚点均拒绝写入。

资源文件夹由 `package.folders` 正式承载 `branch / path / favorite / atlas`。文件夹路径使用以 `/` 开头和结尾的规范形式，根目录是隐式节点；实际 `assets[/_<branch>]/<包名>/` 目录是存在性的事实来源，`<folder>` 节点只写入需要持久化的收藏或图集元数据。`setResourceFolderFavorite` 可更新既有主分支或资源分支文件夹的收藏状态，且单个操作只修改 selector 指定的文件夹；需要匹配编辑器的后代收藏行为时，调用方应在同一事务中显式提交后代文件夹与资源收藏操作。公开事务 `addResourceFolder`、`renameResourceFolder`、`moveResourceFolder`、`removeResourceFolder` 只操作空文件夹；父目录必须存在，根目录、路径冲突和非空操作会在提交前拒绝。浏览器存储适配器须提供非递归 `rmdir`，保存成功后才清理被移除的空目录。

`setResourceFolderAtlas` 以规范 `branch + path` selector 更新既有文件夹的 source Atlas 槽位。空字符串清除覆盖；非空值必须是 `0..maxAtlasIndex` 范围内且没有前导零的十进制字符串，Atlas 名称不作为引用值。`addResourceFolder.atlas` 使用相同校验，未显式配置 package publish 时上限默认为 `10`。同一事务需要扩大上限时，必须先提交 `updatePackageSettings`，再提交文件夹 Atlas 操作；相同赋值以 `resource_folder_atlas_unchanged` 拒绝。

主 `package.xml` 的 `packageDescription@hasFavorites` 由包内资源与资源文件夹的收藏状态派生，不作为独立可编辑状态。收藏状态只影响编辑器工程数据，不进入运行时二进制发布协议。

## 工程图片资源属性

`package.xml` 与 `package_branch.xml` 的 `image` 资源属性由 UAM `resource.image` 完整快照承载，包括纹理集模式、质量选项与自定义质量、平滑、边缘复制、缩放模式、九宫格和 tile-grid 位掩码。公开事务 `setImageResourceProps` 只替换这份正式属性快照，不修改图片 source bytes；非图片 selector、不完整快照、非法缩放模式、九宫格或位掩码会在写回前被拒绝。

资源条目显式带有 `italicStyle`、`boldWeight`、`atlasPadding` 或 `disableTrim` 时，OpenFairyGUI 只报告[无法写回的属性](./project-validation.md)，不推断其适用标签、默认值或发布行为。固定公开样例只有编辑器 API 和界面证据，缺少能核对缺省与显式值的配对工程 XML。未出现这些属性时不会补写它们。

图片 source bytes 通过 `replaceResourceBytes` 更新时，当前只支持 PNG 与常见 8-bit Huffman JPEG。preflight 会检查 PNG 的 chunk CRC、zlib/scanline 边界和容器顺序；JPEG 除检查 quantization/Huffman table、frame/scan 顺序及编码约束外，还会完成像素解码。两者都会核对实际格式与操作时、最终文件扩展名；畸形或不匹配返回 `invalid_resource_bytes`，SVG、WebP、GIF、PSD、TGA 等未支持格式返回 `unsupported_resource_mutation`。浏览器 backend 通过 `applyUamTransactionAsync` 在包内 Web Worker 中执行相同的严格校验，browser 环境误用同步入口会直接拒绝而不会在主线程扫描或解码。消费端 bundler 必须把公开入口 `@openfairygui/core/image-validation-worker` 再打成与主 bundle 相邻的 self-contained ESM `image-validation-worker.js`；仅重打主入口或只复制 worker 文件不会带上其解码 chunk。Worker 无响应会在 10 秒后终止。浏览器 source 上限为 8 MiB，decoded raster 上限为 8,388,608 pixels；Node/CLI 同步校验的 source/PNG decoded bytes 上限为 128 MiB，JPEG 严格解码另限 8,388,608 pixels 与 64 MiB。

有效替换会从 bytes 派生新的 raster 宽高，并在同一内存 transaction 中原子投影到 UAM 与 Document。后续 Node Backend Save 在同级 staging 中完成全工程写回，并仅在全部成功后切换目录；浏览器 storage 是否具备同等级别的文件系统原子性由 adapter 的 `runProjectWriteTransaction` 能力决定。`ProjectReader` 在请求 `hydrateResourceBytes` 时以可解析且字段合法的 PNG IHDR / JPEG SOF header 覆盖陈旧 XML 尺寸，不在批量水合时扫描完整容器或重复执行像素解码；SVG 继续使用工程声明尺寸。

## 工程 MovieClip 资源属性与 JTA 事务

`package.xml` 与 `package_branch.xml` 的 `movieclip` 资源使用 `atlas` 记录纹理集模式，并使用 `smoothing` 记录平滑设置。缺少 `smoothing` 时按 `true` 读取；写回时仅为非默认值输出 `smoothing="false"`。MovieClip 资源使用正式的 `UamMovieClipResource.movieClip` 快照承载 `interval`、`repeatDelay`、`swing`、`smoothing` 和逐帧矩形/附加延迟/sprite id，不读取旧式 `metadata` 属性袋。

`ProjectReader` 水合 JTA v100-v102 时，以 source bytes 派生尺寸、播放 timing 与帧列表；`fps === 0` 按 24 归一，负值无效，毫秒字段使用整数截断。无法解析派生模型时仍保留原始 source bytes 和 XML 属性。JTA 不携带的 `smoothing` 继续以 XML/UAM 为事实来源。

`addResource`、包含 MovieClip 的 `addPackage` 与 `replaceResourceBytes` 会先完成有边界的 JTA 解析，再在同一个原子 transaction 中替换 bytes 和重建模型。解析失败统一返回 `invalid_movie_clip_jta`；UAM project、backend revision/dirty 与 storage 均保持不变。MovieClip 不经过图片 raster worker，所以 Browser 与 Node 使用相同的 Core parser 和派生规则。Save/reload 与 inverse/save/reload 都从持久化的 JTA source 重建同一模型。

## 独立发布预检（只读）

`@openfairygui/backend/node` 的 `preflightPublish(projectPath, changed, host)` 只读取已保存的工程和宿主显式选择的根目录 `openfairygui.json`。这不是编辑器设置；不自动发现或创建，不加载插件、探测授权、启动程序或创建输出。下例适用于不需要图集或代码的 Unity 包：

```json
{
  "publisher": "native",
  "target": "Unity",
  "branch": "",
  "requiredPlugins": [],
  "outputs": [
    { "role": "resource", "template": "{publishName}_fui.bytes", "owner": "package", "required": true }
  ],
  "preview": "none"
}
```

- `publisher` 只选 `native` 或 `official`，不降级。`target` 使用 Core 的 `ProjectType` 名称。预检核对 `readDetailed` 的可选 `projectTypeName` 原始属性；缺失、未知或多余空格均阻断，`Layabox` 和 `LayaBox` 均对应 `LayaBox`。低层读取的数字默认值不表示授权。发布设置先按正式类型校验；允许省略可选值，但字符串 `"false"` 不等于布尔值。空分支按工程设置处理；非空分支要求合并模式及唯一已保存分支。官方预检仅接受默认分支、Windows 上宿主确认的 Editor 6.1.4 程序和授权证据。`preview` 为 `none`、`web` 或 `unity`，这里只记录需求。
- `packages` 可选，只能缩小重建授权，不能丢弃必要的消费者。`resource`、`atlas` 使用资源根，`code` 和 `binder` 使用代码根，归属均为 `package`；可为单条规则指定 `packages`。`shared` 归属 `project`，在代码根仅声明一次，例如插件枚举。模板是相对文件名，包规则支持 `{package}` 和 `{publishName}`，无插件原生代码规则另支持 `{component}`（实际生成类名）。官方和插件文件需明确声明，不能假定原生命名。检查必需角色、代码开关和路径冲突；有图集输入时声明所需图集文件，不对其他包强加页数。`atlasInputs` 是资源身份，不预测装箱页数。声明不证明实际文件、完整性或归属。
- 宿主提供 `PublishPreflightHost`，包括非空授权标识、确切工程根和文件、策略路径、发布器、目标、分支、获准包、全量许可、分离的输出根、[插件闭包](./publish-plugins.md)和隔离证据。工程、输出、全局插件与延迟写入必须可控。当前只接受工程内非源目录；全局和每包的非空资源、分支和代码路径必须是匹配对应授权根的相对路径，不接受变量、绝对路径、链接或越界。预检不锁定或保留文件，执行前仍须复核。

`PublishPlan.resources` 按包 ID 和源 ID 排列 `{packageId, sourceId, id}`。`id` 是实际发布 ID，不是另一个源别名。`publishPackages` 中每个包的完整资源集必须从本次作业的二进制回读。仅加载包的记录只表示预期导出项，不能证明本轮交付或获得归属。验收发布要求每个改动资源都被选中并交付；未被引用也未导出的组件应改为仅保存或明确修改导出、引用策略（`target_unpublished`）。被覆盖的主干资源不算覆盖项。原生发布可映射本地引用和跨包图片实例；跨包组件须直接指向发布 ID。合包模式下，非空分支槽须按原索引解析，全空表归一为空数组。

预检按所选分支的有效发布 ID 检查引用。合并后的覆盖项可通过已导出的主干图片 ID 引用，未纳入发布的分支图片不能作为目标。位图字体需要对应源文件的字节证据；纯函数不访问文件，缺少证据时以 `font_source_required` 阻断。Node 仅为获准重建的包补读所需的工程内 `.fnt`，检查链接、文件身份与真实路径后重算。字形图片依赖在分支合并前展开；无法证明的字形映射阻断。引擎字体不需要这一步。

原生发布还要为声音、杂项、SWF、骨骼及其单独复制的纹理逐文件声明必需的 `resource` 规则。骨骼纹理不计入 `atlasInputs`。核对路径冲突时，即使规则按包过滤，也会保留未选包可确定的原生二进制、独立资源和内置生成代码路径；这些保留路径不会加入本次重建或交付清单。声明与对应的单个生成目标只计一次，两个生成目标写同一文件则阻断。

`@openfairygui/functions` 的 `planPublish(project, changed, profile)` 只计算影响，不授予权限。`changed` 必须是可信宿主根据变更前后得出的证据，不能采信模型提示。仅已证明的内容变更用 `包ID/资源ID`，导出接口变更用 `type:包ID/资源ID`；包名按整包变更保守纳入反向消费者。`loadPackages` 包含传递加载依赖，不等同于 `publishPackages`。`[]` 是 `none`，不是全量；仅 `["*"]` 请求 `full`，还需独立的全量和逐包授权。删除后身份不明、混合星号或无法确定范围时只返回阻塞与 `fullProposal`，不得执行。Node 有阻塞时不返回计划；预检通过也不是发布成功。以下既有低层调用不自动接入此策略。

## Node 隔离发布（仅执行）

`runPublisher(plan, sandbox, host)` 位于 `@openfairygui/functions/node`。只有可信宿主可提供一次性的 `PublisherLease`。宿主在授权准备阶段核准程序、许可和[插件闭包](./publish-plugins.md)，自行绑定副本、基线、摘要、策略、变更身份、逐包许可和独立全量许可。执行时重读候选并重算计划；不接受阻塞、空、未知或不一致的计划。仅重建指定包，不因加载依赖而扩大发布范围。

- 宿主须在私有空工作区准备真实副本，不传正式目录或留作恢复的原草稿。`projectPath` 指向副本根的 `.fairy`；源仅包括该文件、`assets`、分支资源和 `settings`。`resourceRoot` 和 `codeRoot` 是副本下两个不重叠的空目录，非空路径设置必须与其匹配。`logPath` 是副本目录旁尚不存在的独立文件。使用规范绝对路径，不接受链接或共享硬链接。按草稿格式对基线和有序源清单计算摘要，执行前后均须匹配。若文件系统能找到源文件但其名称与清单不完全一致（例如 Windows 下的 `settings/publish.json` 与 `settings/Publish.json`），拒绝执行，不按文件缺失套用默认设置。
- `acquire` 必须已独占并约束当前 Node 环境、Sharp、原生暂存目录、官方进程树、全局插件和延迟写入，包括外部路径、并发替换及硬超时。`verify` 复核现有权限，不探测许可。超时或异常由 `drain(true)` 取消本次作业；正常结束也要 `drain(false)` 确认写入停止。无法确认则拒绝结果，宿主须隔离现场；`release` 不能让未停止的任务继续写入。这里没有默认系统沙箱；不能提供这些保证就不得启动。
- 官方路径只接受宿主核准的 Windows 6.1.4 和默认分支。向受限启动器传递参数数组 `-batchmode -nographics -p <副本> -logFile <日志>`；选择发布另传 `-b 包一,包二`，只有获准的全量才省略。不使用 shell 或 `-o`，不切换发布器。
- `PublishRun` 记录候选摘要、退出码、实际相对文件名及原始字节摘要；超时拒绝返回结果。未声明的输出或源漂移会阻断。原生事件只证明包二进制已写入，官方日志只记录私有路径与摘要，不推断包事件。空事件、缺文件、退出码 0 都不是验收证明。公开测试只用本地替身验证传参和生命周期，不验证真实编辑器、许可、插件或系统隔离。

## Node 产物验收

需要验收的宿主须从一开始就在租约中提供 `inspection` 及[独立的日志与代码契约](./publish-plugins.md)。仅执行的结果不能事后升级。使用同一进程、同一 Functions Node 模块实例：

```ts
const run = await runPublisher(plan, sandbox, host);
const facts = await inspectOutput(plan, run);
const report = verifyOutput(plan, run, facts);
```

- `inspection.acquire()` 必须重新核准原作业并保证只读隔离；`release()` 结束读取，`current()` 此后仍须可靠反映快照、授权和独占保护是否有效。无法维持或复核这些条件时返回 false。检查前后重新核对源、实际文件、官方日志和摘要。每个作业只检查一次，原始证据只验收一次，不能使用 JSON 副本。
- 对照源和设置比较包身份、导出、依赖、组件、引用和动效，核对散文件原始字节。按二进制声明和策略路径核对每一页、尺寸、精灵覆盖和源像素，包括分离 Alpha；声明了可选路径也不能接管多余文件。仅接受可以精确回读的子集；不支持的投影、命名、像素变换或代码规则一律阻断。原生模式要求逐包写入事件，不要求官方日志。
- 回读时核对控制器和页面身份、首页和动作设置、Gear 绑定和值、显隐、触摸、文本和动效目标。控制器的编辑器导出标记、备注、别名和回读生成的名称不属于运行时状态。浮点字段按二进制精度比较，颜色按通道比较。仅有明确的发布清空设置才允许清空文本、加载器地址、列表项或 ComboBox 实例选项。
- 内建代码按名称取成员时，生成访问器的原名必须在同一运行时类别（子节点、控制器或动效）内唯一；字段改名不能消除查找歧义。按索引取成员不受此限制。验收使用 `readBinary` 的 `strictReferences: true`，拒绝无效的显示组、Gear 控制器索引和动效目标、未解析的图集引用和无归属或重复的像素掩码；独立 ComboBox 的选择控制器索引不在检查范围内，普通读取默认不启用。另核对动图平滑设置、骨骼尺寸及单精度锚点。原生像素命中掩码由候选图像独立重算；缺失、多余、不匹配或无法验证（含未经证实的官方采样规则）均阻断。
- 执行或权限异常可直接拒绝作业；未通过验收的报告始终为 `ok: false, files: []`。成功的 `digest` 是候选摘要，文件记录逻辑根、相对路径、角色及原始字节 SHA-256。`isVerifiedOutput(report, plan, digest)` 检查进程内真伪和有效性，不替代正式提交前对权限、候选与原始文件的复核。

仅授权的 Windows 宿主可预加载 `globalThis[Symbol.for('openfairygui.official-smoke')]`，再以 `node scripts/consumer/official-smoke.mjs --profile <受信ID>` 调用。参数不是模块或路径。宿主负责授权、每例独立副本和隔离故障注入、保护目录摘要及工程外私有归档。公开样例和项目插件分别记录单包、多包、全量和四种失败；未授权或未执行不算通过。公开测试使用模拟证据，不验证真实编辑器。

## 验收发布的创作宿主

[Node 创作契约](./guide/contracts.md)要求正式操作由可信的 `AuthorHost.workflow` 授权。其 `commit` 是下文的 `CommitHost`，创作权限须一致。开始前固定策略原始字节、工具链、授权和日志。`check(mode, plan, request)` 记录只读探测，返回所有独立的公开 `Blocker` 决策（不含凭据或私有路径）。在编辑前确认素材、字体、渲染器、未保存改动、独占条件；发布时另确认完整隔离与验收能力。`save` 沿用同一日志并保留原有产物归属，不需要发布作业、编辑器或许可。`publish` 编辑并发布；`saved` 表示独立发布，使用宿主 `selection` 指定的确切包名，或仅含单独获准的 `*`。需要额外重建包时阻断，不暗中扩大范围。

有工作流授权的保存或发布请求，即使重试时没有编辑操作也要检查获准日志。`recovery_required` 给出未完成的提交 ID，须先恢复。无未完成事务的空操作返回 `unchanged`，不准备也不启动发布器。重复恢复已终结的事务时只报告与已安装状态的差异。私有诊断回调不能改变验收结论。

使用同一 Backend Node 实例的 `host.preview = bindPreview(spec, adapter)`。未绑定的回调或序列化成功报告不能满足预览要求。[候选核验](./guide/examples.md) 将新日志和像素绑定到选定运行时和确切资源字节。Unity 发布复用同一已验证的隔离任务进行预览和提交。仅预览和仅保存若要求精确 Unity，须已有相应的已验证任务，不启动新任务。

已知的范围决策和缺少的宿主能力一起报告。安全、完整的 `fullProposal` 可列入 `scope_unknown` 的候选，不授予任何权限。仅调整已有具名动效的时间不改变绑定；在导出组件上新增或重排动效成员可能需要重建消费者。应用编辑或启动作业前，工作流将已归属的必需目标与上次原始摘要和角色核对；正式写入前仍在独占期复查。

外层创作授权与提交宿主的创作授权可为内容匹配的不同对象。两者的权限 ID、根列表和私有存储都须持续有效直到释放独占权。可选的 `PublisherHost.authorized()` 仅提供额外同步检查，不能取代租约。验收工作流在每次异步租约核验后和实际启动前均复查作业与创作权限。

`workflow.job` 接收源工程路径、基线、摘要、可信变更身份和计划，返回新隔离副本的 `{sandbox, host}`，租约须含上述验收能力。工作区在工程、草稿库和日志之外。宿主须隔离钩子及子进程的标准输出和错误流；需验收的原生作业静默文档日志。保留私有证据，包括 `workflow.diagnose` 收到的失败。首次接管某包或共享文件时，编辑后的候选须另做一次未编辑基线发布和验收。独立发布已保存工程时，仅在确认未编辑清单、摘要及计划相同后，才可复用其验收作业。不能借重发基线重置已有归属。

## Node 提交与恢复

这是 `@openfairygui/backend/node` 的可信宿主 API，不会自动发布。使用 `stageAuthoring` 返回的原始 `Draft`，另建副本发布并验收候选。首次接管某包或共享产物时，还要用**未编辑的已保存源文件**在另一空作业中重发并验收，草稿基线、包选择、配置和获准工具链必须相同。两次发布各传 `{ plan, verified }`。两个发布租约和提交宿主使用同一个宿主固定的 `toolchainId`；发布器、插件或依赖的构建变化时必须更新。编辑前锁定所选策略原始字节的 SHA-256 为 `profileDigest`。创作和发布授权由宿主提供，不来自请求。

```ts
const ownership = await prepareOwnership(draft, candidate, host, unedited);
const changes = planCommit(draft, candidate.verified, ownership);
if (!changes.blockers.length) {
  const id = await commitChanges(changes, host);
  // 保存不透明 ID，供撤销和重做使用。
}
```

- 不序列化权限。`recheckVerifiedOutput` 只重读原验收作业。接管要求相对目标、归属、角色和字节一致；只有首次接管 UTF-8 生成代码时可容许统一 CRLF/LF 差异，替换保留原风格。后续检查一律比较原始字节。集中处理全部冲突后再重试。不镜像目录、不按扩展名认领、不因缺少产物而删除：只有宿主在 `host.obsolete` 逐项确认已过期、能证明归属且本次验收重建了所属包的产物才可移除。不删除共享或未选包的产物。
- 宿主须在工程和草稿存储之外、目标同一设备上提供专用、私有、持久的 `journalRoot`，防止篡改、替换和倒退。`acquireExclusive(id, action)` 要独立复核该操作的授权，直至释放都须排除输入、作业、目标、日志的其他写入者，包括回滚期间。不能保证时不授予租约。`current()` 必须跟踪撤权。普通失败逆序恢复；失去独占则停止写入，等待重新授权。
- 中断后用 `pendingCommit(host)` 取 ID，调用 `recover(id, 'resume', host)` 或 `'rollback'`；回滚中断后只能以 `'rollback'` 完成。仅当前历史项能用 `'undo'` / `'redo'` 撤销或重做。恢复复核授权、文件集合、备份和实际前后字节；继续中断的提交还须核对保留的原草稿。冲突时保留草稿及私有日志下以 ID 命名的事务目录；`CommitInterruptedError.unrecovered` 列出未恢复的相对路径。不覆盖后续人工修改。保留期由宿主管理。
- 重启后授权对象的键顺序可以不同，但授权值和数组顺序必须一致。首次初始化中断时，仅能复用唯一、完整、属于该存储的空初始快照。查询只读，安装须等到独占提交。已建立的日志缺少当前记录或存在不明残留时阻断。
- 调用报错时工程可能已改变。遇到 `CommitOutcomeError` 要保留 `id` 并检查 `outcome`：`committed`、`undone`、`redone` 或 `rolledBack` 表示已落下的日志结果，**不代表收尾成功**，不能盲目重试。`unknown`（包括 `CommitInterruptedError`）必须核查，不得报告成功。原始 `cause`、可能的 `recoveryError` 和 `releaseError` 以及 `unrecovered` 路径只在宿主私下保留。
- 提交前刷新文件数据和日志快照，非 Windows 宿主另同步目录；Windows Node 此处不提供目录同步。支持进程重启，不承诺跨目录瞬时原子性或断电持久性。覆盖文件内容和名称，不保证 ACL、时间戳。

## 当前发布输出路径解析

发布时显式传入的输出目录优先于设置文件。未传入时，当前选择顺序如下：

1. 活跃分支发布的包级 `branchPath`，再到全局 `branchPath`。
2. 包级 `path`。
3. 全局 `path`。

选中的相对路径以工程根目录为基准；若以上都未配置，发布不会隐式选择输出目录。

工程及包级 `path` / `branchPath` 先以发布名称替换 `{publish_file_name}`（不含扩展名），再按 `CustomProperties.json` 的属性顺序替换 `{变量名}`，最后解析相对路径。未知变量保持原样；显式 `output` 作为调用方路径直接使用。工程及包级 `codePath` 同样展开自定义变量。

浏览器 Laya 发布在显式 `output` 下不会使用工程或包内的桌面输出路径；显式 `branch`、`packages`、`compressed` 与 `atlas` 也保持调用参数优先。未显式覆盖时，持久化的压缩、图集和安全文件扩展名设置直接驱动输出。当前浏览器宿主不提供代码生成；全局允许且任一选中包启用 `genCode` 时，发布会在 Canvas 检查和文件写入前以 `unsupported_publish_setting`（含 `setting` 与 `path`）拒绝。失败结果的 `files` 只包含已经完成 `writeFileRaw` 的文件，因此 `success=false` 且列表非空表示内置输出已部分写入；需要原子发布的宿主必须提供事务式或 staging 输出文件系统。

## 当前发布完整性要求

原生发布按目标包的分支设置解析跨包图片，即使只选择引用方发布也不会套用引用方的同名 ID 映射。仅被外包图片引用占用的 ID 不会让未导出、未引用的同 ID 本包图片进入资源表或图集。名称型 Loader URL（如 `ui://Shared/icon`）按包名和资源名解析后，依赖表记录实际包 ID。无法解析到目标包将发布的图片时，在写入首个包之前失败。

位图字体在资源筛选前读取所属分支的 `.fnt`，由纹理及字形图片建立发布依赖闭包，包含未显式导出的图片；合并分支时字形引用同步映射到发布 ID。`assets_<branch>` 字体不读取主分支同名 `.fnt`。TTF/TTC/OTF 是引擎字体：文本写入字体资源名称，不生成空位图 Font 项，也不因该字体 URL 增加包依赖。

同一 Document 重复发布时，图集成功生成后替换旧 Atlas/Sprite，生成失败保留之前完整的图集。发布集合由资源导出状态和依赖重新计算，之前生成的 Sprite 不构成新的发布依据。

这些要求是 OpenFairyGUI 当前发布执行时的能力边界，不是新增的编辑器设置字段：

| 条件 | 当前行为 |
|---|---|
| 已解析到发布输出目录 | 必须提供输出文件系统；缺失时不会把流程当作发布成功 |
| 有需要封包的图像或动画帧 | 必须提供 raster encoder、源资源路径和 atlas 输出目录 |
| 图集装箱、图像读取或合成失败 | 中止发布，不生成带透明空洞或缺页的成功结果 |
| 发布集合包含 MovieClip | 按 JTA 长度表读取 PNG / JPEG（可混合）纹理；重复 texture index 复用首次引用帧的 sprite，`-1` 表示空帧。所有选中包会先完成 JTA 解析、严格 PNG/JPEG 校验、引用纹理完整解码与规范化缓存；越界索引、被引用的空纹理、未支持格式、截断数据或解码失败会在创建任何 OpenFairyGUI 内置输出目录或写入内置发布文件前中止整次发布 |
| `SoundResource`、`MiscResource`、`SpineResource`、`DragonBonesResource` 及其依赖复制失败 | 中止发布，不把缺失的 runtime 资源降级为 warning |

未请求任何输出目录时，低层 `publish()` 可以只计算 layout；这不是文件发布，也不会写出二进制或资源文件。标准 Node 工作流应使用 `publishNode()`。

标准 Node adapter 在显式传入 `output` 时，会先把该目录复制到同级 staging 目录，完整发布成功后再以目录切换提交；内置 runtime 输出或 `onPublishEnd` 失败时，原输出目录保持不变。按工程/包设置解析出的多个输出目录、自定义低层文件系统、输出目录外的 codegen，以及插件通过 `basePath` 或其他路径产生的副作用不在这项目录级保证内，应由宿主或插件提供自己的 staging/回滚策略。

`publishNode()` 成功返回 `{ files: [{ path, size }] }`，记录内置文件系统与图集 writer 实际写入的文件，路径为提交后的绝对路径、size 为字节数；测量在暂存目录提交前完成。清单包含经 publish 文件系统写入的代码，不含旧目录未改动文件、删除项或插件绕开该文件系统的任意 I/O。失败仍抛错，不返回成功清单。CLI `publish --json` 直接包装这一结果，不自行推测输出文件名；机器输出与退出码见[可运行示例](./guide/examples.md)。文件命名与二进制协议未因此改变。

## 代码生成的当前实现范围

OpenFairyGUI 当前已经把“代码生成”接入现有 `publish` 流程，但实现范围仍是**正式收口的一条首发口径**，不是编辑器全部模板矩阵。

| 条件 | 当前行为 |
|---|---|
| 全局 `codeGeneration.allowGenCode=false` | 不生成代码 |
| 包级 `publish@genCode=false` 或未开启 | 该包不生成代码 |
| 包级 `publish@codePath` 有值 | 优先使用包级代码输出路径 |
| 包级 `publish@codePath` 为空 | 回退到全局 `codeGeneration.codePath` |
| Unity 项目，且 `codeType` 为空字符串 | 生成 Unity 风格 `.cs` 代码 |
| Laya / Cocos Creator 项目 | 生成共享的 `fgui` TypeScript 代码 |
| 其他项目类型 | 当前未实现，跳过生成 |

当前正式落地的代码生成口径如下：

包名、组件名和成员名中的汉字转为逐字拼音，ASCII 名称保持原有大小写规则；多音字采用词典默认读音。组件按 ID 排序后分配名称；同一包内重名或仅大小写不同的类名依次加 `_2`、`_3`，并避开 Binder 名称。成员名冲突也分配唯一后缀。引用类型、文件名和 Binder 使用同一组最终类名。

| Lane | 输出项 | 当前行为 |
|---|---|---|
| Unity + 空 `codeType` | 输出目录 | `codePath/<规范化包名>/` |
| Unity + 空 `codeType` | 组件类 | 每个导出组件生成一个 `.cs` 类文件 |
| Unity + 空 `codeType` | Binder | 每个包生成一个 `包名Binder.cs` |
| Unity + 空 `codeType` | 清理规则 | 只清理当前包输出目录下、带 FairyGUI 自动生成标记的旧 `.cs` 文件 |
| 共享 `fgui` TypeScript 模式（Layabox / Cocos Creator） | 输出目录 | `codePath/<规范化包名>/` |
| 共享 `fgui` TypeScript 模式（Layabox / Cocos Creator） | 组件类 | 每个导出组件生成一个 `.ts` 类文件 |
| 共享 `fgui` TypeScript 模式（Layabox / Cocos Creator） | Binder | 每个包生成一个 `包名Binder.ts` |
| 共享 `fgui` TypeScript 模式（Layabox / Cocos Creator） | 运行时口径 | 使用 `fgui` 与 `UIObjectFactory.setExtension(...)` |
| 共享 `fgui` TypeScript 模式（Layabox / Cocos Creator） | 清理规则 | 只清理当前包输出目录下、带 FairyGUI 自动生成标记的旧 `.ts` 文件 |

说明：
- 这里描述的是 OpenFairyGUI 当前已实现行为，不等同于 FairyGUI 编辑器所有项目类型 / `codeType` 模板都已支持。
- 这里的 `fgui` TypeScript 代码生成口径已经不再依赖 `codeType` 字段分流；Layabox 与 Cocos Creator 共用 TS 模板，Cocos Creator 生成文件会显式导入 `fairygui-cc`，Layabox 继续使用宿主提供的全局 `fgui`。
- `publish` 流程也支持 OpenFairyGUI publish 插件接管代码生成。插件目录、生命周期、失败降级，以及与 FairyGUI 编辑器插件的关系见 [Publish 插件](./publish-plugins.md)。

## 包级图集设置真实属性

`AtlasSettings` 是单个图集项的真实属性对象：

| 属性 | 含义 |
|---|---|
| `name` | 图集名称 |
| `compression` | 是否压缩 |
| `extractAlpha` | 是否提取 alpha |
| `packSettings` | 打包参数对象 |

其中 `packSettings` 由 `PackSettings` 承载，编辑器通过它控制更细的打包行为。

## 默认值

以下默认值来自编辑器 `GlobalPublishSettings.read()` 的真实行为：

| 属性 | 默认值 / 规则 |
|---|---|
| `path` | 空字符串 |
| `branchPath` | 空字符串 |
| `packageCount` | `2` |
| `compressDesc` | `true` |
| `binaryFormat` | `true` |
| `includeHighResolution` | `0` |
| `branchProcessing` | `0` |
| `classNamePrefix` | `UI_` |
| `memberNamePrefix` | `m_` |
| `ignoreNoname` | `false` |
| `codeType` | 空字符串 |
| `allowGenCode` | `true` |
| `atlasSetting.maxSize` | `2048` |
| `atlasSetting.paging` | `true` |
| `atlasSetting.sizeOption` | `pot` |
| `atlasSetting.forceSquare` | `false` |
| `atlasSetting.allowRotation` | `false` |
| `atlasSetting.trimImage` | 项目版本号 `>= 500` 时默认 `true`，否则使用旧默认逻辑 |
| `jpegQuality` | `80` |

## `fileExtension` 的当前实现规则

`fileExtension` 在 OpenFairyGUI 当前实现中不是完整复刻编辑器全部项目类型矩阵，而是基于已落地的发布逻辑生效。当前正式行为如下：

| 场景 | 结果 |
|---|---|
| Unity 项目 | 固定为 `bytes` |
| Cocos Creator 项目，且 `Publish.json` 显式设置了 `fileExtension` | 使用设置值 |
| Cocos Creator 项目，且 `Publish.json` 未显式设置 `fileExtension` | 默认使用 `bin` |
| 其他非 Unity 项目，且 `Publish.json` 显式设置了 `fileExtension` | 使用设置值 |
| 其他非 Unity 项目，且 `Publish.json` 未显式设置 `fileExtension` | 回退为 `fui` |

### CLI 显式目标覆盖

`ofgui publish --project-type layabox` 表示按 Layabox 目标发布，而不只是修改工程类型字段。命令会在读取工程设置后应用以下目标规则：

- 描述文件扩展名使用 `fui`
- atlas 禁止旋转，确保产物可由当前 FairyGUI-Layabox 运行时正确消费

`includeHighResolution`、压缩、atlas 尺寸、分页和裁边等 Layabox 支持的设置继续使用工程配置。未提供 `--project-type` 时，仍遵循上表的工程设置规则。

Unity 与 Cocos Creator 运行时不解压二进制描述文件，因此这两个目标始终输出未压缩数据。若 API 或 CLI 对它们显式请求 `compressed=true` / `--compressed`，发布会直接报错；工程中持久化的 `compressDesc` 不会覆盖该目标约束。Layabox 继续使用工程中的压缩设置。

当前仓库已正式覆盖的非 Unity 二进制发布口径包括：
- Layabox：样例工程使用 `binaryFormat=true` 和 `fileExtension="fui"`，发布结果为 `包名.fui`
- Cocos Creator：未显式设置 `fileExtension` 时默认发布为 `包名.bin`

编辑器文档中其他项目类型的默认扩展名矩阵，目前**不应**直接视为 OpenFairyGUI 已实现行为；若仓库尚未实现对应项目类型发布规则，应从当前实现文档中删除，或明确标注为“未实现”。

## `fileExtension` 的编辑器参考矩阵

下面这张表保留的是 FairyGUI 编辑器侧的项目类型规则，用作后续实现对齐时的参考索引；**它不代表当前 OpenFairyGUI 已全部实现这些项目类型的发布行为**。

| 项目类型 | 结果 |
|---|---|
| Unity | 固定为 `bytes` |
| Cocos2dx / Vision | `binaryFormat=true` 时为 `fui`，否则为 `bytes` |
| Cry / Monogame / Corona | 固定为 `fui` |
| CocosCreator | 未显式设置时默认 `bin` |
| H5 项目 | 未显式设置时默认 `fui` |
| 其他项目 | 未显式设置时默认 `zip` |

## 高分辨率与分支相关属性

| 属性 | 含义 |
|---|---|
| `includeHighResolution` | 位掩码字段，用于表示是否包含 `2x` / `3x` / `4x` 资源 |
| `branchProcessing` | 分支处理模式 |
| `branchPath` | 分支输出路径 |
| `seperatedAtlasForBranch` | 分支 atlas 是否单独输出 |

`includeHighResolution` 可以理解为 `2x`、`3x`、`4x` 资源开关对应的位掩码字段：`@2x=1`、`@3x=2`、`@4x=4`。编辑器的 `include2x`、`include3x`、`include4x` 是分别对应这三个位的布尔访问器。

发布流程只发现并链接工程中已经存在的同路径、同分支、同类型 `@2x` / `@3x` / `@4x` 资源，例如 `icon.png` 对应 `icon@2x.png`。它们会作为独立 `image` / `movieclip` package item 写入，再由基础 item 的 high-resolution 列表引用；发布期不会主动把原始位图缩放或放大生成高分辨率资源。

`branchProcessing` 当前可见语义如下：

| 值 | 编辑器行为 |
|---|---|
| `0` | `主干包含所有分支`，发布结果保留主干与全部分支内容，输出路径使用 `path` |
| `1` | `主干合并活跃分支`，发布结果只保留主干与当前活跃分支合并后的内容；主干输出到 `path`，非主干分支输出到 `branchPath/<branch>`（若 `branchPath` 有值） |

`seperatedAtlasForBranch` 当前可见语义如下：

| 条件 | 编辑器行为 |
|---|---|
| `branchProcessing=0` 且 `seperatedAtlasForBranch=false` | 主干与分支资源可以进入同一组 atlas 页 |
| `branchProcessing=0` 且 `seperatedAtlasForBranch=true` | 主干 atlas 与分支 atlas 分开输出；分支 atlas 文件名带 `_branchName` 后缀，例如 `atlas0_dev.png` |
| `branchProcessing=1` | 发布结果已完成分支合并，`seperatedAtlasForBranch` 不再单独生效 |

## 编辑器写回行为

编辑器在写回 `Publish.json` 时，当前规则包括：

| 项目 | 写回规则 |
|---|---|
| `branchPath` | 仅在有值时写出 |
| `fileExtension` | 仅项目支持自定义扩展名时写出 |
| `includeHighResolution` | 仅大于 `0` 时写出 |
| `branchProcessing` | 仅大于 `0` 时写出 |
| `atlasSetting.maxSize` | 非 `2048` 时写出 |
| `atlasSetting.paging` | 为 `true` 时写出 |
| `atlasSetting.forceSquare` | 为 `true` 时写出 |
| `atlasSetting.allowRotation` | 为 `true` 时写出 |
| `atlasSetting.trimImage` | 为 `true` 时写出 |
| `compressPNG` / `jpegQuality` | 仅项目不支持 atlas 时写出 |

## 工程写回联动边界

组件 XML 往返保留受支持的属性值和有序子节点，不承诺保留源文本的属性排列。属性排列不承载语义；Gear、relation、扩展覆盖及列表条目等子节点仍按各自协议顺序处理。

恢复工程中的图片可省略 `package.xml` 的 `width`、`height`，以免把发布资源推导尺寸当作原工程显式声明；图片重建仍保留可用尺寸。该省略规则不改变普通工程中已声明尺寸的写回。

恢复生成的字体纹理和字形图片在相同包与分支中跟随对应字体，纹理先于字形，同类图片按资源 ID 顺序排列；这不改变资源的 ID、引用或图片内容。

工程根 `.fairy` 文件的 `projectDescription.id / type / version` 统一通过 XML 属性渲染器写出；引号、
尖括号、换行和 `&` 等字符会转义，并在再次读取时还原为原属性值，不会形成额外 XML 属性。

发布设置不改变 `component.xml` 的 authoring 属性语义。工程读写会独立保留组件根属性、根组件
`customProperty` 定义，以及组件引用的 `Button`、`Label`、`ComboBox`、`ProgressBar`、`Slider`、
`ScrollBar` 实例扩展覆盖；对应 XML 协议见 [Project XML 属性协议](./project-xml-attribute-reference.md)。

列表与树节点的布局、渲染顺序、滚动区域、静态条目和树行为属性也按该 XML 协议独立读写；
其中 `renderOrder="arch"` 使用 `apex` 记录顶点子项，树节点通过 `treeView`、`indent` 和
`clickToExpand` 保留树行为。

## 文档边界

| 项目 | 约束 |
|---|---|
| 本文关注点 | 只记录编辑器真实属性、默认值和序列化规则 |
| 不写内容 | 不引入项目内部类型、字段映射或实现细节 |
| 文档边界 | 本页只描述编辑器设置协议本身，不描述具体项目如何消费这些属性 |

包描述中的资源顺序在工程读写后保持。组件实例 `<Button>` 的 controller、page、checked、sound、volume 与 `<Label>` 的 prompt 在读写中保留；未指定 titleColor 表示不覆盖，显式黑色仍作为覆盖写回。

Label 实例目前可写回经过验证的 prompt 属性，包括显式空字符串。包含 restrict、非默认 maxLength/keyboardType/password，或 null prompt 的二进制输入设置，尚无已核验的工程 XML 表达；工程写入会在修改文件前抛出 project_io_error，不静默丢弃。
