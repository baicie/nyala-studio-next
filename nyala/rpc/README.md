# Nyala RPC 合同 v1.8（stdio · Length-prefixed JSON）

> 状态：**Draft for review** · 协议版本 `1.8` · 更新日期 2026-12-29
> 上位设计：[08-ipc-contract.md](../../docs/nyala-kickoff/docs/08-ipc-contract.md)、[07-sql-runtime.md](../../docs/nyala-kickoff/docs/07-sql-runtime.md)
> 本目录是 P1 的**可执行**合同：`v1/` 下的 envelope schema、错误码表和一致性样例必须与 Rust Runtime 同步演进，不得由实现单方面漂移。

## 1. 传输与分帧

`nyala-runtime` 由 Electron Main 以子进程方式启动。三条流的分工是硬约束：

| 流 | 内容 | 禁止 |
|---|---|---|
| `stdin` | 客户端 → Runtime 的帧 | 混入非协议文本 |
| `stdout` | Runtime → 客户端的帧 | 混入日志、println、panic 栈 |
| `stderr` | 人读日志 | 被解析为协议 |

帧格式：**4 字节 little-endian 无符号长度 N（payload 字节数，不含前缀）+ N 字节 UTF-8 JSON**。

- `N = 0`：非法帧，回 `INVALID_REQUEST` 后按 §7 关闭连接。
- `N > frameMaxBytes`：回 `RESOURCE_LIMIT` 并立即终止进程（此时无法安全跳过未知长度的剩余字节）。
- 读端必须按"先读满 4 字节前缀，再读满 N 字节"推进，正确处理半包/粘包；不得假设一次 read 等于一帧。
- payload 必须是单个 JSON object；数组、标量、空对象以外的形态按 `INVALID_REQUEST` 处理。
- `frameMaxBytes` 由 `runtime.hello` 协商，v1 默认 **8 MiB（8388608）**；客户端在收到 hello 前不得发送超过 1 MiB 的帧。

## 2. Envelope

沿用 JSON-RPC 2.0 的字段语义，但 `id` 必须是字符串（不使用数字 id，避免 JS 侧精度问题）。唯一例外是失败响应无法识别请求 id 时的 `id: null`，见下。

请求：

```json
{"jsonrpc":"2.0","id":"rq_001","method":"runtime.hello","params":{"protocolMajor":1,"protocolMinor":0,"clientBuild":"1.0.0-rc.6","supportedFeatures":["sqlite"]}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":"rq_001","result":{"protocolMajor":1,"protocolMinor":8,"runtimeBuild":"1.0.0-rc.6","features":["sqlite"],"limits":{"frameMaxBytes":8388608,"maxInitialRows":200,"maxPageRows":1000,"maxResultTtlSecs":300,"maxConcurrentExecutions":4}}}
```

失败响应：

```json
{"jsonrpc":"2.0","id":"rq_009","error":{"code":-32006,"message":"Query cancelled","data":{"kind":"QUERY_CANCELLED","retryable":false,"executionId":"ex_001","safeDetail":"cancel requested by user"}}}
```

失败响应的 `id` 允许为 **`null`**：payload 不是合法 JSON（解析失败）、帧错误、或无法从 payload 中读出请求 id 时，Runtime 无从回填 id，按 JSON-RPC 2.0 §5 输出 `"id": null`。客户端必须按 `error.data.kind` 分支处理，不得依赖 `id` 存在或能回查请求；请求、成功响应与通知的 `id` 仍是字符串。

```json
{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Frame payload is not valid JSON","data":{"kind":"PARSE_ERROR","retryable":false,"safeDetail":"unexpected end of JSON input"}}}
```

通知（无 id、无响应）：

```json
{"jsonrpc":"2.0","method":"query.stateChanged","params":{"executionId":"ex_001","sequence":2,"state":"completed","resultIds":["rs_001"],"elapsedMs":11}}
```

约定：

- `method` 形如 `<domain>.<verb>`，域名固定为 `runtime`、`connection`、`metadata`、`query`、`result`、`transaction`、`write`、`schema`。
- `params` 必须是 object（无参数时传 `{}`），不接受按位置传参。
- 每个请求必须收到且只收到一个响应；未知 `method` 回 `METHOD_NOT_FOUND`。
- 执行类方法额外返回 `executionId`，状态通过 `query.stateChanged` 通知推进，用 `sequence`（每 execution 单调递增）防乱序。

