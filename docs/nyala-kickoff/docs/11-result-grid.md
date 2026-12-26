# 11 · Query Result Grid 与类型保真

## 核心目标

在 Workbench 原生布局内提供 SQL 结果集 UI：低延迟首屏、受控内存、虚拟行列、稳定选区、可复制导出、数据库类型保真、明确未知总行数/截断状态。先实现只读 Result Grid，再考虑单元格编辑（后续重度能力）。

## PostgreSQL 本机试用范围

[只读预览](../../adr/0010-postgresql-readonly.md)在 Rust 侧按批取数并缓存有上限的结果。工作台按结果句柄翻页，复用现有网格选区和复制。每个查询最多 10,000 行，结果预算 16 MiB，单个二进制值最多 1 MiB。超限时整个查询结果报错，可显式缩小列集或加 `LIMIT` 后手动重跑。大整数和十进制以文本传递，保留小数末尾零，带时区时间戳显示为 UTC。暂不支持的值可显式转成 `text`。

## SQLite 本机试用范围

- [运行时](../../adr/0002-rust-runtime-workspace.md#n-107)只在会话和语句均为只读时保留 SQLite 游标。初始读取上限 200 行，结果面板首批请求 100 行，此后每批请求至多 500 行。运行时可以按字节或单元格数提前结束一批。每个结果同时只取一批。
- 向下滚动接近末尾触发取数。滚动容器只渲染视口附近的行列，固定表头与行号。列按序号定位，行号与辅助技术行索引随缓存移动保留绝对位置。总行数未知时不猜测，读到结尾后才确定。
- 每个窗口最多保留两个查询状态。每个当前结果从头淘汰旧行，最多保留最近 4,000 行，按字符串和对象开销估算的行缓存预算为 16 MiB。这是缓存预算，进程内存还包括 JS 堆、传输、布局和工作台本身。移出的行不写入本地文件，回看需要手动重新运行。
- 停止、取数失败和游标过期时保留已加载的窗口，不自动重放 SQL。读完、停止、重新执行、关闭或淘汰时释放句柄。游标最长有效期 300 秒，取数不续期。到期后即使没有新请求，运行时也会主动清理。未读完的 SQLite 语句可能持有读锁。
- [验证记录](15-testing-performance.md)含宽表和长表实测。跨缓存窗口选择及 SQLite 的完整导出另行交付。
- PostgreSQL 的 Export CSV / Export JSON 显式导出原结果的全部行。网格中可见的行数不限制导出。CSV 对可能触发公式的文本加保护前缀。需区分空字符串、NULL、重名列或保留类型时使用 JSON。详见 [ADR 0011](../../adr/0011-postgresql-tools.md)。

### 缓存内选择和复制

焦点在只读网格内时，方向键移动，Shift 配合方向键或单击扩展矩形区域。也可用鼠标拖选。Esc 取消，Ctrl/Cmd+A 仅选择当前缓存的全部行列。选区只保存起点和活动单元格的绝对行号与列位置。虚拟滚动、调整大小和同一结果追加行都保留选区。切换查询或结果时清除。淘汰选区中的任一行时清空整个选区并提示，缺少任何单元格时拒绝写入剪贴板。

Ctrl/Cmd+C 或 Copy 复制单格原文或 TSV。Ctrl/Cmd+Shift+C 或 Copy with Headers 在首行加上对应列名。范围按行列顺序输出，列按 ordinal 取值，重名照录。TSV 字段含制表符、回车、换行或双引号时用双引号包裹，内部双引号写两次。行间用 LF 分隔。NULL 显示为 `NULL`，空串为空，整数和精确小数使用原文本，二进制仅复制网格中的摘要。只通过 Workbench 剪贴板服务写入，不取新页、不执行 SQL、不记录复制内容。保留公式前缀，粘贴不可信结果至电子表格时请指定纯文本。

## 结构

```text
Query Execution -> ResultHandle -> PageCache -> RowModel -> VirtualViewport -> CellRenderer
                                                -> SelectionModel -> Copy/Export
```

### 部件

| 部件 | 职责 | 禁忌 |
|---|---|---|
| ResultHandle | Server/Runtime 游标与 TTL | 不内嵌百万行 |
| PageCache | LRU，限制 Byte/Rows，取消预取 | 无限缓存 |
| ColumnModel | name/index/nativeType/precision | 丢重名列 |
| Viewport | 虚拟滚动、ResizeObserver | 长列表全 DOM |
| SelectionModel | Cell/Range/Row，稳定列 ID | 依赖当前滚动 DOM |
| CellRenderer | Tagged values、多行预览 | 用 `JSON.stringify` 随意展示所有类型 |
| Exporter | 受控流式导出、编码、引号 | 先加载全部行 |

## Result 总行数与分页

有些数据库/语句无法在执行开始时给出总行数，UI 使用 `knownRowCount?` 和 `hasMore`；Result Page Cursor 不透明，过期后允许用户重新执行（只读查询可由用户确认）而非偷偷重放。不要把 `LIMIT/OFFSET` 改写作为所有 SQL 的通用分页机制。

## 大结果策略

建议初期限制：首屏最多 200 行/请求、单页字节限制、并发 Fetch 上限、缓存 Byte 预算和 Result TTL。所有数值是**待基准校准的默认候选值**。核心验收：100k 行数据集不会导致 100k 个 DOM 行，结果内存随窗口/缓存上限受控。

## 数据类型

- NULL 单独渲染 `NULL`（不是空字符串）。
- Decimal/BigInt 使用文本承载精度；默认不经过 JS Number。
- Timestamp/Timestamptz 区别处理时区；按源 DB 语义展示原值与规范化值。
- Bytes 大于阈值展示 `[BLOB size]`，需要授权后 Chunk 读取。
- JSON 长文本独立 Preview；Markdown 或 HTML 内容当做纯文本处理，防止 Renderer 注入。
- 同名 Column 以 ordinal 编号标识，Selection/Export 不依赖 columnName 唯一。

## 操作规范

- Ctrl/Cmd+C 复制当前 Selection，可选择 TSV、CSV、带 Header；注意 CSV formula injection 风险。
- 导出默认只导出可见/已载入行或显式选择“完整结果”，二者 UI 文案必须不同。
- 完整导出必须 Server/Runtime 流式执行并重新校验 Query/Export 权限及资源限额。
- 编辑网格后续需严格检测主键/唯一键、乐观并发和事务回滚；首版禁用编辑操作。

## 性能/可用性指标（建议目标）

- 目标设备 10 万行 × 20 列 / 宽表 100k × 100 列可保持可操作；不保证全部在内存内。
- 滚动接近 60 FPS 作为体验目标（需在目标 OS/CPU 上测试）。
- 主线程 Long Task、GC、Renderer RSS、Sidecar RSS、首屏延迟均采样。
- 结果切换、窗口 resize、多显示器 DPI、键盘选区、无障碍回归。

## 测试数据集

`500 rows`, `10k×20`, `100k×20`, `100k×100` 的合成表；专门增加 NULL、重复列名、长字符串、Emoji、Decimal、BigInt、Binary、JSON、Timestamp。`100k×100` 只作为压力场景，不要求内存同时加载 1000 万 Cell。
