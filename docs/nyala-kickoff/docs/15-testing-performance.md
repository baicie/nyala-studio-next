# 15 · 测试矩阵、性能与故障注入

## P12 表数据统计与定位验收

- P12.1 和 P12.2 通过三库样例与单测核对无条件和筛选计数、零行、参数顺序、标识符、超出安全整数的计数、单值形状、主动取消与资源释放。
- P12.3 和 P12.4 验证从第 1 行和任意行读取、末批、越界、批量切换、前后翻页、短帧、重载和数据变化。核对一次跳转只读目标窗口。
- P12.5 验证失败、断线、迟到响应、写入隔离、导出全部匹配行、中文和键盘。用独立连接核对三库原始数据。
- P12.6 经独立审查合入主线，基于同一提交在 macOS arm64 和 Windows x64 验证安装版。复测压力、启动、三库、Codex、依赖和回滚点，证据归档到提交对应的验收包。

## P11 全表筛选与排序验收

- 在 SQLite、PostgreSQL、MySQL 隔离库验证类型绑定、空文本、NULL、多条件、排序、跨页、清除和导出内容。覆盖错误和恶意输入。通过只读连接核对原表未改。
- 组件测试覆盖取消与错误、失效、分页状态、写入入口和资源释放。安装版验证中文映射、筛选与结果提示。
- 分支与主线分别运行基线、macOS 和 Windows 安装工作流，验证跨页范围。主线复测三库、Codex、压力、启动、依赖和恢复。

## P10 表数据导入与导出验收

- P10.1 至 P10.3 覆盖 BOM、中文、引号和换行、NULL、空字符串、默认值、重复字段、整数精度、类型错误、重复主键、手动映射和超限拒绝。导入只有在整个文件校验通过后才能进入草稿。
- P10.4 覆盖未保存提醒、预览前禁止写入、授权期间目录变化、取消、事务提交、冲突整批回滚及结果未知保护。使用 SQLite 临时文件和 PostgreSQL、MySQL 回环夹具。区分原生确认框测试应答和实际运行时写入。
- P10.5 检查导出包含非当前页数据，格式和数据完整，取消、超限和断线时不发布残缺文件。验证结果句柄及临时上下文释放。
- P10.6 同一主线重建 macOS arm64 与 Windows x64，安装版覆盖导入后取消并复查数据库、105 行跨页导出、目录和只读查询。复测中文、三库、MCP、真实 Codex 和压力用例。按内部试用边界记录每项证据，跳过正式签名、公证和旧版兼容。

## P9 结构设计器验收

- P9.1 覆盖失效会话、错误窗口、受保护目标、事务占用、SQL 不匹配、取消和重复应用。双平台安装版验证从连接树进入、预览、保持只读及实际未建表。
- P9.2 至 P9.5 用隔离的 SQLite 文件和两个回环服务验证建表、默认值、主键、字段、索引、唯一性、外键、视图和删除。分别核对预览与实际元数据，拒绝不支持的操作。覆盖权限拒绝、重复列失败及后续可用性。
- P9.6 验证断线和提交结果未知的处理，记录性能与版本风险。按同一主线 SHA 核验双平台安装、三库、助手和 Codex。区分真实数据库结果、测试驱动的原生按钮应答与人工检查。签名、公证和旧版兼容标记 NOT RUN。

## P8 受控写入验收

- P8.1 验证常规通道只读、原生授权默认取消、开发和测试选择、生产标记拒绝，跨标签、跨窗口和过期会话不得写入。复查 DML 未勾选、Escape、Enter 与 macOS Cmd+D 不得误写。
- P8.2 与 P8.3 在 SQLite 临时文件、独立 PostgreSQL 和 MySQL 夹具核对三种 DML、绑定、行数、提交、回滚和保存点。拒绝多句、无条件更新和删除、非事务表。在 SQLite 的 REPLACE 和 IGNORE 表上制造唯一约束冲突，确认更新和插入都被拒绝且原行不变。断线或丢失提交回执不得重试。
- P8.4 与 P8.5 核对主键、类型、草稿编辑与放弃、NULL 和空文本、增删行、SQL 及前后值预览、并发变化与整批回滚。确认取消后不会提交，结果未知锁定重试。
- P8.6 检查缓存淘汰、宽表渲染、实包依赖与许可。基于同一主线提交执行双平台原生安装、三库与 Codex 测试。记录 PASS、FAIL、BLOCKED、NOT RUN、摘要与回滚点，正式签名、公证与旧版兼容不在范围内。

## P7 工作台验收

- P7.1 与 P7.2 验证三库目录、授权可见性、收藏及复制配置不带密码。检查分页和表页的列、索引、主外键、DDL、统计与刷新。关闭、断线和切换后释放资源。
- P7.3 验证升降序、重名列和 NULL 筛选、列设置、JSON 树、文本、四种格式复制与多结果，压力场景核对缓存上限。
- P7.4 在三个方言上验证格式化、诊断、悬停、跳转、模板与嵌套补全。绑定包含引号和分号的值，核对实际数据库结果，检查错参和日志。
- P7.5 在隔离库运行[脚本](../../adr/0023-readonly-workbench.md)，覆盖选区、全文、语法歧义、只读拒绝、两种遇错策略、耗时、取消及断线不重放。
- P7.6 核对键盘、主题、中文、启动与内存、实包依赖和许可。审查合并后核对相同 SHA 的 macOS 与 Windows 原生包，安装、查询、恢复、卸载，复查三库与 Codex。记录 PASS、FAIL、BLOCKED、NOT RUN、校验和、回滚点和脱敏证据。跳过正式签名、公证、旧版兼容。

## P6 内部候选版

