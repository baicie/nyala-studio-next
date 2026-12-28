# Nyala Studio 1.0.0-rc.3 内部试用说明

面向 macOS Apple Silicon 与 Windows x64。此候选版仅用于内部验收。请使用受信任的构建和测试数据库，保存工作后再更换应用。

## 在测试库试用写入

普通连接、Cmd/Ctrl+Enter 和脚本始终只读。仅使用隔离的开发或测试数据库和最小权限账号。系统会拒绝名称、分组及目标中明显的生产标记，但无法仅凭命名识别所有生产系统。请逐次核对主机、端口、数据库、账号或文件路径。取消或直接按回车不会授予写权限。

1. 在绑定的查询标签中打开命令面板，选择 **Nyala: Begin Write Transaction**。选择测试或开发，核对原生提示、勾选确认并允许本次写入。会话由此标签独占。
2. 选中一条 DML 或把光标放到目标语句，调用 **Nyala: Execute DML**。核对 SQL 和目标行并勾选确认，执行后检查影响行数。支持 INSERT VALUES、UPDATE SET 和 DELETE，更新和删除的 WHERE 支持列与值相等、IS NULL 和 AND。SQLite 与 MySQL 用 ?，PostgreSQL 从 $1 起顺序使用，每个参数出现一次。单条最多 16 KiB 和 64 个参数，不接受脚本、注释、反斜杠、子查询和额外子句。
3. 可用 **Create Savepoint**、**Roll Back to Savepoint** 和 **Release Savepoint** 管理一个保存点。先用 **Rollback Transaction** 验证整笔回滚。决定保留时才使用 **Commit Transaction** 并再次核对原生提示。确认提交后无法用事务回滚撤销。关闭前先结束事务。
4. 双击有主键的表，进入数据页，点击编辑。单击单元格修改，或用方向键和回车。可新增、删除、撤销整行或显式置 NULL。新增时未填字段使用库默认值。预览前后值和参数化 SQL，再选择提交。该批次单独授权、单独提交，最多 100 条、合计 1 MiB。原值冲突会回滚整批。重新加载前先核对草稿。
5. 断线或提交结果未知时不要重试。先使用独立只读会话核对目标数据库，再确认提示并重连。表格若锁定重试，请核对后放弃草稿并重新加载。普通 SQL 写入失败后按状态提示回滚。

表格仅支持可安全匹配主键与原值的有限类型，最多 32 列。MySQL 写入需要目标表的 SELECT 权限及 InnoDB。每批最多直接影响 10,000 行，执行时限 10 秒。行数不包含全部触发器或级联影响，部署方需要检查数据库规则。Codex 建议仍只进入草稿。请勿用生产库试用。

## 安装前检查

验收包内的两个程序文件分别是 `NyalaStudio-arm64.zip` 和 `NyalaStudioSetup-x64.exe`。把摘要与受信任验收记录中的 SHA-256 逐字核对。校验和有助于发现损坏和混包，不能认证发布者。此次跳过正式签名、公证及旧版兼容，无自动更新。系统阻止启动时请停下并核实来源，无需关闭系统安全功能。

```bash
shasum -a 256 NyalaStudio-arm64.zip
```

```powershell
Get-FileHash .\NyalaStudioSetup-x64.exe -Algorithm SHA256
```

### macOS arm64

首次试用可将解压的 `Nyala Studio.app` 放到空的应用位置。需要升级和回滚时，按[安装指引](../adr/0016-macos-upgrade-recovery.md)使用同一提交的仓库、打包目录和收据。脚本检查临时签名、应用身份和运行时摘要。请勿用 Finder 覆盖脚本管理的安装。

```bash
scripts/nyala/install-macos.sh --status
scripts/nyala/install-macos.sh --install-only --no-open
```

安装自检失败时检查输出和 `--status`。中断后先退出应用，再用 `--recover`。需要主动切回留存的程序副本时使用 `--rollback`。卸载使用 `--uninstall --confirm`，应用及其回滚副本移入废纸篓，保留用户数据。

### Windows x64

直接运行安装器，使用当前用户的空安装目录。需要脚本管理的替换与恢复时，按[原生安装步骤](../adr/0017-native-preview-packaging.md)完成首次安装，保留 `.build/nyala-windows-install.json`。新构建须使用相同候选版本和相同的受管文件列表。先退出程序，再运行以下命令。

```powershell
node --experimental-strip-types scripts/nyala/install-windows.ts --build-only
node --experimental-strip-types scripts/nyala/install-windows.ts --replace --no-open
```

替换自检失败时脚本尝试恢复原目录。交换中断后退出应用，运行 `node --experimental-strip-types scripts/nyala/install-windows.ts --recover`。如果复制阶段提前停止，先检查提示中的临时目录，保留并移走未核验的文件。若清理中断，检查提示中的 `Nyala Studio.retired-<UUID>` 隔离目录。后续操作会保留这些副本。遇到目录身份、摘要或注册不匹配时停止操作。要重新安装，请在“已安装的应用”中卸载并保留剩余文件。程序回滚只恢复程序文件，不能恢复用户数据。

## 第一次查询

1. 从连接树添加测试库，核对地址和目标库。网络库使用最小权限账号，远程连接需信任相应证书。
2. 选择连接，新建查询标签，运行 `SELECT 1 AS ok`。确认仅有一行且值为 1。切换标签后再次核对连接与方言。
3. 右键表生成查询，查看列和执行计划。复制前检查范围，导出前核对目标文件与数据敏感度。
4. 需要历史时再开启，在历史视图检查记录范围，完成后可关闭并清除。文件、导出和已复制内容应单独管理。
5. 如需 Codex，先阅读[共享内容和撤销方式](../adr/0018-sql-assistant.md)。无需安装 Codex 即可正常手动查询。

## 数据、限制与问题报告

连接配置、系统凭据、工作区状态与另存的 SQL 文件各自管理。历史和草稿默认关闭。请备份必要文件，按当前构建一起更新工作台和 Rust 运行时。旧预览数据格式无迁移承诺。无法识别时保留原件，在隔离配置下复查。

本版不支持生产写入和自动执行 AI 建议。只读账号和独立测试库仍有必要。默认禁用微软在线服务与 Agent Host，外部 CLI 使用其自身账号和网络。不要向模型提供秘密或真实客户数据。开发工作区的依赖仍有公告。安装包单独核对模块版本和许可，见 [P7 依赖决策](../adr/0025-runtime-dependencies.md)。参见[依赖审查](docs/17-release-compliance.md)及验收包内的清单和例外记录。公开分发须另行评审。

反馈请附上系统与架构、产品版本、完整提交号、重现步骤、预期和实际结果。请先移除连接串、SQL 原文、结果行、令牌和本机路径，勿附整个用户目录或授权快照。