## 3. 版本协商

`runtime.hello` 是连接上的第一个请求，未完成握手前只允许 `runtime.hello` 与 `runtime.health`。

- `protocolMajor` 不同：回 `PROTOCOL_MISMATCH`，Runtime 以退出码 2 结束，客户端不得重试同一进程。
- `protocolMinor` 不同：按 `features` 能力位协商，客户端**不得**调用 `features` 中缺失的方法；未知通知必须静默忽略。
- `features` 是稳定字符串集合，v1 已知取值：`sqlite`、`postgresql`、`mysql`、`mysql.tools`、`transaction`、`write`、`schemaChange`、“query.bind”、“query.explain”、`result.export`、`metadata.listObjects`、“metadata.details”（目录筛选与详情）、`query.execute`、`query.cancel`、`result.fetchPage`、`result.release`。
- 新增可选字段属于 minor；改字段语义、删字段、改枚举默认值属于 major（见 §8）。

### 3.1 PostgreSQL 可选能力

1.1 通过 `postgresql` 增加独立的连接参数分支。旧版调用者继续协商 `sqlite` 并使用原样的文件路径请求。未协商的驱动在建连前被拒绝。两种驱动共用会话、元数据、查询、取消和结果协议，关闭与列出会话需要已协商任一驱动。工作台只在 PostgreSQL 及所需查询能力齐全时开放入口。

- SQLite 参数为 `driver=sqlite`、`path`、`readOnly=true`。PostgreSQL 参数为 `driver=postgresql`、`host`、整数 `port`、`database`、`user`、`sslMode`、`readOnly=true`，可带瞬态 `password`。仅 open 还可带 `profileId`。密码不写入响应、日志或布局。TLS 使用 `verify-full`，仅数字环回地址允许显式 `disable`。
- PostgreSQL 使用 `kinds=["schema"]` 单独列模式。展开后传入 `schema` 和目标类型，描述时传入 `object.schema` 与 `object.name`。分页沿用 `limit`、`hasMore`、`nextCursor`，禁止跨模式和类型使用游标。
- 只读单语句沿用执行状态通知和有界分页结果，连接丢失时不得自动重放。见 [ADR 0010](../../docs/adr/0010-postgresql-readonly.md)。静态样例及反例见 `scripts/nyala/validate-rpc-contract.ts`，原有 SQLite conformance 回放仍可离线运行。

### 3.2 静态计划和完整导出

1.2 在原有 PostgreSQL 功能位基础上分别协商 “query.explain” 和 `result.export`。缺少新功能位时旧版只读连接与查询仍可用。前者是 `query.execute` 的模式，后者是新方法。

- 计划请求使用 `mode="explain"`，只传原始单条只读查询。Rust 先验证权限及语句，再构造静态 JSON 计划，不允许 ANALYZE。复用执行通知、取消、超时和结果释放。计划结果以单行单列 JSON 文本返回，按不可信数据处理。
- 导出使用已完成的 PostgreSQL 结果，绑定原会话、代际、执行和结果，游标与网格独立。首个请求 cursor 为 null，后续只回传上个响应的 nextCursor。每次 text 为非空 UTF-8 片段，最多 256 KiB。rowCount 是固定的完整行数，hasMore 为假时 nextCursor 必须为 null。使用文件适配器增量写入，数据库运行时不接收路径。取消后不再请求下一个片段，清理未完成文件并释放租约。禁止重新执行或降级为只导出缓存行。

### 3.3 MySQL 只读连接与查询工具

1.3 新增独立功能位 `mysql`。未协商时拒绝 MySQL 建连。MySQL 沿用结构化的 host、port、database、user、sslMode、readOnly 和可选 password 字段。数据库名最多 64 个 BMP 字符，用户名最多 32 个 BMP 字符，密码最多 4096 个 UTF-8 字节。预览仅允许只读，默认 verify-full，仅 127.0.0.1 或 ::1 可显式选择 disable。元数据操作中 schema 对应 MySQL 数据库，按可见性返回对象。MySQL 禁用脚本，复用分页、取消和释放机制。旧驱动请求无需变更。

