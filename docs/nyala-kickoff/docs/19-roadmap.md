# 19 · 详细路线图与阶段出口条件

> 2026-12-29 更新 · [当前试用版](../PROGRESS.md) · [可勾选的 TODO](20-backlog.md#todo) · [验证记录](15-testing-performance.md)

## 路线摘要

**首个正式版发布前，只支持当前构建。** 工作台与 Rust 运行时配套交付。协议、配置和本地存储格式可以直接演进，按当前格式同步更新实现与测试。无需为旧预览版保留接口、双读双写、迁移脚本或跨版本测试矩阵。遇到无法识别的数据时保留原文件并提示处理。正式签名与公证留到准备对外发行时评估。

**当前试用 [1.0.0-rc.7 表数据统计与定位](../RELEASE-1.0.0-rc.7.md)。** 普通查询保持只读，写入仅对经确认的开发或测试环境开放。以[当前验收矩阵](15-testing-performance.md#p12-表数据统计与定位验收)和最终构建记录为准。

| 阶段 | 交付内容 | 使用者如何验收 |
|---|---|---|
| P2 · 正在试用 | SQLite 连接树、独立查询标签、基础结果面板 | 在两个标签分别查询不同库，切换时结果不串库。可翻页、取消长查询并继续执行 |
| P2 · 本机验证 | N-201 大目录分页 | 在 1,001 张表的库中独立展开视图与索引，加载末表、查看列，刷新后可再次分页 |
| P2 · 正在试用 | N-201 / N-202 工作区恢复 | 重启后恢复原来的活动连接、查询绑定和树位置。主动断开的库保持断开。连接失败时不改绑 |
| P2 · 已交付 | N-206 保存并恢复 `.sql` 标签 | 按 ⌘S 选择位置。重开时读入仍然打开的文件，核对原库并手动执行 |
| P2 · 已交付 | N-206 可选本地草稿，默认关闭 | 主动开启后重启可继续编辑。恢复后不自动执行，清空后重启不再出现 |
| P2 · 正在试用 | N-107 流式游标、N-205 虚拟表格 | 浏览 10 万行 × 20 列和 100 列，按需取数，停止后保留当前窗口，记录内存峰值 |
| P2 · 本机验证 | N-205 缓存内选择与复制 | 用键盘和鼠标选择区域，检查滚动后复制、带列名复制、重名列、NULL 和长整数。选区被淘汰时显示提醒 |
| P2 · 收尾 | N-207/208 桌面验收 | 验证键盘操作、读屏、取消和异常恢复 |
| P3 · 本机预览 | PostgreSQL 内置连接器、权限过滤与只读查询 | 浏览模式、表、视图、索引和列，生成 SELECT，检查跨库隔离、翻页、取消和断线 |
| P3 · 本机预览 | [SQL 补全、静态计划与完整导出](../../adr/0011-postgresql-tools.md) | 在真实库补全列名、查看 EXPLAIN 并导出 CSV 或 JSON |
| P4 · 本机预览 | N-401 MySQL | 验证连接、权限目录、单句只读、类型精度、取消、重新绑定、补全、执行计划和导出 |
| P4 · 本机预览 | [N-402 只读事务与断线恢复](../../adr/0014-transaction-ownership.md) | 三驱动独占原会话，显式提交和回滚。丢失提交回执后显示未知，手动重连不重复提交 |
| P4 · 本机预览 | [N-403 本地查询历史](../../adr/0015-query-history.md) | 支持检索、收藏和删除，默认关闭。仅记录执行信息或脱敏结构，清空后旧查询不再出现 |
| P4 · 本机预览 | [N-404 安装升级与恢复](../../adr/0016-macos-upgrade-recovery.md) | macOS arm64 分步打包安装、失败回滚、上一版切换、中断恢复与保留数据卸载 |
| P4 · 安装验证 | [N-405 原生打包](../../adr/0017-native-preview-packaging.md) | Windows x64 和 macOS arm64 分别验证当前构建的安装、启动、查询、退出与卸载 |
| P4 · 同步演练 | [N-406 Code OSS 1.151.1](../../../nyala/upstream-compatibility.md) | 保留上游祖先，核对冲突、扩展 API、服务来源、安装包和三库回归 |
| P5 · 已交付，可选启用 | 数据库 AI 与 Codex 接入 | 用一条慢 SQL 核对索引建议，能追溯到表定义和执行计划节点，能拒绝建议或修改草稿 |
| P6 · 内部验收 | [1.0.0-rc.1](../RELEASE-1.0.0-rc.1.md) | 在同一主线提交验证双平台、三库与 Codex。记录性能、风险、回滚点和校验和 |

### P12 · 1.0.0-rc.7 表数据统计与定位

对表或视图按需统计行数，按批次和行号浏览整表或当前筛选范围。见[第十二阶段任务](20-backlog.md#p12-表数据统计与定位)与[ADR 0030](../../adr/0030-table-navigation.md)。

### P11 · 1.0.0-rc.6 全表筛选与排序

通过数据页在三库查找匹配记录，多列排序、翻页并导出匹配行。见[第十一阶段任务](20-backlog.md#p11-全表筛选与排序)与[ADR 0029](../../adr/0029-table-filters.md)。

### P10 · 1.0.0-rc.5 表数据导入与导出

在现有表上完成本地 CSV 和 JSON 导入、映射、逐行检查、预览和事务提交，再从表页按只读会话导出整表。见[六项任务](20-backlog.md#p10-表数据导入与导出)和[设计决策](../../adr/0028-table-transfer.md)。

### P9 · 1.0.0-rc.4 结构设计器

在表格写入基础上增加单次授权的表、列、键、索引与视图设计。先预览实际 SQL，再在隔离环境验证权限、方言与恢复。见[六项任务](20-backlog.md#p9-结构设计器)和[设计决策](../../adr/0027-schema-designer.md)。

### P8 · 1.0.0-rc.3 受控写入

从只读工作台增加独立的手动写事务和表格编辑。先验证生产保护、DML、事务和断线行为，再验收编辑、冲突处理、资源开销与原生安装。见[六项任务](20-backlog.md#p8-受控写入)和[设计决策](../../adr/0026-transactional-writes.md)。

### P7 · 1.0.0-rc.2 数据库工作台

在 1.0.0-rc.1 的只读基础上完成[六项计划](20-backlog.md#p7-数据库工作台)。先实现目录、编辑和结果模型，再接入脚本，最后做安全、体验与[安装验收](15-testing-performance.md#p7-工作台验收)。以同一主线提交的本机和托管原生验证记录判定。沿用内部试用范围，不签发公开版本。

每轮只选一个能独立试用的功能。先做后台测试，再按 [SQLite 试用约定](../../adr/0009-sqlite-preview.md) 打包安装，复测安装版。使用者确认后再推进下一轮。沿用 VS Code 的交互和设置，数据库操作参考 DBeaver，SQL 统一交给 Rust 运行时执行。

### 数据库 AI 的边界

按本轮确认的范围，[SQL Assistant](../../adr/0018-sql-assistant.md) 一次覆盖 P5.1 静态性能诊断和计划对比、P5.2 可选 MCP 与 Codex、P5.3 有依据的查询和索引建议、P5.4 自然语言生成 SQL、P5.5 结构问答、P5.6 结果统计、错误诊断与方言转换。先预览并授权，草稿始终由人审阅。

调用方向为 **Codex → 本地 MCP → Nyala**。首版工具只读取用户授权的证据快照，或创建待审草稿。用户在 Nyala 检查差异并决定是否执行。无 Codex 时手动查询照常可用。AI 不作为 SQL 工作台或 1.0 发行的前置条件。

## 初期版本与投入估算（历史参考）

下表保留最初的阶段编号与工期估算。试用版按上方路线和 [TODO](20-backlog.md#todo) 推进。

| 阶段 | 版本/主题 | 主要成果 | 建议投入 | Exit Criteria |
|---|---|---|---|---|
| P0 | 0.0 · OSS Bootstrap | 官方基线启动、品牌身份、Hello Contribution | 1–3 周 | Electron 可复现启动 + UI 命令 |
| P1 | 0.1-alpha · SQLite Runtime | Rust Sidecar、RPC、SQLite 查询/元数据 | 2–4 周 | headless Rust SQL 端到端测试 |
| P2 | 0.1-beta · SQL Workbench | Connections、Query Editor、Result Grid、Draft | 3–6 周 | 完整 SQLite UI 任务闭环 |
| P3 | 0.2 · PostgreSQL & Language | PG、元数据补全、Explain、导出 | 3–5 周 | PG 真实数据库稳定闭环 |
| P4 | 0.3 · Stability | MySQL Preview、事务、断线恢复、发行 | 3–6 周 | Preview 可供自己日常使用 |
| P5 | 0.4 · Deepening | SQL 性能实验 / 最小 Agent | 按需 | 可复查的实验闭环 |
| P6 | 1.0 候选 | 文档、发行、上游升级测试 | 由风险决定 | 上游升级 + 多 OS 质量门禁 |
| EX | Tauri/瘦身实验 | 独立 PR/报告，不强制合入 | 独立时间盒 | 定量报告与 ADR |

## v1.1 阶段状态（历史快照，截至 2026-11-01）

> 状态以 Git/PR/真实测试为准，本表只是快照；证据来源为 [PROGRESS](../PROGRESS.md)、[`nyala/upstream-compatibility.md`](../../../nyala/upstream-compatibility.md) 和 PR #8/#11/#14–#18。本设计修订没有重新运行编译、Electron 冒烟或 SQL 执行。

| 阶段 | 当前状态 | 是否阻塞下一阶段 |
|---|---|---|
| P0 | 基本完成：1.142.0 macOS Electron Smoke 通过；1.143.0 Windows 原生冒烟 PASS 12/12（PR #24），Reload/Dispose 单元测试已合入（PR #23）；主线 17 步冒烟的两条出站路径修复已随 PR #34（`2b73f20285c`）合入，Windows 17/17 PASS；Linux/macOS 未用 1.143.0 复跑 | 核心 smoke 闭环必须补，不能当发行通过 |
| P1 | RPC v1.0 可执行合同已合并（`nyala/rpc/v1`）；Rust Runtime N-101/N-102（PR #25）与 N-104 SQLite Profile/Session（PR #33，`195475b84b3`）已合入；N-103 Electron Main Supervisor（PR #35，squash `24c3cc7aa23`）已合入；N-105/N-106/N-109 已随 PR #37（squash `b9f00ff4326`）合入（metadata、查询执行与只读强制）；N-107 部分、N-108 已随 PR #41（squash `e90619d396b`）合入；N-110（TS/Rust 生成合同 + CI 漂移检查）已随 PR #39（squash `113a170be69`）合入 | P2 正式接入之前至少要有真实 RPC 和查询结果 |
| P2–P4、P6 | 未开始 | 按各自 Exit |
| P5 | 仅有 Agent 设计研究（[27](27-agent-platform.md)–[30](30-agent-security-evaluation.md)），无实现 | **不得阻塞 P1–P4** |
| EX | 不纳入主线 | 独立 ADR，受控时间盒 |

### P0 收尾（N-R01～N-R02）

- **P0-R1**：以 Code OSS 1.143.0 为基线运行真实 Electron 开发态启动，验证 Command Palette、Connections View、StatusBar、Split Editor、Extension Host、最小 Webview，记录平台/Node/npm/commit/日志。**状态**：Windows 11 已完成（PR #23/#24）；Linux/macOS 未复跑。
- **P0-R2**：Nyala View 的 Reload Window / Dispose 自动化回归（重复注册、泄漏、状态恢复、错误态）；环境不允许时标 BLOCKED 并保留门禁，不用旧版本 smoke 代替。**状态**：已完成（PR #23，`nyalaBootstrap.test.ts` 8 passing）。
- **P0-R3**：`nyala-ci.yml` 中的 `nyala:validate-product`、`nyala:validate-rpc` 与 TypeScript 基线需要真实 runner 运行；计费或额度失败记 BLOCKED，在此之前依靠人工 PR + 本地证据。**状态**：已解除（2026-10-30），四个 required checks 在每个 PR 上真实运行。

## P0（0.0）拆分

**P0.1** 固定 `microsoft/vscode` 1.142.0 Tag / Node 24.18.0 / npm；验证原生 Code OSS 启动（**真实构建之前不能宣称成功**）。

**P0.2** 独立 product.json 品牌、用户数据目录、Scheme、CLI/图标策略；外部云服务/默认 Copilot 审计。

**P0.3** Hello Contribution、Command Palette、View、Status Item；最小改动上游入口；写源码学习笔记。

**P0.4** 开启 lint/build/test P0 质量门禁、原始功能回归、patch ledger；记录第一版包尺寸基准（若已能打包）。

Exit：空工作区 Electron 启动、原生编辑器/命令可用、Nyala 命令可用、产品身份基本隔离。

## P1（0.1-alpha）拆分

**P1.1** Rust crate + Supervisor + stdio Length-prefixed RPC；hello/version + health + error。

**P1.2** SQLite ConnectionProfile/Session，open/test/close，凭证与路径安全（SQLite 不涉及密码）。

**P1.3** SQLite metadata + query execute SELECT1 + invalid SQL + read-only/DML guard。**已合入**（N-105/N-106/N-109，PR #37）：`metadata.listObjects/describe`、`query.execute/getState`、`result.fetchPage/release` 与只读强制在 Rust Runtime 内实现并有 headless 证据（DML / DDL / 带副作用语句均被 SQLite 只读模式拒绝）；剩余项见下一行。

**P1.4** ResultHandle/fetchPage/release、cancel/timeout、异常子进程重启与未知执行状态。分页句柄、release、timeout 中断、分页的帧上限保护已随 P1.3 落地；`query.cancel` 对运行中执行的真实中断、`cancel_requested` 与 `unknown` 已随 PR #41（squash `e90619d396b`）合入；单行超过一帧的报错位置已由 PR #43（squash `db514f8837e`）修正；SQLite 只读流式游标已在本机分支进入试用。

Exit：不通过 UI 也能跑集成测试；Rust 内核可复用，RPC 编解码/生命周期通过测试。

v1.1 细化：P1.1 的 Rust crate 独立于上游 `cli/`，帧格式、方法与错误码以 [`nyala/rpc/README.md`](../../../nyala/rpc/README.md) 为准，stdout 只承载协议帧。Exit 要求一条可重复的 headless E2E：启动 sidecar → 握手 → 打开临时 SQLite → `SELECT 1` → 分页 → 释放 → 关闭 → 进程退出；并覆盖半包/粘包、帧超限、协议 major 不兼容、进程被杀与只读拒绝的负向测试。没有真实运行证据不能关闭 P1。

## P2（0.1-beta）拆分

**P2.1** SQL Connections Tree 与加载/错误/Refresh 状态。

**P2.2** 查询编辑器、连接绑定和执行命令已进入试用。显式文件保存和可选本地草稿分别交付，详见[使用说明](../../adr/0009-sqlite-preview.md)。

**P2.3** [结果表格](11-result-grid.md)已支持虚拟行列、按需取数和有上限的缓存。

**P2.4** UI 与 RPC 连通、E2E：SQLite Query 完整闭环、分屏独立连接、安全测试。

验收时需离线完成 SQLite 查询与文件重开。只有主动开启草稿后才恢复未存盘的正文，恢复后核对上次绑定的数据库，手动执行。

## P3（0.2）拆分

**P3.1** PG TLS/Auth、metadata、Cancel/Timeout、Read-only。

**P3.2** 已接入 Monaco 原生元数据补全。独立语言服务、格式化和诊断后续评估。

**P3.3** 已提供 PG 静态计划树。暂不开放 `EXPLAIN ANALYZE`。

**P3.4** 已支持完整结果 CSV、JSON 导出和真库验收。跨平台性能基准待补。

Exit：PG 多窗口/多 Tab、不串连接；典型真实 SQL 可编辑执行和对比结果。

## P4（0.3）拆分

**P4.1** MySQL 8.4 只读连接、TLS、目录和查询已进入本机预览，见[能力表](09-drivers-metadata.md#mysql)。同一阶段扩展表名、字段补全、静态 EXPLAIN 及 CSV / JSON 导出，复测 PostgreSQL 和 SQLite。

**P4.2** 本机预览已覆盖只读事务绑定、提交、回滚、断线恢复及控制请求期间的退出保护。查询历史已提供本地检索、隐私设置、关闭与清除。运行中的普通查询在关闭最后一个标签、重载、退出或切换工作区前需要[明确确认](../../adr/0008-n203-query-execution.md)，默认继续运行。

**P4.3** macOS arm64 本机临时签名预览支持安装、升级与恢复。N-405 补齐 Windows 原生包及双平台验证。N-406 演练同步 Code OSS 正式标签，只回归同步后的当前产品。

Exit：错误/连接损坏/关闭/恢复行为明确，起码一个平台可持续日用。

## P5–P6 与实验

P5 按上方六项合并验收，沿用查询工作台和本地 Rust 运行时。P6.1 修复查询生命周期，P6.2 审查安全、隐私、依赖与许可，P6.3 运行压力及长稳测试，P6.4 演练稳定标签同步，P6.5 准备产品身份和安装恢复，P6.6 基于受审主线打包、安装、回归与归档。按[验收矩阵](15-testing-performance.md#p6-内部候选版)区分工程验证与公开发行决策。

## v1.1 Agent 轨道 A0–A5（历史提案）

下表仅保留早期研究方案。当前接入方向见[数据库 AI 的边界](#数据库-ai-的边界)，不计划在 Nyala 内启动或管理 Codex。

[ADR-0006](adr/0006-no-default-ai.md) 继续有效：Agent 不进入 SQL MVP 的交付门槛。下表只规定进入条件，相关 ADR [0007](adr/0007-sql-first-task-first-workspace.md)、[0008](adr/0008-optional-codex-app-server-adapter.md) 仍为 Proposed。

| 轨道 | 进入条件 | 范围 | Exit |
|---|---|---|---|
| A0 Domain Contracts | 可与 P1 并行少量设计 | Task/Run/Artifact、Harness Adapter、Tool Gateway 与审批协议草案；Mock 测试草案 | ADR 评审通过，不改变 SQL 主线优先级 |
| A1 Read-only PoC | P1 Runtime 稳定 + Connection Scope 可用 | Fake Harness + 可选 Codex app-server；只读 metadata/静态 Explain；流式任务与取消 | Harness 可插拔，没有 Codex 二进制时 IDE 正常启动 |
| A2 Task Workspace | A1 事件语义稳定，P2 SQL UI 可用 | Task Timeline / Artifact / Approval View | SQL Proposal 可作为 EditorInput 打开 |
| A3 SQL Investigator | P3 PG Explain/Schema 可用 | 慢查询、索引分析与 SQL 草案 | 可复查证据，准确率/风险率可量化 |
| A4 Safe Executor | Policy + DB 权限 + 审批经实测 | 有界只读 SQL 执行；写操作另立 ADR | 越权/注入/未知状态负向测试通过 |
| A5 Harness Research | A2 稳定 | Native Harness 与 Codex 对照实验 | 有对照数据，不以重写 Codex 为目标 |

范围门：A0 可以现在写设计；A1 及之后不抢占 N-101～N-207 的主线。

## Sprint 模板（建议 2 周）

- 第 1 天：按 Exit Criteria 只选 1 个垂直故事 + 1 个 IDE 学习点。
- 中期：先完成可执行代码与测试，再考虑重构。
- 最后：录制/描述 Demo、更新 ADR/Issue、写“学到了什么”和性能/缺陷证据。

## 停止范围蔓延规则

当前阶段没达到 Exit，除安全关键 Bug 外不接受跨阶段功能。新增复杂需求必须注明替代了哪个低优先级任务；不是把 Roadmap 改得更长就算规划。
