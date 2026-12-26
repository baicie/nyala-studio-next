# ADR 0010 · PostgreSQL 只读预览

2026-12-26 · N-301、N-302 只读部分、N-305 桌面回归。保留 [SQLite 试用](0009-sqlite-preview.md) 和 [工作台桥接](0006-p2-workbench-runtime-bridge.md)。

## 入口和归属

内置声明式扩展 `nyala.postgresql` 由桌面包分发。用户可在扩展侧栏启用或禁用它。扩展不运行脚本，不读取凭据，也不访问网络。Workbench 在扩展启用且窗口运行时协商成功后提供连接入口。Rust 运行时拥有 PostgreSQL 客户端、会话、元数据、执行、取消和结果。连接树按配置、模式、对象类型、原始名称区分对象，生成查询时分别引用模式与对象。连接断开或工作区恢复均不自动重放 SQL。

## 身份、凭据和传输

普通配置只保存连接标识及非敏感端点字段。密码通过掩码输入，使用 Workbench 的 Secret Storage 服务，按配置标识关联并复核端点。用户输入和受控连接请求只在传递时临时接触该值，禁止放入 Renderer 常驻模型、命令参数历史、日志、错误、连接树或冒烟接口。凭据服务不可用时不得将密码回退写入普通配置。测试配置使用内存密钥存储。

默认 `verify-full`，要求可信证书与主机名校验，连接失败不自动降级。仅数字环回地址 `127.0.0.1`、`::1` 可显式选择 `disable`，限本机测试。参见 [PostgreSQL 17 TLS 校验](https://www.postgresql.org/docs/17/libpq-ssl.html)。

## 兼容与执行边界

[RPC 1.1](../../nyala/rpc/README.md) 增加可选的 `postgresql` 特性。新驱动请求和模式节点仅用于协商成功的会话，旧版 SQLite 请求、响应及既有会话标识语义保持不变。客户端不能指定任意连接串或客户端文件。建连单独限流，不占用帧处理循环。

预览仅支持显式只读连接，使用权限最小的只读角色。每次用户查询限一条，系统控制事务和超时，禁止自行切换读写或拼接控制语句。只读事务的约束参见 [PostgreSQL 17 SET TRANSACTION](https://www.postgresql.org/docs/17/sql-set-transaction.html)。数据库管理员仍须限制角色可执行的函数及外部副作用。按 PostgreSQL 的[词法规则](https://www.postgresql.org/docs/17/sql-syntax-lexical.html)处理美元引号、转义串和嵌套注释。无法确认范围时不发送 SQL。结果受运行时预算限制，不静默截断或自动重跑。补全、计划及完整导出的边界见 [ADR 0011](0011-postgresql-tools.md)。写事务另行交付。

## 实现与验收

- `tokio-postgres` 和 `postgres-native-tls` 只链接进 Rust 运行时。每次建连显式传入结构化字段，禁用连接串、密码文件和客户端命令。开发与安装版共用一套协议。握手限制为 5 秒，至多 4 个并行尝试。
- 目录按当前角色的模式 USAGE 和关系 SELECT 权限过滤。树以“Filtered by permissions”提示可见范围。没有可见模式或对象时显示说明，不列出无权访问的对象名。重新连接替换目录缓存。
- 输入上限 256 KiB、2,048 个非空白词元，解析递归限制为 32。使用 `sqlparser` 过滤写入、锁、SELECT INTO、事务控制、修改型 CTE 及未开放的函数。允许常用查询、聚合及部分内置函数。PostgreSQL 端另用扩展查询协议和只读事务，建立快照后才执行用户语句。结束后回滚，超时与主动取消分开报告。服务端权限是必要边界，函数名白名单不能证明视图、函数重载或自定义类型没有外部副作用。
- 按批读取 portal，结果最多 10,000 行、16 MiB，单个二进制值最多 1 MiB。超限明确失败。使用 `LIMIT`、减少列数或显式转为 `text` 后手动重新执行。执行中断线时标记结果未知，清除失效的会话及绑定，等待用户自行重连和重新选库。
- [桌面操作](../nyala-kickoff/docs/06-ui-ux.md#postgresql-只读预览)和[真库测试](../nyala-kickoff/docs/15-testing-performance.md#postgresql-只读预览验收)覆盖 PostgreSQL 17 和 SQLite 兼容路径。其他服务器版本及平台需分别验证。
