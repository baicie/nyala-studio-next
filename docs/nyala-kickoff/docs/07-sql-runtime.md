# 07 · Rust SQL Runtime 核心设计

## P9 单项结构变更

[ADR 0027](../../adr/0027-schema-designer.md) 补充独立的 `schema.change`。Rust 生成单条 DDL，预览不执行。确认后重新生成并核对，拒绝与现有事务混用。SQLite 与 PostgreSQL 由运行时独立结束事务，MySQL 按隐式提交处理。提交回执不确定时禁止自动重试。

## P8 独立写事务

[ADR 0026](../../adr/0026-transactional-writes.md) 规定 RPC 1.7 的写权限、会话所有权、语法边界、冲突和清理。以下只读规则仍适用于原有普通执行、表页加载、脚本和分析。创建连接只能传 readOnly 为 true。只有 write.begin 可开启一笔写事务，write.apply 与 write.savepoint 必须传同一所有者和事务标识，提交还需独立确认。

## 目标与非目标

**目标**：提供类型正确、状态可追踪、可取消/超时、结果分页/流式、凭证安全、数据库差异显式的单机 SQL Runtime。**非目标**：自造数据库服务器、ORM、云端多租户查询网关。

## PostgreSQL 首轮实现

[ADR 0010](../../adr/0010-postgresql-readonly.md) 对应 `nyala-runtime/src/postgres`。建连在独立线程执行，每个进程最多四个并发尝试，单次网络握手限时 5 秒。成功后将客户端交给会话工作线程。非手动模式下用户查询使用单独的只读事务，扩展协议绑定无参数语句，分批读取 portal，结束后回滚。取消请求送达后等待服务端确认和回滚。网络中断按 `unknown` 终止，旧句柄不可重用。

启用 [PostgreSQL 查询工具](../../adr/0011-postgresql-tools.md) 后，计划与查询共用只读校验及会话工作线程。导出在完成态结果上独立编码，按句柄校验会话与游标，无文件系统访问，也不会重跑查询。

## MySQL 只读驱动

[ADR 0012](../../adr/0012-mysql-readonly.md) 对应 `nyala-runtime/src/mysql`。两种网络驱动共用异步准入、会话工作线程、带作用域的目录游标及只读语法检查框架。驱动分别处理认证、方言、元数据、取消和类型解码。MySQL 使用只读事务与二进制预处理协议，取消控制连接不得执行用户 SQL。

[MySQL 查询工具](../../adr/0013-mysql-query-tools.md)在同一工作线程检查原始只读 SQL 并请求静态 JSON 计划。预处理阶段没有计划列描述，执行后校验单行单列文本及 1 MiB 预算。普通结果沿用留存数据和独立游标导出，计划不可导出。

## Rust crate 规划（按垂直切片逐渐拆）

- `nyala-protocol`：RPC envelope/version/error/serializable domain DTO。
- `nyala-runtime`：stdio Framing、Connection/Result registry、Cancellation、资源限制、Audit hooks、Supervisor handshake。
- `nyala-core`：连接、执行、Result、Transaction 的领域服务，不依赖 Electron/Tauri。
- `nyala-driver-sqlite`：推荐 SQLite 最先跑通完整闭环（原生 SQLite 库/`rusqlite` 等经评估选型）。
- `nyala-driver-postgres`：Tokio 兼容异步 PostgreSQL 驱动，支持 Schema、TLS、Cancel。
- `nyala-driver-mysql`：MySQL 驱动和取消/事务差异；后续迭代。
- `nyala-secrets`：系统凭证存储适配与会话凭证访问权限。

MVP 可从一个 `nyala-runtime` crate + 按模块分文件开始。不要为了理想目录做过度模块化。

## 领域对象与 ID

| 类型 | 内容 | 所属与存活期 |
|---|---|---|
| `ConnectionProfile` | id、displayName、driver、host/path、选项、secretRef（不含密码） | 用户 Profile 持久化 |
| `ConnectionSession` | id、generation、capabilities、state、poolRef | Runtime；断线可重建 |
| `EditorQueryContext` | queryId、profileId、defaultDb、schema、readonlyFlag | Workbench 草稿 |
| `QueryExecution` | id、sessionId/generation、sqlFingerprint、state、timestamps | 单次执行 |
| `ResultHandle` | id、executionId、schema、rowCountEstimate、expiry | Runtime 内存/磁盘句柄 |
| `TransactionContext` | id、sessionId、physicalConnectionId、state | 固定物理连接，显式释放 |

**禁止**用一个全局 `activeConnection` 驱动所有查询；RPC 必须带明确 Session/Execution 身份，特别是在多个 Tab 或断线恢复场景。

## 执行状态机

```text
Created -> Queued -> Running -> Streaming -> Completed
                       |         |
                       +--> Failed
                       +--> CancelRequested -> Cancelled | Completed | Failed | Unknown
                       +--> Interrupted/Unknown (connection lost/crash)
```

- `CancelRequested` 是用户意图，不等于 `Cancelled`；只有 driver 确认或连接终止后根据证据变更状态。
- `Unknown` 是必要终态：例如网络失联后无法确认提交是否落库。禁止谎称失败/回滚已完成。
- 每次状态通知带单调递增 `sequence` 防止乱序 UI。
- `releaseResult` 幂等；结果句柄带 generation/lease，过期后返回 `RESULT_EXPIRED`。

