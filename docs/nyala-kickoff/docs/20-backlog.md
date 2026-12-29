# 20 · 可直接建 Issue 的任务 Backlog

## P12 表数据统计与定位

| 编号 | 交付范围和检查点 | 依赖 |
| --- | --- | --- |
| P12.1 | 三库只读 COUNT、复用筛选参数，验证精度和资源释放 | P11 查询服务 |
| P12.2 | 手动统计、区分全表与匹配行，验证零行、刷新、取消与失效 | P12.1 |
| P12.3 | 首批、末批与行号跳转，验证越界和直接定位 | P12.2 |
| P12.4 | 25、50、100 行切换，核对相邻批次、短帧和排序 | P12.3 |
| P12.5 | 失败及断线保护、读写与导出隔离，中文和键盘验证 | P12.1 至 P12.4 |
| P12.6 | 同主线双端安装，三库、Codex、性能回归与证据归档 | P12.1 至 P12.5 |

见[验收矩阵](15-testing-performance.md#p12-表数据统计与定位验收)。

## P11 全表筛选与排序

| 编号 | 交付范围 | 依赖 |
| --- | --- | --- |
| P11.1 | 根据列和类型生成参数化只读查询 | 三库查询服务 |
| P11.2 | 数据页组合筛选、NULL 和空文本 | P11.1 |
| P11.3 | 多列排序、主键补序、分页和重载 | P11.1 |
| P11.4 | 生效状态、清除、取消、失效和写入隔离 | P11.2、P11.3 |
| P11.5 | 导出所有匹配行或整张表 | P10.5、P11.4 |
| P11.6 | 三库、双平台、中文、性能、Codex 与验收归档 | P11.1 至 P11.5 |

## P10 表数据导入与导出

| 编号 | 交付范围 | 依赖 |
| --- | --- | --- |
| P10.1 | 本地 UTF-8 CSV 和 JSON 读取及格式检查 | 文件服务 |
| P10.2 | 同名匹配、手动映射、NULL、空文本和默认值 | P10.1 |
| P10.3 | 校验行列、错误定位、草稿与参数化预览 | P10.2 |
| P10.4 | 授权新增、失败整批回滚、结果未知保护 | P10.3、P8 |
| P10.5 | 整表 CSV 和 JSON 导出、安全取消与清理 | P7 表页 |
| P10.6 | 方言、性能、双平台安装、三数据库和 Codex 回归归档 | P10.1 至 P10.5 |

见[验收矩阵](15-testing-performance.md#p10-表数据导入与导出验收)。

## P9 结构设计器

| 编号 | 交付范围 | 依赖 |
| --- | --- | --- |
| P9.1 | DDL 权限、危险操作保护、单次授权与会话检查 | RPC 1.8 |
| P9.2 | 可视化建表、数据类型、默认值及主键 | P9.1 |
| P9.3 | 修改表结构、增删列、重命名 | P9.2 |
| P9.4 | 普通及唯一索引、外键管理 | P9.2 |
| P9.5 | 视图管理、生成与预览 DDL | P9.1 |
| P9.6 | 方言限制、失败恢复、性能、双平台与三库及 Codex 验收归档 | P9.1 至 P9.5 |

见[验收矩阵](15-testing-performance.md#p9-结构设计器验收)。

## P8 受控写入

| 顺序 | 交付与检查点 | 前置 |
|---|---|---|
| P8.1 | 默认只读、显式授权、生产保护 | RPC 1.7 |
| P8.2 | 参数化 INSERT、UPDATE、DELETE 和影响行数 | P8.1 |
| P8.3 | 会话绑定、提交、回滚、保存点、断线保护 | P8.1 与 P8.2 |
| P8.4 | 表格草稿、改单元格、增删行、NULL | P7 表页 |
| P8.5 | 前后值及 SQL 预览、批量提交、冲突整批回滚 | P8.3 与 P8.4 |
| P8.6 | 防误操作、内存优化、依赖与许可复核，主线双平台安装及三库与 Codex 回归归档 | P8.1 至 P8.5 |

## P7 数据库工作台

| 顺序 | 任务和检查点 | 依赖 |
|---|---|---|
| P7.1 | 分组、重命名、复制无秘密配置。搜索过滤、收藏、刷新缓存。生成 SELECT 和 COUNT，浏览键及约束 | 元数据合同 |
| P7.2 | 双击打开独立表页，查看分页数据、类型、默认值、备注、空值、约束、DDL、空间和行数 | P7.1 |
| P7.3 | 结果排序筛选、列宽与固定隐藏、文本和 JSON 查看、SQL/JSON/CSV/Markdown 复制、多结果标签 | 分页缓存 |
| P7.4 | 格式化与诊断、复杂作用域补全、悬停跳转、模板、原生占位参数绑定 | P7.1 和 RPC 1.6 |
| P7.5 | 顺序执行选区及全文脚本，按语句展示耗时和状态，停止、继续、批量取消与日志 | P7.3 和只读执行服务 |
| P7.6 | 布局、键盘、明暗主题、中文、启动和内存。复核依赖与许可证，主线重打包安装并归档 | P7.1 至 P7.5 |

每个检查点先跑相应单测，再用隔离桌面实例验证。发行状态和真实结果保存在提交对应的验收包。

## TODO

2026-12-29 · [开发路线图](19-roadmap.md) · [本机试用进度](../PROGRESS.md) · [试用和安装方法](../RELEASE-1.0.0-rc.7.md)

### 上轮 · P6 内部候选

[试用说明](../RELEASE-1.0.0-rc.1.md)与[验收矩阵](15-testing-performance.md#p6-内部候选版)规定交付范围。工作流产物按提交留存，最终实测状态、剩余风险与摘要由同提交的验收包记录，避免为更新结果而改变被测提交。

| 子项 | 实现与复核对象 |
|---|---|
| P6.1 | 查询生命周期、重复及迟到的响应、超时优先级与重启时的配额 |
| P6.2 | 服务边界、凭据、历史、日志和外发审查，修补可验证的依赖，按实包检查许可 |
| P6.3 | 新进程启动、大目录、大结果、并发标签、反复连接及持续运行 |
| P6.4 | 重演 Code OSS 1.151.0 到 1.151.1 的同步，核对标签祖先与主线专项测试 |
| P6.5 | 统一候选版身份、安装恢复、使用说明和分平台组件清单 |
| P6.6 | 主线双平台重打包，复查三库与 Codex、程序回滚点、证据和包摘要 |

### 历史轮次 · PostgreSQL 只读预览

- [x] **N-301 首轮。** 内置扩展、Rust PostgreSQL 连接、TLS 主机名与证书校验、凭据隔离、按权限浏览模式和对象。见 [ADR 0010](../../adr/0010-postgresql-readonly.md)。
- [x] **N-302 只读部分、N-305 首轮。** 只读单语句查询、结果分页、取消、断线处理与双库隔离。[可复现测试](15-testing-performance.md#postgresql-只读预览验收)。
- [ ] 扩展真实环境覆盖，验证系统凭据服务跨重启、远端受信任 TLS 和其他平台，继续 N-302 执行计划、N-303 补全、N-304 导出及完整 N-305。

### 上一轮 · SQLite 只读试用

- [x] **N-203 / N-204 查询隔离。** [合并前回归](15-testing-performance.md)已覆盖同库跨标签取消、重跑脚本释放旧结果、主进程拒绝可写连接。
- [x] 在 macOS arm64 安装 `73f1f0ccd0a`。双库查询、翻页、取消、标签命名和重载已通过[本地验证](15-testing-performance.md)。
- [x] **N-201 连接树恢复。** 已安装 macOS arm64 版 `e0eeaed1ccc`，安装后隐藏窗口 30/30。按本机工作区记住展开项、选中项和滚动位置。重开后由用户连接，忽略已删除对象。见 [ADR 0006](../../adr/0006-p2-workbench-runtime-bridge.md) 和[测试矩阵](15-testing-performance.md)。
- [x] **N-201 / N-202 自动重连和绑定。** 已安装 macOS arm64 版 `7e08cc1b345`，安装后隐藏窗口 31/31。[工作区恢复](../../adr/0007-n202-query-editor-context.md)只重新连接上次活动的库。已打开的 SQL 标签按原库绑定，断开、关闭、切换或连接失败时不改绑。未配置聊天代理时跳过 Copilot CLI 插件发现。
- [ ] 用日常 SQL 试用，记录连接目标、结果显示和取消操作中的问题。先修影响使用的缺陷，待使用者确认本轮结束。

### 上一轮 · N-206 手动保存 SQL

依赖 N-202 查询文档。第一轮做显式文件保存，沿用 [Code OSS 文件保存流程](14-storage.md)。

- [x] **保存新查询。** 在 `Query 1` 和由表名生成的查询中按 ⌘S，均可选择 `.sql` 文件。核对文件正文与编辑器完全一致，写入成功才显示文件名并清除未保存标记。
- [x] **处理取消和失败。** 取消选址、拒绝覆盖、目标不可写时，保留原标签、SQL、连接和修改状态。写入失败可重试。
- [x] **验证重开与继续编辑。** 再次保存更新原文件。退出、升级后重新打开，正文一致，重新选库后能手动执行。打开文件本身触发零次查询。
- [x] **补回归测试。** 覆盖中文文件名、分屏共享文档、保存期间继续输入和双库标签隔离。确认查询标签的布局数据仍不写入 SQL 正文、连接凭据或会话信息。
- [x] **交付试用。** 已安装 `9b4645267aa`。更新 [N-202 保存约定](../../adr/0007-n202-query-editor-context.md) 和[测试矩阵](15-testing-performance.md)。通过类型检查、查询编辑器测试和隐藏窗口桌面测试后，打包安装，在安装版重复保存与重开步骤，等待试用反馈。

### 上一轮 · N-206 本地草稿

- [x] 在原生设置提供 `nyala.query.restoreDrafts`，默认关闭，明确明文存储风险。提供清空当前工作区草稿命令。
- [x] 按工作区隔离。验证分屏共享、写入失败回退、清空后不复现，以及异常退出后恢复最近一次成功写入的正文。恢复不自动绑定或执行 SQL。
- [x] 安装 macOS arm64 `bba3ea96497`，验证[原项目图标与无文件夹窗口的恢复](15-testing-performance.md)。
- [ ] **试用反馈。** 验证保存、另存为、重开和草稿清理。

### 当前交付 · N-107 / N-205 大结果浏览

- [x] **N-107 流式读取。** SQLite 只读游标按页读取。验证取消、超时、空闲及关闭释放资源，补齐超限结果的事务语义测试。
- [x] **N-205 虚拟表格。** 接入按需读取和有上限的缓存。用 10 万行 × 20 列和 100 列验证滚动到末尾，记录进程内存和可见行列。
- [x] **macOS 安装验证。** 已安装 `b73b93850d9`。[签名包大结果测试](15-testing-performance.md) 30/30，安装后回归 28/28。
- [x] 恢复仍然打开的本地 SQL 文件，保持未绑定，不自动执行。单独关闭的标签不再恢复。
- [x] macOS 关闭最后一个窗口后，从 Dock 重新激活时按恢复设置回到上个本地工作区。显式新建依旧使用新窗口。
- [x] 右键表和视图生成 SELECT 时移除固定行数限制，继续按需加载。
- [x] 2026-12-17 安装 macOS arm64 `858a8c0f27a`，验证右键生成 SQL、跨批次读取和窗口重载后的多文件恢复。
- [ ] **试用反馈。** 用日常查询确认横向滚动、连续读取、停止和缓存回看范围。

### 随后 · P2 剩余工作

- [ ] **N-207 / N-208 整体验收。** 在真实桌面端完成连接、编辑、执行、翻页、取消、重启恢复和重新选库。覆盖键盘、读屏、缩放及明暗主题。

### 后续阶段 · 分轮验收

- [ ] **P3** 完成 PostgreSQL 预览剩余验收、SQL 补全、执行计划和流式导出。
- [x] **P4.1** 接入 MySQL 8.4 只读预览，在本机验证连接、元数据、执行和取消。
- [x] **P4.1 扩展** 在 MySQL 真库验证[表名与字段补全、静态计划、完整 CSV 和 JSON 导出](../../adr/0013-mysql-query-tools.md)。
- [x] **N-402 只读事务。** 绑定原查询标签与会话，验证提交、回滚、读取断线及提交回执丢失后无重放。
- [x] **N-403 本地查询历史。** 验证检索、收藏、删除、隐私设置、关闭与清空。
- [x] **P4.2 运行中查询的退出确认。** 关闭最后一个视图或离开窗口前询问，保留未保存内容与事务保护。按[测试矩阵](15-testing-performance.md#p42-运行中查询的退出确认)验证继续运行、显式停止和恢复时不重放。
- [x] **N-404 macOS arm64 本机升级。** [操作与恢复](../../adr/0016-macos-upgrade-recovery.md)覆盖分步打包、失败回滚、中断恢复和保留数据卸载。
- [x] **[N-405 原生打包](../../adr/0017-native-preview-packaging.md)** 提供 Windows x64 用户安装器与双平台安装、启动、查询、退出和卸载验证流程。按[每次构建结果](../PROGRESS.md)验收。正式签名和公证暂缓。
- [x] **[N-406 同步演练](../../../nyala/upstream-compatibility.md)** 合入 Code OSS 1.151.1 正式标签，保留上游祖先，登记冲突。当前构建按[同步矩阵](15-testing-performance.md#n-406)和分提交报告验收。
- [x] **P5.1** 给三种静态计划标注节点、扫描、索引、排序和可比指标，支持会话内基线。
- [x] **P5.2** 仅用本地 stdio MCP 和一次性快照连接 Codex。未安装 CLI 时保留手工 SQL 工作流。
- [x] **P5.3** 按计划和选表证据提出改写或索引建议，可拒绝、编辑或打开未绑定草稿。
- [x] **P5.4** 根据问题、当前方言和选定表结构生成待审 SQL。
- [x] **P5.5** 基于有限表结构回答问题，标注缺少的约束信息。
- [x] **P5.6** 结果窗口统计、错误提示和跨方言草稿。以上为实现范围，[测试矩阵](15-testing-performance.md#p5-sql-助手) 和同提交验收记录另列。
- **P6** 见[当前验收范围](15-testing-performance.md#p6-内部候选版)。正式签名、公证与旧版兼容不在本轮范围。

## 任务编号与依赖

**字段**：`ID / Priority / Dependency / Deliverable / Acceptance / Learning`。P0–P2 应优先完成；每项都要求测试证据，不允许仅创建文件就关闭。

> **v1.1 修订（2026-10-29）**：N-001～N-406 的编号、优先级、依赖与范围保持不变。新增 `N-R*`（基线收尾与 CI）和 `N-A*`（Agent 研究轨道，不属于 SQL MVP，细化原 `N-X05`）。阶段与进入条件见 [19](19-roadmap.md)。

## P0 · Code OSS 基座

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-001 | P0 | - | Fork Tag 1.142.0、锁 SHA/Node/npm | 版本基线文件 + 命令输出 |
| N-002 | P0 | N-001 | 原生 npm install/watch/Electron 启动 | 原生启动截图/日志，失败记录 |
| N-003 | P0 | N-002 | Audit product.json/默认云服务/版权与市场 | service/asset 清单，风险闭环 |
| N-004 | P0 | N-003 | 独立品牌、DataFolder/URI/CLI | 与 VS Code 并存不互相覆盖 |
| N-005 | P0 | N-002 | Hello Workbench Command/View | Reload 后稳定、Disposables 正常 |
| N-006 | P0 | N-005 | 最小 UI/DI 测试与学习笔记 | 源码调用链 + 回归测试 |
| N-007 | P1 | N-004 | CI Baseline, License/SEC scan | PR 可运行必需验证 |

## P1 · Rust SQL Runtime

> 合同基线：[`nyala/rpc/README.md`](../../../nyala/rpc/README.md) 已把协议 `1.0` 固化为可执行合同（envelope schema、错误码表、一致性样例、`npm run nyala:validate-rpc`）。N-101、N-102、N-110 的验收以该合同为准；实现与合同不一致时先改合同再改代码。

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-101 | P0 | N-001 | Runtime crate + Stdio framing | half-frame/oversize/error 测试 · **Done**（PR #25，squash `7bfc4fc2a68`，`rust/crates/nyala-runtime`；证据见 [ADR 0002](../../adr/0002-rust-runtime-workspace.md#证据)） |
| N-102 | P0 | N-101 | Hello/version/error protocol | Major 不匹配拒绝 · **Done**（同 N-101） |
| N-103 | P0 | N-102 | Electron Sidecar supervisor | 退出/重启/清理测试 · **Done**（PR #35，squash `24c3cc7aa23`；spawn/kill/restart/backoff/shutdown/孤儿进程、同步 spawn 抛错、帧错误换代、每窗口一个 Runtime；staging 缓存按内容 SHA-256 + 执行位识别，红绿对照成立；Linux CI `71 passing` 含 POSIX 执行位用例；Windows 原生 Runtime smoke 5/5 为此前工作树证据，最终 head 未重跑；见 [ADR 0004](../../adr/0004-runtime-supervisor.md)） |
| N-104 | P0 | N-102 | SQLite Profile/Session connect | connect/close/invalid file 测试 · **Done**（PR #33，squash `195475b84b3`；会话生命周期、无效文件、OS 拒绝、WAL 只读副作用与 capabilities 测试；主线 run `41290936784` 四项必需检查 PASS；见 [ADR 0002](../../adr/0002-rust-runtime-workspace.md)） |
| N-105 | P0 | N-104 | SQLite metadata | 表/视图/列/permission/refresh · **Done**（PR #37，squash `b9f00ff4326`：`metadata.listObjects` / `metadata.describe`，kinds 过滤、不透明前向 cursor、标识符转义；四项必需检查 PASS；证据见 [ADR 0002](../../adr/0002-rust-runtime-workspace.md#n-105--n-1062026-11-02)） |
| N-106 | P0 | N-104 | SELECT 1 / errors / query states | 终态、耗时、错误测试 · **Done**（PR #37：`query.execute/getState/cancel`、`result.fetchPage/release`、超时中断、只读拒绝；额度在语句执行前拒绝） |
| N-107 | P0 | N-106 | ResultHandle + FetchPage/TTL/release | 大结果缓存限额与过期测试 · **部分交付**：句柄、前向分页（受帧上限约束，超预算即提前结束并给 cursor）、TTL 清理与 release 随 PR #37 落地；单行超过一帧由 PR #43（`db514f8837e`）改为在安装句柄时报 `RESOURCE_LIMIT`；TTL 回收有零 TTL 测试；stdio 端到端补上 `connection.close`。**PR A（`fix/p1-sql-correctness`）补齐空 BLOB 保真与失败写入的诚实上报**：`executionRollback` 明确 `rolled_back` / `unknown`，被拒绝的 `INSERT … RETURNING` 不再被谎报为回滚。**合并后加固（`fix/post-merge-safety-closure`）**：`executionRollback` 只在没有语句被允许写时才是 `rolled_back`——先前已提交的写、或脚本自持 `BEGIN…COMMIT` 之后的只读失败，一律 `unknown`。[SQLite 只读流式游标](../../adr/0002-rust-runtime-workspace.md#n-107)已在本机试用。被拒绝结果的实际回滚仍需 N-402 事务所有权 |
| N-108 | P0 | N-106 | Cancel/Timeout/Runtime killed | Unknown/Cancelled 区分 · **Done**（PR #41，squash `e90619d396b`）：执行移到 per-session worker 线程，`query.cancel` 经 `sqlite3_interrupt` 真实中断运行中的语句；`cancel_requested` 是独立状态与序号，终态由 worker 报告（`cancelled` 或 `completed`）；超时 `QUERY_TIMEOUT`、会话关闭 `QUERY_CANCELLED`、worker 死亡时运行过语句的执行 `unknown`、未开始的 `cancelled`；`tests/cancellation.rs` 在真实进程上覆盖六种情形。证据见 [ADR 0002](../../adr/0002-rust-runtime-workspace.md#n-1082026-11-02) |
| N-109 | P0 | N-104 | Readonly DB enforced | 尝试实际修改失败 · **Done**（PR #37：DML / DDL / 带副作用的语句由 `SQLITE_OPEN_READONLY` 拒绝，全部 `READ_ONLY_DENIED`；测试证明数据与 schema 未改、同一会话随后仍可读。不以 SQL 正则作为边界） |
| N-110 | P1 | N-107 | Protocol TS/Rust generated contracts | **Done**（PR #39，squash `113a170be69`）：`scripts/nyala/generate-rpc-contract.ts` 只读 `nyala/rpc/v1/`，生成 `nyalaRuntimeContract.generated.ts` 与 `rust/.../src/contract.rs`；`npm run nyala:check-rpc-generated` 在 CI `Product baseline` 中检出漂移；`error.rs` 的 kind/code/retryable 取自生成表，合同增删 kind 未重新生成即编译失败；两侧各有合同回读测试（Rust `tests/contract.rs` 4 项、TS `nyalaRuntimeContract.test.ts` 3 项）。正/负向样例由既有 `tests/conformance.rs` 与 `nyalaRuntimeProtocol.test.ts` 覆盖 |

**v1.1 验收补充**（只增加检查项，不改 ID、优先级或依赖）：

- N-101：除半包、超限外，还要覆盖粘包、零长度、畸形 JSON 与帧上限；Runtime crate 独立于上游 `cli/`。
- N-102：major 不匹配拒绝连接，minor 差异按合同的版本协商规则处理；日志只写 stderr。
- N-103：spawn / kill / restart / shutdown、重启 backoff，退出后不留孤儿进程。
- N-108：`cancel_requested` 与 `cancelled` 分开报告；`unknown` 状态不自动重放。
- N-109：DML / DDL / 有副作用的 SQL 由数据库原生只读能力拒绝，不以 SQL 正则作为安全边界。
- N-110：以 `nyala/rpc/v1/*` 为单一事实源，TS 与 Rust 两端互通正向和负向样例。

## P2 · SQL Workbench

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-201 | P0 | N-105,N-005 | Connections Tree | [自动重连后恢复树位置](../../adr/0006-p2-workbench-runtime-bridge.md)。[树节点右键菜单](../../adr/0007-n202-query-editor-context.md)支持连接操作、新建绑定查询和生成 SELECT。 [试用版活动栏](06-ui-ux.md)默认固定数据库、资源管理器、扩展，底部保留管理齿轮并默认隐藏账户入口。升级保留手动布局和账户显示偏好。 加载/错误/Refresh/离线 · **首轮交付**（`feat/p2-connections-foundation`，PR B）：受控 IPC 桥（六命令白名单、Main 侧参数校验、按窗口绑定）、Profile/Session/Generation 身份、`WorkbenchAsyncDataTree` 的 Connections 视图（连接/断开/刷新/展开表列/`lost` 状态）。大目录按分组分页，超过 1,000 个对象可继续加载，失败可重试。待做 profile 删除与编辑；见 [ADR 0006](../../adr/0006-p2-workbench-runtime-bridge.md)。**合并后加固**（`fix/post-merge-safety-closure`）：Profile 身份改为 `p_<uuid>` 并与路径去重分离、连接尝试计数器（重叠 connect / connect 期间 disconnect / catalog 失败不再泄漏 session）、`executionRollback` 不再被只读失败覆盖；浏览器套件从占位断言改为真实 Connections 树（18 passing） |
| N-202 | P0 | N-106,N-005 | Query EditorInput + Context | [工作区自动恢复连接绑定](../../adr/0007-n202-query-editor-context.md)。[查询标签](06-ui-ux.md)按窗口编号，生成 SELECT 时显示表名或视图名。两 Tab 不串 profile/session · **首轮交付**（`feat/n202-query-editor-context`，Draft PR）：原生 `EditorInput`/`EditorPane`（`AbstractTextCodeEditor` + Monaco）、每个查询一个 `NyalaQueryContext`（`queryId`/`profileId`/`sessionId`/`sessionGeneration`/`runtimeGeneration`/`readOnly`/`defaultDatabase`/`defaultSchema`）、`nyala-query://local/<queryId>`（不含路径/连接串/凭据）、`Nyala: New Query` 与显式 `Nyala: Change Query Connection`；运行时换代、Profile 断开或被重连都会解除绑定且不自动改绑。切换连接期间（`switching`）没有执行目标，切换失败不回退旧连接，只有最新一次选择能生效。同一 `queryId` 的多个 Input 通过 `NyalaQueryDocument` 共享文本与上下文（引用计数，最后一个关闭才销毁）；本地试用分支已接入手动保存和重开文件。未关联文件的标签仅序列化 `queryId`。可选本地草稿待交付。见 [ADR 0007](../../adr/0007-n202-query-editor-context.md) |
| N-203 | P0 | N-202 | Commands & Keybindings | **实现完成（Draft PR #51）**：选区/当前语句/全文三种模式；`Ctrl/Cmd+Enter` 选区优先否则当前语句，`Shift+Ctrl/Cmd+Enter` 全文；多语句选区明确拒绝并指向 Execute Script；SQL-aware 分割含 SQLite Trigger；执行快照在第一个 `await` 前冻结；`canExecute()` 门禁；按 `ExecutionId` 取消/校准，取消回复不覆盖权威状态；结果租约与每窗口上限；Main 进程白名单、参数与回复校验，`sent`/`answered` 区分未执行与未知；见 [ADR 0008](../../adr/0008-n203-query-execution.md) 与 [实施拆分](32-n203-execution-plan.md) |
| N-204 | P0 | N-107 | Basic Result Panel | [SQLite 只读试用](../../adr/0009-sqlite-preview.md)默认固定 SQL Results 和 Output。结果标题已显示连接名、行数或分页范围、运行时耗时。Output 默认显示 Nyala Runtime，可通过 Show All Logs... 选择其他通道。大结果浏览见 N-205 |
| N-205 | P0 | N-204 | Virtualized Grid + Byte Cache | [本机试用](11-result-grid.md)，10 万行 × 20 / 100 列的按需加载、虚拟行列和有界缓存。支持单格和矩形选区，按原值或带列名复制 TSV，缓存淘汰后提示 |
| N-206 | P0 | N-202 | SQL 文件保存与可选草稿 | [分两轮验收](#todo)。手动保存失败保留修改，重开后手动选库。草稿默认关闭，可恢复和清空，无自动重放 |
| N-207 | P0 | N-201..206 | SQLite Desktop E2E | 连接→编辑→执行→结果→重启 |
| N-208 | P1 | N-203 | Connection UI accessibility | [Light 2026 默认主题](06-ui-ux.md)已验证。键盘、屏读、缩放与其他主题仍待全面验证 |

## P3 · PG & Language

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-301 | P0 | N-104 | PG Driver TLS/Auth/Metadata | 真 PG 集成测试 |
| N-302 | P0 | N-301 | PG Execute/Cancel/Explain | 本机预览，取消与静态计划树 |
| N-303 | P0 | N-202 | SQL Extension + LSP | [本机预览](../../adr/0011-postgresql-tools.md)，使用 Monaco 提供器补全模式、表、字段和离线关键词，独立 LSP 待评估 |
| N-304 | P1 | N-205 | Streamed export | 本机预览，PostgreSQL 完整结果分片写入 CSV 或 JSON，限制权限、大小及并发 |
| N-305 | P1 | N-301..304 | PG Real Workflow E2E | 双标签隔离、错误、断线、只读、计划及导出，见[真库测试矩阵](15-testing-performance.md#postgresql-只读预览验收) |

## P4 · Reliability & Distribution

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-401 | P0 | N-301 | MySQL Preview Driver | 本机只读预览及查询工具，见[驱动能力](09-drivers-metadata.md#mysql)及[测试矩阵](15-testing-performance.md#mysql-只读预览验收) |
| N-402 | P0 | N-108 | Transaction ownership & uncertain state | [本机只读预览](../../adr/0014-transaction-ownership.md)已验证三驱动事务归属，MySQL 和 PostgreSQL 丢失 COMMIT 回执后显示未知并阻止重放 |
| N-403 | P0 | N-206 | Query History/privacy settings | [本地预览](../../adr/0015-query-history.md)覆盖历史检索、脱敏、收藏、删除、不保存与清空 |
| N-404 | P0 | N-004,N-207 | Installer/Update/signing audit | [macOS 本地预览](../../adr/0016-macos-upgrade-recovery.md)支持签名复检、安装升级、上一版回退、中断恢复和卸载 |
| N-405 | P1 | N-404 | Windows/macOS native packaging | [Windows x64 与 macOS arm64 原生构建](../../adr/0017-native-preview-packaging.md)以当前提交两项安装任务及产物核验为准 |
| N-406 | P1 | N-405 | Upstream bump rehearsal | 记录上游标签、冲突、工时和当前构建回归结果 |

> 2026-12-16 已在 `sync/code-oss-1.151.0` 从 1.143.0 直接同步并验证 pnpm，见[同步报告](../../../nyala/upstream-compatibility.md)。N-405 已在[主线 e9487a0c19e](https://github.com/baicie/nyala-studio-next/actions/runs/52040101094)完成双平台打包验证。N-406 在独立同步分支演练，合入主线须另走受审 PR。

## 延迟/实验（明确不纳入 MVP）

`N-X01` Tauri Workbench Launch PoC；`N-X02` Node Extension Host in Tauri；`N-X03` 包瘦身实验；`N-X04` SQL Performance Lab；`N-X05` Safe SQL Agent/MCP；`N-X06` Driver SPI。

v1.1 起，`N-X05` 细化为下方 `N-A*` 研究轨道。

## 基线收尾与 CI（v1.1 新增）

| ID | Priority | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-R01 | P0 | N-005, Code OSS 1.143.0 | 1.143.0 原生 Electron Smoke + Reload/Dispose 自动化 | 启动、View、Extension Host、Webview、Reload 的真实日志；环境不允许则记 BLOCKED · **Windows Done**（PR #23/#24：冒烟 PASS 12/12，Reload/Dispose 单测 8 passing）；Linux/macOS 未复跑 |
| N-R02 | P0 | 计费或 Runner | `nyala-ci.yml` 真正执行 | `Product baseline` 与 `Client typecheck and hygiene` Job 有实际 step 和结论 · **Done**（2026-10-30 仓库公开后解除；分支保护要求 4 个 checks） |
| N-R03 | P1 | N-R02 | 复核已停用上游 workflow 的恢复路径 | 普通 PR、上游同步 PR、Release、安全扫描的场景矩阵 |
| N-R04 | P1 | 治理 v1.0 | 维护 `PROGRESS.md` 状态快照 | 反映主线 HEAD 与已合并 PR，不重复登记已存在的 CI 校验 |

## Agent 研究轨道（v1.1 历史提案）

早期任务保留供追溯。现行 [P5 计划](19-roadmap.md#数据库-ai-的边界) 由 Codex 调用 Nyala，旧表中的 Codex 运行时管理和独立任务视图不列入当前 TODO。

ADR-0006 继续有效。A0 只做设计与 Fake 测试；A1 起必须等对应的 Runtime/Query Authority 任务完成。见 [27](27-agent-platform.md)～[30](30-agent-security-evaluation.md)。

| ID | 阶段 | Depends | 任务 | 验收/证据 |
|---|---|---|---|---|
| N-A001 | A0 | ADR-0006 | 冻结 Task/Run/Event/Artifact 最小接口 | 版本化设计 + FakeHarness 示例；无生产 IO |
| N-A002 | A0 | N-A001 | 定义 Tool Gateway / Policy / Scope | `taskId`、`connectionScope`、`argumentsHash`、`deadline`、`approvalId` 合同 |
| N-A003 | A0 | N-A001 | Codex 适配方式与版本兼容矩阵 | Codex 协议不直接绑定 Nyala 领域模型 |
| N-A101 | A1 | N-104, N-A003 | CodexRuntimeManager PoC（优先用户手动指定二进制） | 本地启动、版本检测、崩溃隔离；没有 Codex 时 IDE 正常启动 |
| N-A102 | A1 | N-A001, N-A101 | Thread/Turn/Event Bridge + MockHarness | 流式、Interrupt、Resume、Backpressure、未知事件 |
| N-A103 | A1 | N-105, N-A002 | Schema/Index/Explain 只读工具 | 脱敏、限额、审计与拒绝路径测试 |
| N-A201 | A2 | P2, N-A102 | Task-first Workbench View | 任务进度、审批、失败、重启恢复 |
| N-A202 | A2 | N-A201 | Artifact 打开到 SQL Editor / Grid / Plan Viewer | `artifactId` 与连接上下文不串库 |
| N-A301 | A3 | P3, N-A103 | SQL Investigator | 可复查的 Plan 证据，稳定的 Eval 数据集 |
| N-A401 | A4 | N-A301 + 只读隔离 | 有界只读查询策略 | scope、approval、timeout、行数上限、外发控制验证 |
| N-A501 | A5 | N-A202 | Native Harness 对照实验 | 成本、性能、安全、维护权衡报告 |

**显式不做**：SQL MVP 不做通用 Shell Agent、自动执行生产写库、云端 Agent、全库上下文、默认上传数据或 Secret、用 Tauri 替换 Electron、未经用户同意下载 Codex。User Trust、License、Auth、供应链审查完成前，Codex 自动分发只是设计候选。

## 看板工作流

`Backlog -> Ready (AC 已写) -> In Progress -> In Review -> Verified -> Done`，Bug 再开 `Regression`。每一张 Done 卡至少链接 PR/提交、测试输出/截图、相关设计或 ADR 更新。
