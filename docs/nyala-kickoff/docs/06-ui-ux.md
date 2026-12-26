# 06 · SQL-first UI/UX 规格

## 信息架构

```text
Title Bar: Product · Workspace/Connection Quick Picker
Activity Bar: Connections | Explorer | Extensions
Side Bar: Profile Groups > Connection > Catalog/Schema > Tables/Views > Columns/Indexes
Editor Area: Query Tab / SQL file / Table Detail / Explain Compare
Bottom Panel: SQL Results | Output
Secondary Side Bar: Inspector / Agent (按需)
Status Bar: Active Profile/DB/Schema · READ ONLY · Query State · Elapsed
```

左侧活动栏沿用 VS Code 原生图标和右键菜单，默认依次固定数据库连接、资源管理器、扩展。首次启动打开数据库连接。搜索、源代码管理、运行和调试保留命令与快捷键，可手动固定。升级时只迁移旧版默认顺序，保留已自定义的顺序和窗口单独设置。切换数据库或查询标签不会更改固定项。

左下角默认只显示管理齿轮。右键单击齿轮并勾选 `Accounts` 可恢复账户入口。新配置和升级时尚未选择过账户显示方式的配置默认隐藏该入口，已有显示偏好继续生效。

连接树右键菜单使用 Code OSS 原生菜单服务。空白处可以添加连接，连接行可以连接、断开、刷新、新建查询或复制名称与路径。表和视图可以生成 SELECT，索引和列可复制名称。所有操作都以右键指向的行所属连接为准。生成语句不触发执行。

目录超过 1,000 个对象时，展开 Tables、Views 或 Indexes 分别读取该组首页。用鼠标或 Enter 激活末尾的 Load More… 继续读取。请求失败后可用 Retry Loading Objects 重试，已读对象仍可操作。刷新后从首页开始。

连接树按本机工作区自动记住展开的连接、分组和表或视图，以及选中行和滚动位置。重开工作台时自动重连上次保持连接的数据库，目录可用后恢复仍存在的节点。主动断开的库保持断开，可单击库名或右键选择 Connect。手动收起的分组保持收起。搜索和筛选条件不保存。

### PostgreSQL 只读预览

用命令面板的 `Nyala: Add PostgreSQL Connection` 或连接树右键菜单开始，逐项填写主机、端口、数据库、只读用户名、TLS 模式与密码。默认校验证书与主机名。本机测试可用 `127.0.0.1` 或 `::1` 并显式选择 `disable`。认证失败后按相同端点、用户与 TLS 模式重新添加，即可更新凭据。不要把密码填入主机名或 SQL。

连接下先展开模式，再选择 Tables、Views 或 Indexes。右键表或视图使用 Generate SELECT，核对标签的连接名与带模式名的 SQL 后按 ⌘Enter。每次只执行一个只读查询。连接丢失时需手动 Connect，再在原标签用 Change Connection 选回数据库。

在查询中输入 `FROM public.` 或 `SELECT e.`（后接 `FROM analytics.events AS e`），从建议列表选择表或字段。也可用编辑器的 Trigger Suggest 手动唤起。建议跟随当前标签，未连接时仅提供关键词。

选中一条只读查询或将光标放在其中，点击编辑器标题栏的树形图标或运行 `Nyala: Explain Query`。SQL Results 面板显示估算计划，展开节点查看成本、行数和条件。要获取数据，请另外执行查询。

普通查询完成后，核对结果栏连接名，选择 `Export CSV` 或 `Export JSON`，指定扩展名与所选格式一致的新本地文件。导出包含原结果的全部行，即使只看过第一页。命令面板也提供 `Nyala: Export Result as CSV` 和 `Nyala: Export Result as JSON`。现有文件不覆盖。导出可能包含敏感数据，请自行确认保存位置和访问权限。

### MySQL 只读预览

1. 从连接树右键菜单选择 Add MySQL Connection，或在命令面板运行 `Nyala: Add MySQL Connection`。依次输入主机、端口（默认 3306）、数据库、用户名、TLS 选项和密码。使用只读账户，通常保留 verify-full。
2. 展开 MySQL 连接和目标数据库，浏览表、视图、索引和列。仅显示当前账号可见的非系统目录。对象可见未必代表拥有读取全部字段的权限。
3. 右键表或视图选择 Generate SELECT。核对标签连接与反引号中的库名、表名，按 ⌘Enter 手动执行。也可选中一条只读查询执行。可翻页、选择和复制结果。
4. 在 `FROM` 后输入表名前缀，也可输入库名和点号。对于 `SELECT o. FROM orders AS o`，将光标放在点号之后，使用 Trigger Suggest 选择字段。检查补全后的库、表和列名分别用反引号引用。
5. 选中一条只读查询，或将光标放在查询中，运行 `Nyala: Explain Query`。在 SQL Results 展开 query_block，查看访问方式、索引、预估行数和成本。计划不提供导出按钮。
6. 执行查询后，在结果栏选择 `Export CSV` 或 `Export JSON`。保存至新的本地文件，应用会分段写出这次查询已保留的所有行。不要把敏感数据保存到不受信的目录。
7. 查询过程中用 Cancel Query 请求取消。连接丢失时手动连接并重新绑定查询标签。不会自动重放上一条 SQL。