1.4 新增可选功能位 `mysql.tools`。在 MySQL 连接能力基础上，计划需要同时协商 `mysql.tools` 和 “query.explain”，完整结果导出需要同时协商 `mysql.tools` 和 `result.export`。缺失时拒绝对应操作并返回 PROTOCOL_MISMATCH，原有只读流程不受影响。运行时检查实际会话驱动，不接收客户端提供的驱动覆盖。沿用 §3.2 请求及结果形状。计划使用 MySQL JSON 版本 1，不能导出。补全仅通过已有元数据契约。见 [ADR 0013](../../docs/adr/0013-mysql-query-tools.md)。

### 3.4 只读事务

1.5 新增可选功能位 `transaction`。仅在已协商、会话支持且以只读模式打开时使用。旧客户端未协商该能力时不能发送控制请求或事务查询。缺少应答不能视为提交或回滚完成。

- 工作台为所属标签分配不可复用的 ownerId。运行时成功开启后颁发 transactionId。每次控制请求使用新请求 id。客户端到主进程还需 runtimeGeneration 校验，此字段不进入 stdio。会话 id、代际、ownerId 和 transactionId 必须同时匹配，控制指令不可重放。
- 事务查询仅允许 statement 或 selection，两个可选身份字段同时出现，缺一拒绝。事务独占原物理连接。查询执行期间不能结束事务。执行错误后需要回滚，不能将失败事务当作成功提交。脚本、静态计划与其他标签不能复用该事务。
- COMMIT 或 ROLLBACK 的最终状态无法确认时用 `UNKNOWN_COMMIT_STATUS`，传输失败同样保守处理。不得自动重试，丢弃原会话。重连取得新代际，不能恢复旧事务。详见 [ADR 0014](../../docs/adr/0014-transaction-ownership.md)。

v1.6 增加 query.bind，须在握手时协商。仅在单条 statement 或 selection 中传入 bindings 数组，数量 1 至 64。每个元素为 type 和 value 两个字段，后者为不含 NUL 且最多 4096 UTF-8 字节的字符串。text 使用原值，integer 为有符号 64 位十进制，real 为有限浮点，boolean 使用 true 或 false，null 使用空串。驱动验证参数数量并原生绑定，查询文本、参数与错误信息始终分离。脚本由工作台顺序发起多次单句调用，禁止透传整段网络脚本。

### 3.5 显式写事务

1.7 新增可选功能位 `write`，同时要求 `transaction`。三个驱动的测试和打开请求均要求 `readOnly=true`。`query.execute` 仍只读。主进程只接受本窗口当前代际由 `connection.open` 返回的会话身份，保留无密码目标。主进程和 Rust 检查生产名称，不接受用环境声明覆盖目标。标签、会话、运行时代际和事务绑定规则沿用 §3.4。

- `write.begin` 限 `environment=development|test` 和 `confirmed=true`。主进程显示目标并独立确认。用户拒绝、窗口重载、目标关闭或确认期间取消都不会转发。授权仅限本次事务。
- `write.apply` 的 statements 为 1 至 100 项，每项包含 sql、可选 bindings 和可选布尔值 expectOne。有绑定时另需协商 “query.bind”。每条 SQL 最多 16 KiB，整批 SQL 和绑定值最多 1 MiB，按 UTF-8 计。影响行数最多 10000。Rust 限制 DML 语法，检查 expectOne 时若影响行数不等于一则拒绝该批，返回不可重试的 `WRITE_CONFLICT`。成功响应报告本批影响行数和语句数，数据尚未提交。
- `write.savepoint` 仅提供一个内部保存点，创建和回滚到保存点后 active 为 true，释放后为 false。不接受用户定义的保存点名称。
- 写事务的 `transaction.commit` 需要 `confirmed=true`，主进程再次核对所有者并单独确认提交。撤销确认时事务仍在。回滚不需要确认。答复错误、断线、超时或重启均禁止自动重放写操作。确认框、日志及错误信息不包含密码、SQL 或绑定值。

### 3.6 结构变更