| 子项 | 操作和通过条件 |
|---|---|
| P6.1 | 用挂起的桥接回执重现切换、释放、关闭与恢复。相同编号不能串到新进程。SQLite 中超时先发生时，迟到的取消或会话关闭不能吞掉 QUERY_TIMEOUT |
| P6.2 | 检查身份、默认网络、凭据和历史。分别记录全工作区、生产工作区、独立锁与实包组件，保存 Rust 审计和许可证例外。扫描有告警须明确标出，公开发行另审 |
| P6.3 | 在 macOS 对同一应用执行 10 次全新进程和配置启动，保留系统页缓存。循环 100 次连接，打开 30 个查询标签，按需浏览 100 万行 × 20 列、10 万行 × 100 和 200 列，分页查看 1 万张表。验证缓存边界与清理。另对同一 Rust 进程连续运行至少 8 小时，每分钟在新会话执行 SQLite 查询、计划与释放，检查进程、资源余量和正常退出 |
| P6.4 | 按[兼容记录](../../../nyala/upstream-compatibility.md)在独立索引重演真实冲突并比对完整树。主线跑 sync 套件，覆盖 Node、Chromium、桌面和 Web |
| P6.5 | 核对程序、运行时、包收据与许可清单。Windows 额外注入切换后自检失败，核对原目录、用户资料和卸载信息，重试后卸载 |
| P6.6 | 复核主线 SHA、双平台安装查询卸载及本机安装。SQLite、PostgreSQL、MySQL 以隔离库验证。Codex 使用合成证据和独立授权，核对六类任务与草稿。确认备份与归档摘要，排除秘密、原始授权和用户配置 |

完整压力测试用 `node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --app "/Applications/Nyala Studio.app" --stress --evidence <新目录>`。快速样本用 `--stress-quick`，不得代替全量验证。启动终点为工作台和测试接口就绪。按运行环境记录原始测量值。按 PASS、FAIL、BLOCKED、NOT RUN 分列结论，缺失运行器或证据不能计为通过。

## P5 SQL 助手

按 [ADR 0018](../../adr/0018-sql-assistant.md) 使用独立测试配置和合成夹具。快照与响应只在临时目录交换，回归档案排除连接资料、用户提问、授权目录、终端原始日志和剪贴板内容。

| 项目 | 验收方法 | 判据 |
| --- | --- | --- |
| P5.1 计划 | 三种方言的 `nyalaPlanAnalysis` 测试，安装版 SQLite 运行 `scripts/nyala/smoke-sqlite.ts --app <app> --assistant` | 计划节点有编号，静态成本和实测耗时区分，基线对比能辨别索引查找与扫描 |
| P5.2 MCP | `node --experimental-strip-types scripts/nyala/smoke-assistant-mcp.ts --runtime <binary>`，授权生命周期单测，另用已登录的 Codex CLI 处理模拟请求 | 只列两个工具，拒绝额外参数、跨授权引用、过期、撤销、重放。新会话和源文档更改使旧请求失效。撤销时目录已删除可正常结束，无法确认清理结果时报告失败 |
| P5.3 优化 | 独立构造慢查询与对照索引，分别预热并取多次中位数，核对有序结果。桌面测试拒绝及编辑候选，分屏时检查问题和草稿同步 | PostgreSQL 跨模式同名表需确认归属，缺少或冲突的模式信息不能触发误标或索引草稿。建议能定位到表结构和计划节点，不能断言缺少二级索引。打开草稿不绑定连接，运行次数不增加 |
| P5.4 生成 | 选表并输入自然语言问题，核对 MCP 响应与草稿 | 桌面和 Rust 均拒绝生成 SQL 或结构问答的空白问题。不把当前编辑器 SQL 或整库目录附带给模型。缺失 SQL、伪造引用或超限时拒绝 |
| P5.5 问答 | 明确选表，检查结果只含授权的结构与限制 | 无原始注释、默认值、任意类型声明或凭据字段，未提供的关系标为未知 |
| P5.6 分析与转换 | 结果窗口、失败和未知状态、不同方言及占位符 | 统计不含原值，诊断不含原始报错。同方言、无法脱敏及多语句转换拒绝 |

原生安装测试在 macOS 和 Windows 安装后直接启动随包的 MCP 子命令。桌面回归另外覆盖 SQLite、PostgreSQL 和 MySQL。人工或本机独立运行真实 Codex 集成验证，CI 不使用模型凭据。

## 测试金字塔

1. **Rust 单元**：Driver Capabilities、状态机、SQL Value 类型、错误归类、授权策略。
2. **Rust 集成**使用真实 SQLite 文件以及隔离的 PostgreSQL、MySQL 临时实例，验证只读、权限、取消与超时。写事务另行验收。
3. **协议测试**覆盖当前 TS/Rust 合同一致性、不支持版本的拒绝、帧边界、错误与通知序列、半包、超长帧和进程退出。
4. **Workbench 单元**：Editor QueryContext、连接树模型、Commands、ResultPageCache、Grid Selection。
5. **桌面 E2E**：真实 Electron 窗口启动、操作 UI、SQL 完整闭环、恢复、异常与扩展激活。
6. **发行测试**：安装卸载、签名、更新、独立用户数据目录、不同 OS/ARCH。