未看到入口时检查内置扩展 MySQL for Nyala Studio 和运行时版本。仅在本机测试库使用数字环回地址并显式关闭 TLS。更多限制见 [ADR 0012](../../adr/0012-mysql-readonly.md) 和 [ADR 0013](../../adr/0013-mysql-query-tools.md)。

## 空状态

- 初次启动：主要 CTA 为 `Create Connection`、`Open SQLite File`、`Open SQL File`；展示最近连接但不得暴露凭证。
- 无连接：Editor 仍可离线写 SQL，执行按钮提示选择连接。
- 连接失败：错误类型明确（DNS、Auth、TLS、Timeout、Database Not Found），允许重试，不无限 Spinner。
- 无权限元数据：显示 Partial Access 与错误，不把全部对象显示为空。

## Query Editor

- 新建查询按窗口编号为 `Query 1`、`Query 2`。从表或视图生成 SELECT 时，标签显示对象名，重名时追加 ` (2)`、` (3)`。此操作不占用普通查询编号。关闭标签、编辑 SQL、切换连接均保留其他标签的名称。
- ⌘S 首次保存为本地 `.sql` 文件，后续写回原文件。⇧⌘S 另存为。写入成功后分屏同步文件名和修改标记。取消或失败仍可继续编辑。关闭有修改的标签或退出时可保存、放弃或取消。
- 顶部环境区：连接名称 + 环境标签 + 数据库 + Schema + 可写状态；运行期间固定此次执行的目标。
- 执行键：选中 SQL 优先；未选中识别当前 Statement；显式 `Run File/Script` 为另一个入口。
- 默认重载后未关联文件的查询只恢复空白标签。在原生设置勾选 `nyala.query.restoreDrafts` 可按工作区以明文保留未存为文件的查询。恢复的草稿带有未保存标记。工作区会恢复仍打开的标签和原库的绑定。原库不可用时显示未连接，不会改用其他库。所有查询都要手动执行。用 ⌘O 重开已保存的 `.sql` 文件。
- 通过命令面板运行 `Nyala: Clear Local SQL Drafts`，确认后删除当前工作区草稿，保留打开的正文。清空后若没有再次编辑，退出时仍会提示保存修改。
- 编辑器状态 `unbound/ready/running/cancel-requested/error/closed`，与执行任务终态分别维护。
- 查询错误对应行/列与错误区间（后端若没有精确区间，不伪造高亮范围）。

### 只读事务

在已绑定的只读查询标签中，使用编辑器标题菜单或命令面板的 **Nyala: Begin Transaction**。状态区显示所有者和连接，使用同一会话的其他查询标签暂停执行。切换到其他连接上的标签不影响事务。只有原标签可使用 **Nyala: Commit Transaction** 或 **Nyala: Rollback Transaction**。事务内的查询执行失败时只保留回滚。

读取中断时，先从连接树重新连接，再用 **Nyala: Change Query Connection** 选择新会话。若提示提交或回滚结果未知，先核实数据库状态，使用 **Nyala: Acknowledge Transaction Outcome** 确认已知悉，再重连并重新绑定。确认提示不会重发请求。详见 [ADR 0014](../../adr/0014-transaction-ownership.md)。

### 查询历史

- 使用查询编辑器标题栏的历史按钮或 **Nyala: Query History**。首次打开显示关闭状态。回车可配置保存范围。已开启时，可按连接名、驱动、日期、状态、指纹或脱敏 SQL 搜索。使用星标收藏、筛选，使用删除按钮移除单条记录。回车仅查看详情，查询不会重跑。
- **Nyala: Query History Privacy** 提供 Off、Metadata Only 和 Redacted SQL。选择后先确认隐私提示。降级到 Metadata Only 会移除旧 SQL 结构与指纹。关闭会清空当前工作区历史。
- **Nyala: Clear Query History** 清空当前工作区的历史及收藏，保留记录模式。取消确认不会改变记录。存储范围及上限见 [ADR 0015](../../adr/0015-query-history.md)。

## Results

