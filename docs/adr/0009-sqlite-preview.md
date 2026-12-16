# ADR 0009 · SQLite 只读试用

2026-12-16 · 本地试用，待使用者确认。基于 [N-203 查询执行](0008-n203-query-execution.md) 实现 N-204 的首版结果面板。试用期间只修复影响本轮使用的问题，确认后再排新功能。

## 在本机试用

1. 在已构建客户端、Electron 和 Rust debug runtime 的 macOS 工作树中运行[启动脚本](../../scripts/nyala/start-sqlite-preview.command)。独立配置保存在 `~/Library/Application Support/Nyala Studio SQLite Preview/`。本机已准备好示例库 `Shop.sqlite` 和示例文件 `Example.sql`，脚本不会创建或覆盖数据库。
2. 在左侧数据库视图展开连接。也可以点 **+** 选择自己的 SQLite 文件。点 **New Query**，在编辑器右上角的 **Change Connection** 选择目标库。重连后请重新确认查询绑定。
3. 在示例库执行 `SELECT * FROM order_details ORDER BY id DESC LIMIT 128;`。按 **⌘Enter** 运行光标所在语句或选中的单条语句，按 **⇧⌘Enter** 运行整个脚本。用 **Next Page** 看剩余 28 行，用 **Next Result** 切换到脚本的下一组结果。执行中可点 **Cancel Query**。
4. **查询标签暂不保存 SQL 正文。** 关闭或重载前请把要保留的 SQL 另存到普通文件。试用时重点观察连接目标是否明确、结果能否看清、取消后能否继续查。遇到异常请记下操作、预期和实际表现，分享前去掉敏感信息。

## 范围和资源所有权

- 编辑器只持有内存文档和绑定。所有 SQL 通过既有 Rust 运行时只读执行，超时 30 秒，取数上限 200 行。大表请加 `LIMIT`。
- 工作台原生结果面板跟随查询标签。每个窗口最多保留两个查询的结果状态，每个查询只保留当前页，每页最多 100 行，只能向前翻。翻页沿用结果句柄。取消以运行时回报为准。
- 重新执行、关闭查询、运行时换代或淘汰旧结果时释放对应资源。冒烟观察接口只在显式启用测试驱动的窗口中工作。
- 完整流式读取、虚拟化网格、草稿恢复、写操作、新驱动和 AI 都留到试用反馈之后评估。验证记录见[测试矩阵](../nyala-kickoff/docs/15-testing-performance.md)。
