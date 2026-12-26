# ADR 0009 · SQLite 只读试用

2026-12-16 · 本地试用，待使用者确认。基于 [N-203 查询执行](0008-n203-query-execution.md) 实现 N-204 结果面板和 N-107 / N-205 大结果浏览。试用期间只修复影响本轮使用的问题，确认后再排新功能。

## 在本机试用

1. 从「应用程序」打开 **Nyala Studio**。安装版默认使用 `~/Library/Application Support/.nyala-studio/`。本机示例库 `Shop.sqlite` 和 `Example.sql` 保留在 `~/Library/Application Support/Nyala Studio SQLite Preview/` 下，那里也保留了[开发版启动脚本](../../scripts/nyala/start-sqlite-preview.sh)使用的独立配置。
2. 在左侧数据库视图右键连接，选 **New Query** 新建绑定该库的标签页。在表或视图上选 **Generate SELECT** 生成 `SELECT * FROM "对象名";`，保留标识符转义，等待手动执行。也可以右键空白处添加 SQLite 文件。通过工具栏打开空白查询后，用 **Change Connection** 选择目标库。
3. 在示例库执行 `SELECT * FROM order_details ORDER BY id DESC LIMIT 128;`。按 **⌘Enter** 运行光标所在语句或选中的单条语句，按 **⇧⌘Enter** 运行整个脚本。用 **Next Page** 看剩余 28 行，用 **Next Result** 切换到脚本的下一组结果。执行中可点 **Cancel Query**。
4. 在普通查询或生成的 SELECT 中按 **⌘S**，选择本地 `.sql` 文件。成功后标签显示文件名。再次按 ⌘S 写回原文件，按 **⇧⌘S** 另存为。取消或写入失败后可继续编辑。
5. 保留已绑定的查询标签并退出。重开同一工作区后，原来连接的库会自动重连，标签按原有顺序和对应关系恢复。核对库名后按 **⌘Enter** 手动执行。若升级前的版本没有记录绑定，请在编辑器右上角用 **Change Connection** 选一次库。退出前主动断开的库保持断开。单独关闭的文件可按 **⌘O** 重开并重新选库。
6. 本地草稿默认关闭。按 **⌘,** 打开设置，搜索 `nyala.query.restoreDrafts` 并勾选。查询正文会以明文保存在本机，可能含有敏感数据。打开同一工作区时，未另存为文件的查询会恢复至最近一次成功写入的内容，之前已绑定的标签也会恢复连接，执行仍需手动触发。
7. 按 **⇧⌘P** 运行 **Nyala: Clear Local SQL Drafts**，确认后清空当前工作区的草稿。打开的查询和已保存的文件保持原样。开启恢复时，再次编辑无文件查询会生成新草稿。关闭该设置会清除当前打开的工作区中的草稿。
8. 单独关闭有修改的标签时，仍可保存、放弃或取消。选择放弃会删除对应草稿。草稿不覆盖已有文件，重要查询请用 **⌘S** 保存。试用反馈请去掉敏感内容。

## 试用大结果

在任一 SQLite 只读查询中按 **⌘Enter** 运行下面的语句。它生成十万行，不需要创建表。

```sql
WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
SELECT x FROM n;
```

- 向下滚动接近末尾时会继续读取，也可以按 **Next Page** 跳到下一批。看行号和标题确认位置。**Generate SELECT** 不附加行数限制，首批最多展示 100 行。已保存或手写的 `LIMIT` 仍按原文执行。
- 按 **Stop Reading** 释放游标，保留已显示的窗口。SQLite 游标可能持有读锁，影响其他连接写入。读完或关闭查询也会释放。游标从创建起最多保留 5 分钟，翻页不会延长有效期。
- 只向前取数，能往回滚动的范围以标题为准。查看已移出的早期行需要手动重新执行，数据可能随之变化。

## 2026-12-26 · 选择和复制结果

单击单元格或拖选矩形，按住 Shift 再单击或按方向键扩选。⌘C 复制，⇧⌘C 带列名复制，也可用结果工具栏的 **Copy** 和 **Copy with Headers**。⌘A 选择当前缓存，Esc 取消。复制只访问当前结果的已缓存单元格，详见[选区和文本规则](../nyala-kickoff/docs/11-result-grid.md#缓存内选择和复制)。如提示选区已被移出缓存，请手动重新执行后选择所需行。

## 每轮交付

安装前后可以用 `scripts/nyala/install-macos.sh --status` 查询版本。分步打包、上一版回退、中断恢复和保留数据卸载见 [ADR 0016](0016-macos-upgrade-recovery.md)。

- 在这台 Apple Silicon Mac 上，每轮试用版开发和验证完成后，使用仓库指定的 Node.js、pnpm 及 Rust 工具链，在已安装依赖的工作树中运行 [`scripts/nyala/install-macos.sh`](../../scripts/nyala/install-macos.sh)。先保存好要保留的 SQL，退出旧版。安装脚本会拒绝替换仍在使用的应用。
- 脚本构建桌面端及 Rust release 引擎，生成本地临时签名的 `Nyala Studio.app`，安装到 `/Applications`。签名仅供本机试用。安装后以独立数据目录执行 [SQLite 桌面冒烟](../../scripts/nyala/smoke-sqlite.ts)，失败时恢复之前的 App，通过后在后台打开常用配置。升级只替换应用程序包。
- 使用一段时间后，由使用者确认是否进入下一轮。Windows、正式开发者签名、公证和对外分发另行跟踪。

## 范围和资源所有权

- 主进程在测试和打开连接时校验 `readOnly: true`。只读会话通过 SQLite 进度回调取消指定查询，其他标签页可以继续读取同一会话上的游标。关闭会话时才中断整个连接。
- 同一标签页再次执行时，立即清除上一轮的 SQL 快照并释放无人使用的结果。仍被面板持有的结果在最后一个使用者释放后回收。
- 编辑器按 [N-206 保存约定](0007-n202-query-editor-context.md)显式读写本地 SQL 文件，数据库连接只在当前查询上下文中有效。所有 SQL 通过 Rust 运行时只读执行。执行超时 30 秒。初始读取最多 200 行，之后沿同一游标继续。
- 工作台原生结果面板跟随查询标签。每个窗口最多保留两个查询的结果状态，[虚拟表格](../nyala-kickoff/docs/11-result-grid.md)为当前结果保留最近至多 4,000 行，按估算值限制在 16 MiB 以内。执行阶段可以取消，取数阶段可以停止。
- 底部默认依次固定 SQL Results 和 Output。结果标题从执行快照取连接名，显示返回行数或缓存行范围。耗时取自 Rust 的 `query.stateChanged` 终态通知或 `query.getState` 校准结果中的 `elapsedMs`。耗时统计到结果句柄就绪。一次脚本的多个结果共用同一耗时，翻页不重新计时，重新执行时清除旧值。
- 桌面版启动时预选运行时日志，不主动展开底部面板。Nyala 通过 `IActionViewItemService` 定制 Output 视图标题的通道选择器。`Show All Logs...` 调用原生 `workbench.action.showOutputChannels`，保留全部内置和扩展通道及各自的命令。运行时日志通道尚未注册时沿用上游选择器。
- 重新执行、关闭查询、运行时换代或淘汰旧结果时释放对应资源。冒烟观察接口只在显式启用测试驱动的窗口中工作。
- 写操作、新驱动和 AI 都留到试用反馈之后评估。验证记录见[测试矩阵](../nyala-kickoff/docs/15-testing-performance.md)。