1.8 新增 `schemaChange`，还需协商 `transaction` 和 `write`。现有方法未新增必填字段，错误沿用现有注册表。普通查询、脚本、写事务及助手都不能调用自由形式的 DDL。

- `schema.change` 仅接受当前会话和所有者绑定的单项结构描述。所有操作都要求 schema 和 table，视图使用 table 表示视图名。仅允许选定的标识符、类型和默认值字面量。标识符至多 63 个 UTF-8 字节，列或键至多 32 项，建表时最多 8 个外键。
- createTable 接收 columns 和可选 foreignKeys。addColumn 使用一列。changeColumn 使用 name 和同名列。renameTable 使用 newName，renameColumn 使用 name 与 newName。dropColumn、dropIndex、dropForeignKey 使用 name。dropTable 和 dropView 不带附加字段。
- createIndex 和 createUnique 使用 name 与 keys。addForeignKey 另需 referenceTable 和 referenceColumns。createView 和 replaceView 从 referenceTable 投影 keys 中的列。运行时按驱动限制操作，拒绝额外字段。
- preview 不接受授权字段。apply 只接受 development 或 test，要求 confirmed 为 true 及 expectedSql。主进程先向同一运行时重新预览，核对真实目标、SQL 和风险。原生对话框默认返回复核，勾选并明确应用才授权本次操作。Rust 重新生成 SQL 并逐字匹配，永不执行传入的字符串。SQL 上限 16 KiB。
- destructive 标记删除、改名、修改列或替换视图。implicitCommit 标记 MySQL 的隐式提交。apply 不能与手动事务混用。丢失结果时需人工核实，禁止自动重试。

## 4. 方法目录（v1.8）

| Method | 请求参数 | 结果 | 幂等/语义 |
|---|---|---|---|
| `runtime.hello` | protocolMajor、protocolMinor、clientBuild、supportedFeatures | protocolMajor/Minor、runtimeBuild、features、limits | 每连接一次 |
| `runtime.health` | `{}` | status、uptimeMs、activeSessions、activeExecutions、pendingResults | 只读 |
| `connection.test` | §3.1 对应驱动的参数 | ok、serverVersion?、elapsedMs | 不建立持久 Session |
| `connection.open` | §3.1 对应驱动的参数、profileId? | sessionId、sessionGeneration、capabilities | 每次返回新 generation |
| `connection.close` | sessionId、sessionGeneration | closed | 幂等；generation 不匹配回 `INVALID_SESSION` |
| `connection.listSessions` | `{}` | sessions[] | 只读 |
| `metadata.listObjects` | sessionId、sessionGeneration、schema?、kinds?、cursor?、limit、filter? | objects[]、hasMore、nextCursor | 字面名称子串，游标绑定过滤条件和会话 |
| `metadata.describe` | sessionId、sessionGeneration、object、details? | columns[]、details? | 仅显式请求时返回[授权范围内的对象详情](../../docs/adr/0020-catalog-contract.md) |
| `transaction.begin` | sessionId、sessionGeneration、ownerId | transactionId、state=active | 单会话独占 |
| `schema.change` | sessionId、sessionGeneration、ownerId、mode、operation、schema、table 及操作字段 | sql、destructive、implicitCommit、state | preview 仅预览，apply 单次授权后执行 |
| `write.begin` | sessionId、sessionGeneration、ownerId、environment、confirmed | transactionId、state=active | 单次写入授权 |
| `write.apply` | sessionId、sessionGeneration、ownerId、transactionId、statements[] | transactionId、affectedRows、statementCount | 批内原子，等待手动提交 |
| `write.savepoint` | sessionId、sessionGeneration、ownerId、transactionId、action | transactionId、active | create、rollback、release |
| `transaction.commit` | sessionId、sessionGeneration、ownerId、transactionId、confirmed? | transactionId、state=committed | 仅接受确定的提交确认 |
| `transaction.rollback` | sessionId、sessionGeneration、ownerId、transactionId | transactionId、state=rolledBack | 仅接受确定的回滚确认 |
| `query.execute` | sessionId、sessionGeneration、ownerId?、transactionId?、sql、mode、bindings?、timeoutMs、maxInitialRows、cancelTokenId? | executionId、state、sequence | 只读执行 |
| `query.cancel` | executionId、reason? | accepted、state | 幂等；`CancelRequested` ≠ `Cancelled` |
| `query.getState` | executionId | executionId、state、sequence、resultIds?、error?、elapsedMs? | 丢通知时的补偿读 |
| `result.fetchPage` | resultId、cursor?、limit | columns[]、rows[][]、hasMore、nextCursor、rowCountEstimate? | 只前进，不回退 |
| `result.export` | sessionId、sessionGeneration、executionId、resultId、format、cursor | text、rowCount、hasMore、nextCursor | 只读结果，csv 或 json |
| `result.release` | resultId | released | 幂等；过期回 `RESULT_EXPIRED` |