- 底部面板默认只固定 `SQL Results` 和 `Output`，前者排第一。用户可通过原生右键菜单恢复其他面板。升级保留手动调整的顺序和窗口布局。
- 桌面版 `Output` 每次启动或重载默认选择 `Nyala Runtime`。下拉菜单只列出 `Nyala Runtime` 和 `Show All Logs...`。后者打开原生通道列表，选中后显示对应日志及通道名。按 Esc 取消保留原通道。
- 焦点在结果网格内时，单击或用方向键选择单元格，拖动或按住 Shift 配合单击、方向键扩选。Esc 清空选区，Ctrl/Cmd+A 仅选择当前缓存。工具栏提供 Copy 和 Copy with Headers。切换结果或选区移出缓存会清除选区，缓存淘汰时显示提醒。
- SQLite 试用版的结果标题显示执行时的连接名、返回行数和本次执行耗时，例如 `Shop.sqlite · 7 rows · 12 ms`。分页时显示缓存行范围，运行时未提供耗时则省略该项。
- [只读虚拟表格](11-result-grid.md)保留表头和绝对行号。向下滚动接近末尾时自动加载，也可按 `Next Page`。`Stop Reading` 停止读取并保留当前内容，标题提示 `Reading stopped`。缓存淘汰过早期行且读完后显示 `End`。
- 一次执行可能有多个 ResultSet，按执行 ID/Result ID 组织；Result Header 显示 row count known/unknown、affected rows、duration、truncated。
- 固定结果（Pinned）需要显式可用容量、磁盘/内存策略；普通结果可 LRU 释放。
- 类型展示：NULL 与空字符串视觉区分；DECIMAL/BigInt 不丢精度；时间展示时区；BLOB 不默认直接渲染。
- `Copy cell`, `Copy rows`, `Export` 需注明数据来源，导出大量敏感数据时确认权限。

## 视觉质量原则

1. 风格继承 VS Code：对比度/密度/字体/边距一致，避免突然进入独立 SPA 式页面。
2. 信息层级优先：主要操作可发现，次要操作在上下文菜单；警示状态不只靠颜色。
3. 默认内容优先：编辑器及结果表格占主要空间，Agent 不强占宽度。
4. 完全键盘可用：焦点顺序、Context Menu、可访问标签和 Esc 行为明确。
5. 动画克制、无无意义的大面积背景；支持窄窗口与多显示器不同 DPI。

## UI 设计系统

- 默认沿用 Code OSS 内置的 `Light 2026`。用户选择的主题优先，系统配色与高对比度设置继续由工作台处理。颜色优先 `--vscode-*`，自有色由主题 Token 派生。
- 间距单位建议 4px 基线；密度可设置 compact/comfortable，但 MVP 固定一种。
- Icon 优先 Codicon，SQL 领域自有 SVG 经过统一尺寸规范；不要混多套不一致的 icon 库。
- Tree 的 hover、selected、focused、expanded、error 四类状态都需定义。
- 横向表格可滚动，用户列宽保留；Grid 支持屏幕阅读器辅助输出（大型数据与辅助表格分离）。

## 6 个关键交互测试

1. 只用键盘创建连接→新 Query→运行。
2. 分屏两个编辑器：A/B 不同 Profile，执行互不串库。
3. 结果 Grid 1 万行/100 列可滚动，主线程不卡长任务。
4. 用户正在事务中切换 Tab，仍清楚知道目标 Session。
5. Window Reload 后 Draft 恢复、Query 不自动重跑。
6. 高 DPI、macOS 缩放、Windows 多屏幕都不截断工具栏。

## 不做的 UI

不额外开发自定义全局 TabBar/Docking/Command Palette，不复制原 Sidebar 核心源码，不为 SQL 专用页面引入 React Router。局部复杂 Webview 可考虑其他框架，但不得重新封装整个 Workbench。

## v1.1 产品交互决策：SQL-first + Task-first（规划）

Nyala 保持 **SQL Workspace** 作为默认专业界面；额外的 **Agent Workspace** 是面向有界任务的工作区，不把全部 SQL 结果强行嵌入聊天流。

- SQL Workspace：Connections、SQL Editor、多结果 Tab、Explain/History、Keyboard/Theme，用户保留直接控制权。
- Agent Workspace：Task List + Timeline + Artifacts + Approval + Follow-up；任务可以从当前 SQL 选区、Schema Tree、Result、Plan 发起。
- Artifact 必须是一等 IDE 对象：SQL Proposal → EditorInput；Explain → Plan Viewer；Result → Grid；Change → Diff/Approval，不只保留 Markdown 消息。
- 模式共享 Query Context 与任务持久化身份，默认不共享原始数据库凭证、全表数据或隐藏的生产执行权限。

目标交互和验收请见 [28](28-agent-workspace.md)、[31](31-sql-workspace-product.md)。本节为设计，不是当前 UI 已实现功能的描述。
