# ADR 0013 · MySQL 补全、静态执行计划与结果导出

2026-12-26 · P4.1 / N-401 本机预览扩展。沿用 [MySQL 只读边界](0012-mysql-readonly.md)与[查询工具生命周期](0011-postgresql-tools.md)。仅扩展现有工作台、协议与 Rust 运行时。

## 标签绑定与补全

仅向当前 MySQL 标签的有效会话请求目录。未限定库名时使用连接的数据库，显式限定时在该库内查找。支持表、视图、普通 FROM 和 JOIN 来源及别名的字段。每段标识符用反引号包裹，名字中的反引号加倍。关键词可以离线使用。补全复用现有分页、缓存上限和取消机制，切换连接、目录刷新或模型变化后丢弃失效响应。完整语义解析与嵌套作用域推断不在本轮范围内。

## 协议与只读授权

[RPC 1.4](../../nyala/rpc/README.md) 新增可选的 `mysql.tools`。MySQL 计划还需 `query.explain`，导出还需 `result.export`。单独协商 `mysql` 仍支持元数据补全和原有只读流程。客户端和服务端各自按驱动检查，服务端以会话身份为准。旧版 1.3 即使已有 PostgreSQL 计划和导出，也不能隐式开启 MySQL 的这两项能力。沿用既有请求、错误、取消和释放契约，无新命令或路径字段。

用户用 **Nyala: Explain Query** 查看选区或光标所在的单条查询。Rust 验证原始只读 SQL 后，在原连接上固定会话变量 `explain_json_format_version=1` 并使用 `EXPLAIN FORMAT=JSON`。不修改全局设置，不接受用户输入的 EXPLAIN、ANALYZE、写语句或批量脚本。见 [MySQL 8.4 EXPLAIN 文档](https://dev.mysql.com/doc/refman/8.4/en/explain.html)。

计划限 1 MiB。工作台将 query_block、嵌套访问、表、索引、预计行数和成本作为纯文本渲染。遇到结构不兼容或超出树预算时显示有界的原文。无运行时间或实际行数。计划结果禁止导出。

## 完整结果导出

只接受原会话、代际、执行、结果匹配的完成态句柄，不补跑 SQL。CSV 保护公式前缀，JSON 保留精确数值、重复列名与类型。最多 10,000 行、16 MiB 原始结果。独立游标每段最多 256 KiB，不受 4,000 行网格缓存影响。工作台逐段写本机临时文件，按 [ADR 0011](0011-postgresql-tools.md) 的文件预算、取消与无覆盖策略发布。断线、切换、过期或失败时清理未完成文件。

## 验收

见[真库与桌面测试矩阵](../nyala-kickoff/docs/15-testing-performance.md#mysql-只读预览验收)。使用隔离的 MySQL 8.4 和 PostgreSQL 17，复测 SQLite。没有新增写权限或要求迁移原连接。