通知：

| Method | 参数 | 说明 |
|---|---|---|
| `query.stateChanged` | executionId、sequence、state、resultIds?、elapsedMs?、error? | 状态机推进的唯一推送源 |
| `runtime.restarted` | reason、pendingExecutions、previousBuild? | 重启后所有句柄作废，禁止自动重放写 SQL |

## 5. 执行状态机

```text
Created → Queued → Running → Streaming → Completed
                      ├→ Failed
                      ├→ CancelRequested → Cancelled | Completed | Failed | Unknown
                      └→ Unknown（连接丢失/进程崩溃，无法证明事务终态）
```

- `state` 取值固定为：`queued`、`running`、`streaming`、`completed`、`failed`、`cancel_requested`、`cancelled`、`unknown`。
- `sequence` 在同一 `executionId` 上严格递增；客户端丢弃重复或回退的 sequence。
- 终态集合：`completed`、`failed`、`cancelled`、`unknown`。到达终态后不再发送该 execution 的通知。
- `unknown` 是诚实的终态：网络失联、进程被杀、COMMIT 未确认时不得伪称 `failed` 或 `cancelled`。

## 6. 数据类型合同

每个 cell 是 discriminated object，不做隐式 JS Number 强转：

| type | 载荷 | 说明 |
|---|---|---|
| `null` | — | 无值 |
| `bool` | `value` | 布尔 |
| `int64` | `text` | 十进制字符串，超出 IEEE-754 安全整数 |
| `float64` | `value` | JSON number |
| `decimal` | `text` | 精确十进制字符串 |
| `string` | `value` | UTF-8 文本 |
| `timestampTz` | `iso` | 带时区偏移的 ISO-8601 |
| `date` | `iso` | `YYYY-MM-DD` |
| `bytes` | `encoding`（固定 `base64`）、`data` | 仅用于小 BLOB；大对象走后续 `blob.readChunk` 能力位。`data` 是 base64，空 BLOB 是 `""`，与 `null`（SQL NULL）严格区分 |

新增 cell type 必须提升 minor 并出现在 hello 的 `features` 中；v1 客户端遇到未知 type 必须以 `string`（渲染原文）降级显示，而不是崩溃。

**v1.0 勘误（2026-11-03）**：`$defs/cell` 的 `bytes` 分支不再要求 `data` 至少 1 个字符。空 BLOB（SQLite 中 `X''`）原本只能编码成 `null` cell，与 SQL NULL 无法区分；这是编码缺陷，不是类型设计。放宽 `minLength` 只是接受已经可以表达的 `{"type":"bytes","encoding":"base64","data":""}`，不新增/删除字段、不改变 `null`、`string` 或其他 cell 的语义，故按 §8 的勘误处理，不构成 v2。Rust 侧 `value.rs` 同时改为如实编码空 BLOB；客户端据此可以区分 NULL、空 TEXT（`{"type":"string","value":""}`）、空 BLOB 与非空 BLOB。

## 7. 错误模型与限流

错误对象：`{"code":<int>,"message":<string>,"data":{"kind":<string>,"retryable":<bool>,"safeDetail"?:<string>,"executionId"?:<string>,"sessionId"?:<string>,"sqlState"?:<string|null>,"executionRollback"?:"rolled_back"|"unknown"}}`。

