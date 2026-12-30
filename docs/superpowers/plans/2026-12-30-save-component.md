# 单组件保存实施计划

**目标：** 同一会话修改 A 和 B 后，仅保存 B；磁盘 A 不变，内存 A 仍待保存。保留 saveSession 全量语义。
**架构：** 独立 saveComponent({ sessionId, expectedRevision, selector: { packageId, componentResourceId } })。仅限原始上锁、完整读取且无损的工程，首版只处理无分支、相互独立的普通文本修改。不接受重定向，不降级为全量保存。

**Stack:** TypeScript, Core project-io/UAM, Backend, Node, MCP, AVA.

## 1. 独立基础模块（并行）
- [ ] 在 packages/core/src/io/component-xml-writer.ts 提取纯 serializeComponentXml，经 project-io 导出；对照原写入器逐字节验证，保留错误检查。
- [ ] 在 packages/backend/src/services/component-save-ledger.ts 跟踪待保存标识和已核对版本；混合操作或不确定性持续阻止选择性保存。验证反序、重复、失败、回改和多组件批次。
- [ ] 在 Backend node.ts、node-session-lock.ts 实现可选单文件条件替换能力；测试锁归属、路径逃逸、链接、旧字节、暂存失败和无关文件身份。不能交换工程目录。

## 2. 会话集成
- [ ] 在 Backend runtime-service、authoring-service 和 persistence-service 接入导入原始字节、成功事务记账及原有会话队列。仅允许唯一且已拥有的路径，核对描述文件、锁、原始与规范 XML、候选回读；不能证明一致就拒绝。全量保存后无可靠基线则要求重新打开。
- [ ] 在 unity-save-component.integration.test.ts 先复现缺口。验证 (2,0,true) 保存 B 后仍为 (2,0,true)，重复无写，保存 A 后为 (2,2,false)。核对全部磁盘字节、独立回读、缓存、事件、并发关闭、失败重试和陈旧版本。

## 3. 公开契约与复核
- [ ] Backend 能力版本 16，独立方法、错误和结果；MCP 明确授权，不绕过旧策略。更新中英文说明，不修改 Skill。执行 pnpm contracts:generate 和 pnpm contracts:check。
- [ ] 每项用 pnpm exec ava --no-cache --serial 加目标测试路径先红后绿，单独提交和独立审查。执行 pnpm typecheck、pnpm lint:ci 与离线回归。仅在审查后登记 Unity/native project.save 的实证轴，不借用其他环境。