## 驱动接口（概念，需按 Rust trait object / async trait 设计验证）

```rust
pub struct DriverCapabilities {
    pub cancel: CancelCapability,
    pub metadata: MetadataCapabilities,
    pub server_cursor: bool,
    pub explain: ExplainCapability,
    pub supports_transactions: bool,
    pub readonly_enforced: bool,
}

pub trait DatabaseDriver: Send + Sync {
    fn kind(&self) -> DriverKind;
    fn capabilities(&self, server_version: &str) -> DriverCapabilities;
    // connect/execute/cursor/metadata/tx 放在细分 async traits 中
}
```

- 不是所有 Driver 都能精准取消、分页、原生解释 Explain。
- Capabilities 由已连接服务端版本/用户权限/驱动行为共同决定，不只是 `driverKind`。
- 每种 Driver 应覆盖参数占位符/Identifier Quoting、事务、结果类型、错误码映射。

## 查询执行语义

- `ExecuteMode`：`Statement` / `Selection` / `Script`；由编辑器确立 SQL 字节范围与脚本模式，不把任意分号字符串 Split 当作完整 parser。
- 首次 MVP 可只实现 `Statement`，脚本多结果与分隔符特性后续明确支持。
- 超时区分 QueueTimeout / DriverConnectTimeout / QueryTimeout / FetchTimeout。
- 限额：`maxInitialRows`、`maxResultMemoryBytes`、`maxConcurrentExecutions`、`resultTtlSecs`、`maxExportBytes`；默认值由设置集中管理，需压测校准。
- 大结果集采用驱动流读取或原生游标/受控 spool，再通过 `fetchPage`；不默默改写用户 SQL 插 `LIMIT/OFFSET`，避免改变排序/锁/事务语义。
- SQLite 只读试用版在会话线程保留正在读取的语句，按页推进。成功建立结果句柄后，后续取数失败通过 `result.fetchPage` 返回，见 [ADR 0002](../../adr/0002-rust-runtime-workspace.md#n-107)。打开游标期间可能持有读锁，浏览完毕可主动停止读取。

## 事务处理

- 默认执行方式不变。[N-402 手动只读事务](../../adr/0014-transaction-ownership.md)在原会话的工作线程上串行执行。运行时独立检查会话代际、标签和事务身份。提交、回滚只接受原事务，拒绝重复结束。
- SQLite 首次读取固定快照，手动事务内单结果上限为 10,000 行和 16 MiB。PostgreSQL、MySQL 使用只读可重复读。已执行语句失败后只能回滚，控制回执失联时丢弃旧会话，禁止自动重放。
- Sidecar 崩溃/关闭/窗口退出时主动释放连接；无法证明的事务最终状态展示 Unknown。
- Script 执行是否启用隐式事务必须按 Driver/模式清晰约定。

## 崩溃与重连

- Electron Supervisor 负责启动、健康检查、进程退出事件、指数退避重启（有限次数）。
- 所有已执行/执行中句柄作废；UI 收到 `runtimeRestarted`，可主动重连 Profile，**不得自动重放写 SQL**。
- 对没有明确幂等保证的查询与事务不可在异常后自动重试。
- 错误按 `category` 与 `retryable` 返回，隐藏原始密码和连接串。

## 第一阶段 vertical slice

`sqlite.connect -> sqlite.listTables -> query.execute SELECT 1 -> result.fetchPage -> result.release -> sqlite.disconnect`，包括 invalid SQL、readonly DML、cancel/timeout、Sidecar 重启测试。

## 性能观察点

创建连接时长、RPC encode/decode、Query queue / execute / fetch 时长、Result 缓存字节、Grid render、Sidecar RSS/CPU、超时/取消比例。默认本地日志不记录结果内容。

## v1.1 实现优先级与状态边界

- 当前主线有 `nyala/rpc/v1` 可执行协议合同和 `rust/crates/nyala-runtime`（N-101/N-102：分帧、hello/health、结构化错误，PR #25；N-104：SQLite Profile/Session，PR #33，squash `195475b84b3`）。`connection.test/open/close/listSessions` 已实现；**查询执行、元数据与结果分页尚未实现**。N-103 Supervisor 已随 PR #35（squash `24c3cc7aa23`）合入；其他结构/接口仍属 P1 设计要求。
- P1 实施顺序 N-101/102/103：独立 Rust Workspace → stdio 帧编解码与 hello/health/error → Electron Main Supervisor，真实跨进程测试优先；随后 SQLite Session/Metadata/Query/Result/Cancel/Readonly。
- 以当前合同为规范来源，保持 major/minor、sessionGeneration、Execution/Result IDs、sequence、`Unknown` 状态语义；不得私自“简化”掉取消/资源释放/未知提交状态。
- 允许最早纵向 smoke 跑通 Workbench → TS Bridge → Rust → SQLite → Workbench，但不得越权绕开统一 Query Service 或把大结果直接 JSON 化。
- Agent 将来只能经 Tool Gateway 和该 Runtime 执行 SQL，Agent 的审批不同于 DB 原生授权，不允许误用 Agent Shell 代替 SQL Query Authority。