- `kind` 是稳定标识，`code` 是数值映射，两者必须同时出现在 [`v1/error-codes.json`](v1/error-codes.json) 中；客户端按 `kind` 分支，不按 `message` 文案分支。
- `-32700/-32600/-32601/-32602/-32603` 保留给 JSON-RPC 层；领域错误使用 `-32001..-32015`。
- `message` 面向开发者，可本地化；`safeDetail` 已脱敏，不得含密码、连接串、文件系统路径中的用户名。
- 仅 `retryable: true` 的错误允许自动重试，且写语句与事务永不自动重放。
- `executionRollback` 在执行失败且没有交付结果时可用。`rolled_back` 表示本次执行未写入或改动已撤销。`unknown` 要求人工核实数据库状态，禁止重放。普通查询和脚本只能使用只读连接。写入必须在显式事务中进行，批次确认不代表已提交。
- 资源限制（默认值可被 hello 覆盖，实现须压测校准）：`frameMaxBytes` 8 MiB、`maxInitialRows` 200、`maxPageRows` 1000、`maxResultTtlSecs` 300、`maxConcurrentExecutions` 4。超限回 `RESOURCE_LIMIT`，不允许静默截断。
- SQLite 只读游标使用既有 v1 字段。初始行数限制预读，首个请求不传游标或传 null，后续原样回传上一页的 `nextCursor`。总数未知时省略估计。句柄就绪后发生的错误由取数请求返回。停止读取使用 `result.release`，关闭连接使活动游标失效。

## 8. 变更策略

- `v1/` 是冻结目录：只允许新增可选字段与新增 `features` 能力位。1.7 对 SQLite 的 `readOnly` 约束修订记录于 [ADR 0026](../../docs/adr/0026-transactional-writes.md)。普通连接在产品中一直要求只读，原 schema 接受的 `false` 不再进入配套运行时。
- 破坏性变更新建 `v2/`，并在 `runtime.hello` 走 major 协商；不在 v1 内改语义。
- TypeScript 与 Rust 的类型必须从本 schema 生成或对照校验（N-110）；手写双份视为缺陷。生成入口：`npm run nyala:generate-rpc`（`scripts/nyala/generate-rpc-contract.ts`，只读 `v1/`），产物为 `src/vs/platform/nyalaRuntime/common/nyalaRuntimeContract.generated.ts` 与 `rust/crates/nyala-runtime/src/contract.rs`；`npm run nyala:check-rpc-generated` 在 CI 中检出漂移。
- 任何合同改动都要同步：schema、`error-codes.json`、`conformance.ndjson`、本 README，并保持 `npm run nyala:validate-rpc` 通过。
- **v1.0 勘误（2026-10-30）**：`failure.id` 允许 `null`（无法识别请求 id 时），理由是 JSON-RPC 2.0 §5 的要求，原 schema 的 `$ref: #/$defs/id` 过严。这是勘误而非破坏性变更：不新增/删除字段，不放宽请求、成功响应、通知的 `id` 语义，客户端按 `data.kind` 分支的既有行为不受影响，故不构成 v2。

## 9. 一致性样例与校验

```bash
npm run nyala:validate-rpc
```

脚本 [`scripts/nyala/validate-rpc-contract.ts`](../../scripts/nyala/validate-rpc-contract.ts) 做四件事：

1. **分帧**：把每条样例按 4 字节 LE 前缀编码，再用逐字节喂入的解码器还原，校验半包/粘包、零长度拒绝、超限拒绝。
2. **Schema**：用内置的 JSON Schema 子集求值器校验 envelope 是否符合 [`v1/nyala-rpc.v1.schema.json`](v1/nyala-rpc.v1.schema.json)。
3. **配对**：每个请求有且只有一个响应，响应的 result 按请求方法匹配对应 result schema，通知 sequence 在同一 execution 上递增。
4. **错误码**：错误响应的 `data.kind` 与 `code` 必须在错误码表内且互相匹配，`retryable` 与表中默认值一致。

样例文件 [`v1/conformance.ndjson`](v1/conformance.ndjson) 是唯一的协议回归输入；新增方法必须同时补样例，否则视为未完成。

`id: null` 的失败响应**不进**一致性样例：样例集按请求/响应对组织，校验脚本要求每个响应的 `id` 都能匹配到一条前置请求（上列第 3 步），而 `id: null` 恰恰出现在无法识别请求的场景，没有可配对的请求。该形态由 schema 的 `$defs/failureId` 约束，并在 Rust 侧合同测试中单独覆盖。