首发前按[当前构建](19-roadmap.md#路线摘要)验收，不要求旧客户端、旧存储格式或预览版间的读写测试。保留已完成的历史测试记录。macOS 本机继续验证临时签名和包完整性，正式签名、公证不纳入预览验收。

## 双平台原生安装

按 [ADR 0017](../../adr/0017-native-preview-packaging.md) 分平台记录构建提交、包和实际安装结果。原生运行缺失时记录 BLOCKED 或 NOT RUN。跨平台夹具测试只能证明检查逻辑。

| 场景 | 通过条件 |
|---|---|
| 包校验 | 拒绝错误架构、DLL、损坏文件、错误产品或提交、目录链接与影响隔离的便携数据 |
| 运行时 | 包内引擎就地启动，缺失时拒绝开发路径回退。核对实际工作台文件路径，以独立配置查询两个真实 SQLite 文件后正常退出 |
| Windows x64 | 当前用户安装、注册、可执行文件与关键资源摘要通过。运行事务、历史和大目录测试。调用原生卸载器后注册和托管文件消失，其他文件与测试设置保留 |
| macOS arm64 | 验证本机临时签名，使用独立安装根和真实用户配置哨兵验证卸载，记录系统或私有模拟废纸篓。随后在本机正常安装并回归三库 |

## macOS 安装升级与恢复

[N-404](../../adr/0016-macos-upgrade-recovery.md) 使用 Apple Silicon、仓库指定的 Node.js 和 Xcode 命令行工具。在根目录运行 `node --experimental-strip-types --test scripts/nyala/macos-*.test.ts`。仅在临时目录中注入故障、测试回退和模拟废纸篓。真实安装不运行破坏性场景。

| 场景 | 必须验证 |
|---|---|
| 包与命令 | 旧提交、摘要不符、破坏签名、错误架构和未知应用被拒绝。拒绝链接、运行中应用及后台进程、相邻便携数据、并发写入、未确认卸载 |
| 安装与回滚 | 初装、连续升级、同包重试、上一版切换。复制、冒烟、打开失败均还原安装前的应用和备份。保留配置哨兵文件 |
| 中断恢复 | 子进程在复制中、切换后、验证通过后和恢复中收到 SIGKILL。重复恢复两次，核对版本和目录身份，不重复打开。外来替换保持原样。卸载中断后仅续办已确认的操作 |
| 实包演练 | 临时根使用旧版和新构建的有效签名包。注入冒烟与打开失败、验证原包恢复，再升级并运行真实 SQLite 冒烟，切回旧版，验证备份和模拟卸载 |
| 安装版 | `--build-only` 后退出旧版，`--install-only`，用 `--status` 检查当前提交、备份及空闲状态。核对应用和引擎签名。确认安装器未修改用户文件。用当前构建和独立配置验证重启、隐私、三驱动查询、事务和历史 |

## SQLite 桌面第二阶段验收

| 场景 | 检查方法和判据 |
|---|---|
| N-201 大目录 | 连接服务与树测试覆盖完整目录、分组游标、重复请求、失败重试、刷新和断开后的迟到回复。运行 `smoke-sqlite.ts --large-catalog`，核对 1,001 张表、视图、索引、末页展开及刷新后再次加载 |
| N-205 选区与复制 | Chromium 覆盖反向拖选、键盘扩选、横纵滚动、缓存淘汰、切换结果、空串及缺失单元格。macOS 上显式启用 `smoke-sqlite.ts --grid-copy` 核对单格、区域、带列名快捷键和工具栏复制。该参数会改写系统剪贴板。另用 `--large-grid` 验证两种宽度的十万行连续浏览 |

## 阶段最小矩阵

| 用例 | SQLite P1 | PostgreSQL P3 | MySQL P4 |
|---|---|---|---|
| connect/open/close | 必需 | 必需 | 必需 |
| SELECT 1 / invalid SQL | 必需 | 必需 | 必需 |
| readonly/DML/DDL | 必需 | 必需 | 必需 |
| metadata permissions | 必需 | 必需 | 必需 |
| timeout/cancel | 必需（能力限定） | 必需 | 必需（能力限定） |
| disconnected in-flight | 必需 | 必需 | 必需 |
| DECIMAL/BIGINT/NULL/TIME/BLOB | 基础 | 完整 | 完整 |
| TLS/certs | 不适用 | 必需 | 必需 |
| 补全与静态 EXPLAIN | 后续 | 必需 | 必需 |
| CSV / JSON 完整结果导出 | 后续 | 必需 | 必需 |
| 多结果集 | 后续 | 协议明确 | 驱动明确 |

## 查询历史与隐私

对应 [N-403](../../adr/0015-query-history.md)。沿用下方的隔离网络库命令，开启 `--history`。SQLite 使用 `node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --transactions --history --app "/Applications/Nyala Studio.app"`。所有数据均为测试生成。不要把真实凭据作为 SQL 探针。

| 范围 | 验收条件 |
|---|---|
| Node | 三方言字符串、数字、绑定变量、注释及模糊输入脱敏。执行去重、迟到通知、Unknown 和 Interrupted、版本校验、外部清除、过期、条数及字节限额 |
| Chromium | 仅本地用户授权，首次确认可取消。检索日期、指纹、连接，收藏与单条删除，关闭详情时清理。切换到仅执行信息及关闭时不残留原预览 |
| SQLite 桌面 | 默认关闭，按结构、指纹与日期筛选，验证收藏、删除、取消清空、重载不执行、降级清除文本、清空后仍可记录、关闭后重载不回填 |
| PostgreSQL 和 MySQL | 每个驱动用 A、B 两个同名表分别执行含测试字面量的查询。验证按连接筛选、结构与详情、清空且保持设置，核对请求身份与日志、配置文件 |
| 真实进程重启 | 隔离的同一工作区连续启动三次，不使用扩展测试的内存存储。每次退出后只读核对本地历史键，首轮仅见脱敏结构，关闭后键消失，再次开启无旧条目，无自动执行 |

## 只读事务与断线恢复

[N-402](../../adr/0014-transaction-ownership.md) 先运行 Rust 工作区、Nyala Node 与 Chromium 套件。下方两组网络库命令已开启 `--transactions`。SQLite 使用 `node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --transactions --app "/Applications/Nyala Studio.app"`。开发版省略 `--app`，设置 NYALA_RUNTIME_PATH 指向对应的调试引擎。每次使用新证据目录。故障注入仅用于临时回环夹具，不可指向用户连接。

| 场景 | 验收条件 |
|---|---|
| 协商与归属 | 未协商事务能力时拒绝事务操作。拒绝缺失或过期身份、其他标签、其他会话、嵌套开启、重复结束。控制未完成时拒绝并发操作 |
| 只读与资源 | 独立写者改变真库，原事务重复读取保持快照，结束后可见变化。验证 SQLite 流式游标释放及事务内超限。失败或取消后只能回滚，关闭会话释放资源 |
| 桌面操作 | 会话被原查询标签独占，其他连接可用。两次读取后提交，失败后回滚，关闭所属标签释放。工作区不恢复原事务 |
| 查询中断 | MySQL 与 PostgreSQL 在事务读取中断开连接，提示丢失，新会话须手动绑定 |
| 提交回执丢失 | [回环代理](../../../scripts/nyala/commit-fault.ts) 观察到数据库成功响应后截断传输。核对提交结果未知、禁止执行、确认警示、重新绑定后无自动查询，COMMIT 计数仍为 1。另在 Rust 测试中模拟提交或回滚应答前工作线程丢失 |

## MySQL 只读预览验收

使用 [MySQL 8.4 临时夹具](../../../scripts/nyala/mysql-fixture.sh) 与[桌面脚本](../../../scripts/nyala/smoke-mysql.ts)，需 MySQL 8.4 完整二进制目录、OpenSSL 3 和仓库指定的 Node.js、Rust 工具链。仅操作新建的测试实例。使用独立账号和私有测试证书，不改变系统信任设置。

```sh
(
  set -eu
  unset DEBUG PWDEBUG
  export MYSQL_BINDIR="$(brew --prefix mysql@8.4)/bin"
  export OPENSSL="$(brew --prefix openssl@3)/bin/openssl"
  run_dir="$(mktemp -d /private/tmp/nyala-my.XXXXXXXX)"
  fixture="$run_dir/fixture"
  echo "$run_dir"
  scripts/nyala/mysql-fixture.sh start "$fixture"
  trap 'scripts/nyala/mysql-fixture.sh clean "$fixture"' EXIT
  NYALA_TEST_MYSQL_FIXTURE="$fixture" cargo test --manifest-path rust/Cargo.toml \
    --locked -p nyala-runtime --lib live_mysql -- --ignored
  node --experimental-strip-types scripts/nyala/smoke-mysql.ts \
    --transactions --history --fixture "$fixture" --app "/Applications/Nyala Studio.app" \
    --port 9362 --evidence "$run_dir/desktop"
)
```

| 套件 | 验收条件 |
|---|---|
| RPC 与驱动 | 老客户端未协商驱动时拒绝请求，未认证或未授权时错误脱敏。验证 TLS 校验、原会话取消、超时、只读事务、错误恢复和有界分页 |
| 真实目录 | 两个独立用户访问同名表。目录包含可见的数据库、表、视图、索引和列，未授权对象不出现。生成 SQL 的数据库和表名分别引用 |
| 桌面查询 | 选库后手动执行，验证双标签隔离、整数及定点数精度、日期、无时区时间、翻页、取消后重查和断线后手动重新绑定 |
| 权限与兼容 | 拒绝写入、多句脚本及未授权查询。未协商 `mysql.tools` 时 PostgreSQL 工具不能开启 MySQL 计划和导出。检查日志及隔离配置无测试密码，复跑 PostgreSQL 与 SQLite 兼容套件 |
| 表名与字段 | 同名表的建议必须来自当前绑定。验证显式库、别名、反引号转义、注释和连接失效，接受后执行 SQL |
| 静态计划 | 在原会话请求单条查询，检查 query_block、实际表名和无导出按钮。拒绝 ANALYZE，纯文本展示不可信条件。切换目标、取消、超限时无残留句柄 |
| 完整导出 | CSV 与带类型 JSON 各核对 4,501 行，验证超过网格缓存仍完整。不能导出计划、过期结果、其他会话的结果或覆盖现有文件 |

只归档脱敏结果。夹具、私钥、账号配置、日志与完整用户数据目录均不得上传。失败重试使用新的桌面证据目录。

## PostgreSQL 只读预览验收

范围见 [ADR 0010](../../adr/0010-postgresql-readonly.md)。在 macOS 仓库根目录运行，使用仓库指定的 Node.js、pnpm 依赖和 Rust 工具链。需安装 Homebrew PostgreSQL 17、OpenSSL 3，以及包含 `nyala.postgresql` 和对应 Rust 引擎的 Nyala Studio。桌面调试端口 `9361` 需空闲，可用 `--port` 更换。

```sh
(
  set -eu
  unset DEBUG PWDEBUG
  export PG_BINDIR="$(brew --prefix postgresql@17)/bin"
  export OPENSSL="$(brew --prefix openssl@3)/bin/openssl"
  run_dir="$(mktemp -d /private/tmp/nyala-pg.XXXXXXXX)"
  fixture="$run_dir/fixture"
  echo "$run_dir"
  scripts/nyala/pg-fixture.sh start "$fixture"
  trap 'scripts/nyala/pg-fixture.sh clean "$fixture"' EXIT
  NYALA_TEST_PG_FIXTURE="$fixture" cargo test --manifest-path rust/Cargo.toml \
    --locked -p nyala-runtime --lib live_postgres -- --ignored
  node --experimental-strip-types scripts/nyala/smoke-postgres.ts \
    --transactions --history --fixture "$fixture" --app "/Applications/Nyala Studio.app" \
    --port 9361 --evidence "$run_dir/desktop"
)
```

[夹具脚本](../../../scripts/nyala/pg-fixture.sh)在 `127.0.0.1` 的临时端口创建两个测试库和独立只读用户，随机 SCRAM 密码仅存放在权限为 `0600` 的测试文件中。子 Shell 退出时停止并清理集群，保留 `desktop/result.json` 和隔离配置供排查。异常中断后可对本次输出目录下的 `fixture` 再执行 `clean`。勿使用已有集群、真实凭据或上传整个临时目录。

| 套件 | 验收条件 |
|---|---|
| [Rust 真库测试](../../../rust/crates/nyala-runtime/src/postgres/tests.rs) | 显式运行 `live_postgres`，普通测试默认跳过。错误密码被拒绝且错误中不含密码。默认信任链拒绝自签证书，仅为测试连接器指定该证书后 `verify-full` 能连通，不修改系统信任 |
| Rust 数据与资源 | 核对只读事务、可见模式、目录分页、列描述、精确数值、日期、时区、空值和二进制。10,000 行可读，10,001 行及超预算结果明确拒绝。区分权限错误、超时和主动取消，随后可再次查询 |
| [安装版桌面回归](../../../scripts/nyala/smoke-postgres.ts) | 在隐藏窗口中更正密码并复用原配置。树按权限显示模式、表、视图、索引和列。生成带模式名的查询后等待手动执行。双标签同名表分别返回 A 和 B，105 行翻页不重复执行 |
| 补全隔离 | 在两个仅有部分字段相同的库间切换，接受表名及别名字段建议，验证生成的 SQL 和 A/B 数据。取消、刷新和迟到响应另有单元测试 |
| 静态执行计划 | 对含 pg_sleep(20) 的 SELECT 在十秒以内看到 Seq Scan 节点。对 UPDATE 请求计划被拒绝，旧树清空。另测嵌套节点、纯文本渲染及原文回退 |
| 完整导出 | 只加载 100 行时导出 4,501 行。核对 CSV 每个字节及 JSON 类型和顺序，原时间戳、结果标识及网格游标不变。另测取消、短写、到期、错代和异常游标 |
| 桌面异常与隐私 | 写入、越权读取和不受信任的 TLS 连接均被拒绝。取消后可重查。仅中断 B 库中 PID 和随机查询标记同时匹配的会话，执行转为 `unknown`，手动重连不重放。检查连接树、冒烟接口、日志和用户目录无明文测试密码 |

桌面脚本仅对本机环回连接显式选择 `disable`，使用内存密钥存储，不保存截图。系统钥匙串跨启动恢复、受信任远端 TLS、Windows 和异常断电后的临时文件处理需另行验收。各次实测结果记录在[项目进度](../PROGRESS.md)。

## SQLite 本地只读试用

2026-12-17，[PR #55](https://github.com/baicie/nyala-studio-next/pull/55) 合并前回归，macOS arm64。

| 用例 | 结果 |
|---|---|
| 同一会话暂停第一个游标，取消第二条运行中的查询，再读第一个游标并发起第三条查询 | PASS，Rust 工作区 181 项通过，格式及 Clippy 通过 |
| 主进程拒绝可写连接测试和打开请求，重跑脚本回收旧结果并保留使用中的结果 | PASS，查询执行和主进程通道两组 Node 测试共 73 项通过 |
| 合并修正后的安装版冒烟 | NOT RUN，本轮仅提交并合并，未替换本机应用 |

2026-12-16，macOS arm64，Code OSS 1.151.0。范围见 [ADR 0009](../../adr/0009-sqlite-preview.md)。

| 用例 | 结果 |
|---|---|
| Rust debug 构建、客户端增量构建及类型检查、冒烟脚本类型检查 | PASS |
| Nyala 单元与集成测试 | PASS，Node 262 项，Chromium 58 项 |
| [Electron 实库冒烟](../../../scripts/nyala/smoke-sqlite.ts) | PASS，11/11。双库绑定互不干扰，选区、当前语句、脚本与无效选区，100 + 5 行同次执行翻页，取消后重查 NULL 和 int64，重载重连，日志无 Nyala 错误 |
| N-107 [SQLite 流式游标](../../adr/0002-rust-runtime-workspace.md#n-107) | PASS，Rust workspace 180 项，fmt、Clippy、RPC 校验与生成物一致性。标准输入输出读完 100,003 行，覆盖旧游标重放、取消、超时、空闲释放读锁和写语句超限 |
| 2026-12-17 右键生成 SELECT | PASS，旧安装版复现额外的 `LIMIT 100`，开发版隐藏窗口 28/28。生成时未执行，手动执行后验证原文与目标库，保存文件也不含额外限制 |
| 2026-12-17 N-206 文件标签 | PASS，客户端与脚本类型检查、8 个文件 lint、Chromium 259 项。覆盖另存为、分屏共享、重读磁盘、加载失败后禁止写回和重试。开发版隐藏窗口 29/29，三份 SQL 保持顺序、手动关闭后不恢复、无自动连接或执行 |
| 空窗口重启 | PASS，草稿关闭，保存中文名文件后退出，外部修改，再启动同一配置。验证显示新内容、未修改、未绑定与零执行。隐藏模式默认使用内存存储，本次通过独立测试进程的加载钩子切换到普通磁盘存储 |
| 2026-12-17 macOS 关闭最后一个窗口后重新激活 | PASS，客户端类型检查和主进程 4 个文件 lint。隐藏开发实例保存 SQL，按 ⇧⌘W，修改磁盘内容，用测试钩子在同一进程触发 Electron `activate`。无文件夹和本地文件夹均复用原工作区，显示新内容、无绑定或执行。显式新建和 `window.restoreWindows=none` 均打开新工作区。NOT RUN，真实点击 Dock 可能抢焦点 |
| 2026-12-17 macOS arm64 `858a8c0f27a` | PASS，签名包隐藏窗口 8/8。右键表和名称含双引号的视图生成查询，显式执行后分别按 100、600、1,100、1,201 行推进，执行 ID 未变，最后一行正确。安装后 29/29，含窗口重载、显式关闭、文件保存与默认关闭草稿。两个测试实例均未显示或抢焦点。严格签名、图标、主进程、工作台和 Rust 引擎文件校验通过，常用配置启动就绪 |
| 本轮范围 | NOT RUN，Windows、Linux、远程工作区与全量上游测试。未改动 Rust 和 RPC，复用上轮相关验证结果 |
| N-205 [虚拟表格](11-result-grid.md) | PASS，客户端与冒烟脚本类型检查、6 个文件 lint、Nyala Chromium 256 项。覆盖连续取数、移出缓存后滚动定位、过期响应、停止读取和横向虚拟列 |
| 大结果开发版 | PASS，隐藏窗口 30/30。无限递归查询读取 600 行后停止。10 万行 × 20 / 100 列分别读取 201 / 501 批，滚动至右下角，缓存行数峰值分别为 4,000 / 2,341。窗口未显示、未抢焦点 |
| [活动栏](06-ui-ux.md) | PASS，Chromium 61 项。全新配置和旧版默认布局的 Electron 开发构建分别通过 12/12 项，含初次显示、图标顺序、重载检查。单测覆盖自定义布局、额外扩展与窗口覆盖 |
| [账户入口](06-ui-ux.md) | PASS，Nyala Chromium 232 项，覆盖新配置、已迁移布局与手动恢复。Electron 开发版 SQLite 17/17，启动和重载后均只显示管理齿轮。另在隐藏窗口中验证右键勾选 Accounts、重载后仍显示、再次隐藏 |
| [底部面板与结果标题](../../adr/0009-sqlite-preview.md) | PASS，Nyala Chromium 235 项，覆盖面板顺序、旧布局迁移、自定义布局、执行耗时和重新执行。Electron 开发版 SQLite 17/17，另用隐藏窗口检查 4/4，覆盖首次打开、7 行结果、切到 Output 再返回。分页 1–100 和 101–105 保留同一执行耗时 |
| [查询标签命名](../../adr/0007-n202-query-editor-context.md) | PASS，Nyala Chromium 238 项，覆盖分屏共享、关闭后不改号、名称冲突和序列化。Electron 开发版 SQLite 18/18，验证普通查询、同表重复生成 SELECT、后续新建查询与重载后的标签名 |
| [Output 通道选择](../../adr/0009-sqlite-preview.md) | PASS，Nyala 与 Output 的 Chromium 测试 256 项，含启用 GC 的资源回收测试。Electron 开发版 SQLite 20/20，验证下拉菜单两项、取消和重开完整列表、切换 Window 和运行时日志、重载恢复默认项，并核对实际输出模型 |
| [N-206 手动保存 SQL](../../adr/0007-n202-query-editor-context.md) | PASS，客户端和冒烟脚本类型检查、7 个变更文件 lint、Nyala Chromium 244 项。覆盖分屏、双库、失败重试、并发编辑、撤销与恢复、关闭确认、窗口销毁和序列化 |
| N-206 开发版 Electron | PASS，隐藏窗口 25/25。使用工作台文件选择框和临时 SQLite 文件，核对拒绝覆盖、中文文件名、生成 SELECT、另存为、再次保存、重载后 ⌘O、未绑定和零执行、重新选库执行、关闭取消及保存 |
| N-206 macOS arm64 安装版 `9b4645267aa` | PASS，本机临时签名通过严格校验，SQLite 桌面冒烟 25/25。另起进程复测 4/4，重开开发版保存的三份文件，正文一致，未自动绑定或执行。临时只读文件写入失败时原文和编辑均保留，恢复写权限后重试成功。测试窗口未显示、未抢焦点 |
| N-206 系统文件选择框 | NOT RUN，自动化在独立配置使用工作台简易选择框，避免弹出系统窗口。日常配置保持原设置 |
| [N-206 本地草稿](../../adr/0007-n202-query-editor-context.md) | PASS，客户端和冒烟脚本类型检查、8 个文件 lint、Nyala Chromium 251 项。验证默认关闭、分屏、工作区隔离、清空与读写并发、损坏文件、写入失败仍提示保存、已保存的文件不另存草稿 |
| N-206 草稿开发版 Electron | PASS，隐藏窗口 27/27。临时配置启用后恢复最后一次编辑的中文 SQL，保持修改标记，未绑定且执行次数为零。清空不改正文与已有文件，重载后没有复现 |
| N-206 异常退出 | PASS，分别启动临时文件夹和空窗口，等待第一版写入后继续编辑，在第二版写入前停止隔离测试进程组。用同一配置重新启动，验证恢复第一版、未绑定且无执行。空窗口再正常退出并重开，仍可继续编辑 |
| N-206 macOS arm64 `bba3ea96497` | PASS，签名包在原生设置中实测开关，工作区配置不能自行启用。关闭后磁盘草稿已清理，编辑正文仍在。文件夹与空窗口均通过异常退出复测。安装版严格签名校验、隐藏窗口 27/27，未显示或抢焦点。常用配置没有开启草稿，Rust 运行时就绪 |
| 桌面图标 `0cd553ce039` | PASS，三个平台资源与[原项目](https://github.com/baicie/nyala-studio/tree/62583c2d4ed751d56702649f5e83f289071abae6/src-tauri/icons)对应文件的 Git blob 一致。按安装版 `CFBundleIconFile` 读取 `Nyala Studio.icns`，与原件逐字节相同。NOT RUN，本次未打包 Windows 和 Linux |
| 首版查询面板变更的 9 个 TypeScript 文件 lint | PASS |
| 合入本地试用分支的 N-203 草稿文件 lint | FAIL，8 个文件仍有 19 项告警，包含测试分层、类型断言和本地化问题 |
| [macOS arm64 安装包](../../../scripts/nyala/install-macos.sh) | PASS，Rust release、桌面构建、产品与 RPC 合同检查、类型检查、4 个打包相关 TS 文件 lint、ShellCheck、Node 263 项及 Chromium 58 项 |
| 安装后启动 | PASS，本地临时签名通过严格校验。从 `/Applications/Nyala Studio.app` 启动后实库冒烟 11/11，退出测试实例后以普通配置启动，包内运行时握手成功。日志仍有已禁用的 Agent Host 连接报错 |
| 升级和失败恢复 | PASS，在临时目录模拟首次安装失败、升级失败、升级成功三种情况。实际安装为首次安装 |
| 其他平台、开发者签名与公证、对外分发、远端 CI | NOT RUN，本次仅为本机试用 |

## N-107 / N-205 大结果桌面实测

2026-12-16 · macOS 15.7.7，Apple M1，8 GiB，内置 APFS SSD。使用 `b73b93850d9` 的临时签名应用，Electron 43.8.13，Rust release 引擎和内置 SQLite 3.53.2。隐藏窗口为 1200 × 800 CSS 像素。在一次已启动的隔离会话内依次运行两组递归 CTE，生成整数列。没有清空缓存，也没有全表磁盘扫描。

```sh
VSCODE_SKIP_PRELAUNCH=1 node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --app "/Applications/Nyala Studio.app" --large-grid
```

| 数据量 | 首列表头可见 | 滚动到末尾 | 批数 | 缓存行数峰值 | DOM 行 / 数据单元格峰值 | 最后一格 |
|---|---:|---:|---:|---:|---:|---:|
| 10 万行 × 20 列 | 35 ms | 4,663 ms | 201 | 4,000 | 18 / 108 | 100019 |
| 10 万行 × 100 列 | 46 ms | 20,759 ms | 501 | 2,341 | 18 / 108 | 100099 |

**PASS**　签名包 30/30。首列计时从发出 ⌘Enter 到自动化观察到表头，包含驱动等待。滚动耗时单独统计，脚本在每批完成后检查上一批末行仍在视口，再滚到当前底部，最后横滚到最右端。页面始终沿用同一执行 ID。表中的 DOM 数量按每批到达时采样。

| 列数 | Rust RSS 初始 / 峰值 (MiB) | 渲染进程合计 RSS 初始 / 峰值 (MiB) |
|---|---:|---:|
| 20 | 4.9 / 28.5 | 1,023.8 / 1,149.0 |
| 100 | 10.1 / 54.9 | 1,495.0 / 1,495.0 |

测试按进程组使用 `ps` 在执行前、期间每 250 ms 和结束时采样。渲染进程包含整个工作台和测试开销，100 列测试开始前已达到本组峰值，结束时为 730.5 MiB。16 MiB 是单个结果的行缓存估算预算。进程 RSS 不能直接换算成表格的实际堆用量。

**PASS**　单独验证 300 秒有效期。在临时 SQLite 文件中生成 10,000 行。最初读取 100 行，第 291 秒取到第 101–600 行。另一连接两次尝试提交都被读锁阻塞。此后未向运行时发送请求，第 303 秒该连接已能提交，随后旧游标取数返回 `RESULT_EXPIRED`。

**PASS**　安装到 `/Applications/Nyala Studio.app` 后严格签名校验通过，工作台脚本与运行时和压力测试包逐字节一致。安装版隐藏窗口 28/28，包含停止读取、重新执行、重载、手动保存和可选草稿。两次自动化均未显示窗口或获得前台焦点。常用配置启动后确认运行时就绪，保留原图标、三个活动栏入口和两个底部面板。

**NOT RUN**　本轮仅在本机验证 SQLite。Windows、Linux、VoiceOver 人工验收、滚动帧率和长期堆分析留待后续。

## N-201 / N-202 工作区自动重连与标签绑定

2026-12-17，macOS arm64。以下用例取代旧版要求重启后一律断开的预期，早期测试记录保留各版本行为。

| 范围 | 结果 |
|---|---|
| 编译和单测 | PASS，客户端增量构建、客户端与冒烟脚本类型检查，8 个 TypeScript 文件 lint，Nyala Chromium 268 项。覆盖同库多标签、无标签的活动库、等待运行时、释放、手动断开、关闭重开和并发换库 |
| 隐藏开发版 | PASS，31/31，使用产品默认的聊天设置。两个同名表分别返回 B 和 A，主动断开 B 后重载仍断开，A 的草稿仍有正文与绑定。启动与重载均零执行，测试窗口未显示或切到前台 |
| 真实 SQLite 完整重启 | PASS，隐藏开发实例使用独立配置和磁盘存储测试钩子。空窗口保存两份 SQL，两个进程分别关停和启动。两个文件各自绑定到原库新会话。插入新表后恢复到同一列和同一像素位置。启动执行次数为零，手动运行后返回 A |
| 退出前隐藏连接树 | PASS，两个独立开发进程、同一文件夹。退出前切换到资源管理器并断开 B，再次启动时连接树仍隐藏。A 和标签绑定已恢复，B 保持断开，切回树仍选中原列。未显示测试窗口或切到前台 |
| 缺失数据库 | PASS，同样方式用本地文件夹启动。关闭应用前保存两个标签，退出后移走 B 的 SQLite 文件。重启后 B 报错且标签不可执行，A 恢复正常，手动执行返回 A |
| Agent Host | PASS，旧安装版新增断言检出 18 条相关日志。通过产品默认聊天代理配置控制插件发现后，未再出现本地宿主连接和重试。见 [ADR 0005](../../adr/0005-disabled-chat-runtime-egress.md) |
| macOS arm64 安装版 `7e08cc1b345` | PASS，严格签名、图标和主进程、工作台、Rust 运行时文件核对通过。隐藏窗口 31/31，含双库重连、手动执行返回 B、切库返回 A 和草稿恢复。31 份日志中未发现 Nyala 错误。日常配置启动后运行时就绪，主进程与渲染器均未请求本地 Agent Host |
| 其他环境 | NOT RUN，本轮只交付本机 macOS arm64，未跑 Windows、Linux 和全量上游测试。安装包使用窗口重载测试，完整进程重启通过独立配置的开发版验证 |

## N-201 连接树恢复

2026-12-17 在 macOS arm64 验证。本机布局的范围见 [ADR 0006](../../adr/0006-p2-workbench-runtime-bridge.md)。

| 场景 | 结果 |
|---|---|
| 构建与单元测试 | PASS，客户端增量构建，客户端和冒烟脚本类型检查，5 个 TypeScript 文件 lint，Nyala Chromium 264 项。覆盖手动连接后按需读列、折叠、名称冲突、列顺序变化、跨连接缓存隔离与已删除对象清理 |
| 开发版 SQLite 双库 | PASS，隐藏窗口 30/30。断开后重连 A 自动展开表。选中列后重载，两个库均断开且无目录。右键连接 A 后回到选中的列，B 保持断开，全程未显示测试窗口或切到前台 |
| 跨进程恢复 | PASS，隐藏开发实例使用独立测试配置，测试钩子启用正常磁盘存储。171 张表，选中第 49 号表的列后退出，新增一张排序靠前的表。重新启动后单击库名连接，顶部仍为 `table_043`，上边缘为 −16 px，选中列仍在 138 px。无自动查询，两个进程均未显示窗口或成为前台应用 |
| 安装版 `e0eeaed1ccc` | PASS，macOS arm64 隐藏窗口 30/30。已验证选择列、重载保持离线及右键重连恢复。扫描 31 份日志，Nyala 错误为 0，测试进程未显示窗口或切到前台。严格签名、图标、主进程、工作台和 Rust 引擎文件比对通过，常用配置启动就绪 |
| 未覆盖范围 | NOT RUN，Windows、Linux 和全量上游用例。本轮针对 macOS 本地预览。完整退出后重启用独立开发实例验证，安装版通过窗口重载验证 |

## 连接树菜单与后台测试

三个 `scripts/nyala/smoke-*.ts` 脚本默认通过 Code OSS 的 `--hidden-window` 与 `--extensionTestsPath` 进入隐藏测试模式。只有显式传入 `--show-window` 才显示测试窗口。测试使用独立目录和测试窗口内的输入事件。隐藏模式使用内存状态，重载覆盖同一进程内的恢复，跨进程持久化需另行验证。

2026-12-16 在 macOS arm64 验证。PASS，Chromium 63 项。PASS，SQLite 17/17，覆盖无用户主题配置时加载 Light 2026、空白处和连接右键、双库标签隔离、生成 SELECT 后手动执行、断开与重连。PASS，工作台 17/17，运行时 5/5。三个桌面测试进程在 macOS 采样中均未显示普通窗口或成为前台应用。

## 同步分支的桌面与 Web 冒烟

| 用例 | 预期 |
|---|---|
| 无默认聊天代理的空白窗口 | 首次绑定即隐藏，重载两次仍无 ChatViewPane 错误。空白工作区不会因听写预热而激活 GitHub 认证。Microsoft 认证、Copilot Chat 和 Agent Host 保持未激活。 |
| 扩展与 Webview | 连接侧栏仅一个入口，显示无连接时的提示。内置 Markdown 扩展能在 Webview 里渲染当前文档标题。 |
| macOS Runtime | 可识别包含路径的进程名，验证握手、崩溃重启、重载、退出后无遗留进程。 |
| Chromium Web | 首选项实时生效，修改设置后显示已修改标记。 |

详见 [ADR 0005](../../adr/0005-disabled-chat-runtime-egress.md) 和[同步报告](../../../nyala/upstream-compatibility.md)。

## 性能维度

- 启动：Process Launch → Window Visible → Workbench Ready → First SQL Editor Interactive 分别打点。
- Runtime：连接建立、排队时间、SQL 运行、Fetch/Serialize/IPC、Result Release。
- UI：Frame Duration、Main-thread Long Tasks、Grid First Paint、滚动时间、内存峰值。
- 包：压缩安装包尺寸、安装后磁盘占用、首次启动、空闲总进程树 RSS；Windows WebView2 不适用于 Electron 主线但可用于 Tauri 对比。

所有测试写明 CPU、内存、OS、存储、数据库版本、行数、列数、是否热缓存。**绝不把不同环境的耗时直接宣称性能提升百分比。**

## 性能数据集

- 基础：1k rows × 8 columns；NULL/BLOB/JSON/Decimals。
- 典型：10k × 20。
- 压力：100k × 20；100k × 100（只需分页浏览，不要求全载入）。
- 慢连接：200ms/1s RTT 的模拟网络；并发 2/5/10；强制断开/恢复。
- 编辑器：100k 行 SQL 文件、双 Tab、分屏、切换主题。

## 故障注入

- Rust 子进程被 Kill（查询正在运行）。
- JSON RPC 接收到截断帧、乱序通知、重复 cancel。
- 数据库断开在 COMMIT 之前/之后（必须展示 Unknown 而不是声称 Rollback）。
- 结果句柄 TTL 过期后滚动 Fetch。
- 权限不足元数据树的 Partial 状态。
- 导出磁盘满、路径无权限、磁盘中途拔掉。
- 窗口 Reload、频繁开启/关闭 SQL Editor，检查 Listener/内存泄漏。

## CI 建议

P0：官方 Code OSS 可启动 Smoke（手工/自动）、TS lint、产品清单审计；P1：Rust fmt/clippy/test + Protocol Contract；P2：E2E UI；P3+：真实 DB integration matrix。大规模 Code OSS 构建不建议每个小提交都在所有平台全量运行，可使用 nightly + PR 增量策略，但 Release Tag 必须完整跑。

## 关键验收标准

- Runtime 退出后，主 UI 不崩溃，能明确提示恢复/重连。
- 10 万行结果无需 10 万 DOM 行、缓存内存有上限。
- Query/Transaction 资源按所有权清理，关闭窗口不留 Sidecar 孤儿进程。
- 只读模式驱动/数据库层测试覆盖；无法确保时在 UI 明确标注限制。

## P4.2 运行中查询的退出确认

- Chromium 覆盖最后一个标签、关闭窗口、退出应用、重载和切换工作区。排队、执行、流式读取和等待取消都要询问。终态及保留结果不再询问。多条执行按窗口汇总，确认框不得显示 SQL、路径或连接详情。
- 用户选择继续、取消保存或其他退出检查否决时，原执行、编辑内容和草稿仍可用。事务控制未完成时仍阻止退出。已确认的执行不能授权停止后来启动的另一条执行。
- 用已安装应用运行 `scripts/nyala/smoke-sqlite.ts --app "<应用路径>" --running-close`。长查询期间按 Esc 取消关闭标签，以默认 Enter 取消重载，核对同一执行仍在运行。明确同意重载后，检查文件绑定恢复且没有自动执行。

## N-406

从已验证的 `nyala/main` 建立同步分支，记录上游标签、两个父提交、工具链差异、冲突及解决工时。按[同步报告](../../../nyala/upstream-compatibility.md)核对产品身份、外部服务、扩展宿主和 Electron 来源。以下两次手动运行须指向同一提交。

```sh
gh workflow run nyala-ci.yml --ref sync/code-oss-1.151.1 -f suite=sync
gh workflow run nyala-native.yml --ref sync/code-oss-1.151.1
```

1. 基线四项检查覆盖产品与 RPC、类型和全仓规范、Node 以及 Rust。手动选择 `sync` 时追加冻结安装、完整编译、扩展管理、Nyala Node 与 Chromium、Electron/Webview、运行时恢复和 Web 工作台设置交互。首次启动、异常重启和重载窗口后，均须核对运行时握手与编译后客户端的 RPC 主次版本。自动触发条件和默认手动 `full` 套件不变。
2. Windows x64 与 macOS arm64 都要核验安装、真实查询、退出和隔离卸载。核对下载摘要、安装收据与实际应用的提交和 API 版本。Windows 构建和安装检查须将包内 `extensionApiVersion` 与源码 `product.json` 对照，即使提交和产品版本相同也要拒绝字段缺失或过期的清单。不得从编译成功推定安装成功。
3. 本机复查已安装应用及上一版备份，覆盖 SQLite 大目录、大结果和复制，PostgreSQL 与 MySQL 真库、连接器开关、事务与查询历史。清理临时实例，按提交归档结果和未运行项。演练不做正式签名、公证或旧版兼容。
