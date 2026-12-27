# Nyala Studio 1.0.0-rc.1 内部试用说明

面向 macOS Apple Silicon 与 Windows x64。此候选版仅用于内部验收。请使用受信任的构建和测试数据库，保存工作后再更换应用。

## 这版有什么变化

- SQLite、PostgreSQL 和 MySQL 可浏览表与字段，按连接补全 SQL，执行只读查询、查看静态计划、复制和导出结果。大目录按页读取，大结果按需取数。
- 只读事务绑定原标签和会话。断线后请检查事务状态，尤其是提交结果未知时。重连不会重放 SQL。
- SQL Assistant 可在本机分析执行计划和比较基线。使用 Codex 前先核对即将共享的证据，再授权并手动运行命令。建议仅可转为待审草稿。
- 本轮修复运行时重启、迟到回执、结果释放和取消覆盖超时等问题。Windows 增加同版本替换和恢复。核验工作台、运行时、安装包与组件清单是否来自同一提交。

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

本版不支持生产写入和自动执行 AI 建议。只读账号和独立测试库仍有必要。默认禁用微软在线服务与 Agent Host，外部 CLI 使用其自身账号和网络。不要向模型提供秘密或真实客户数据。工作区依赖仍有安全公告，部分组件许可待复核。参见[依赖审查](docs/17-release-compliance.md)及验收包内的清单和例外记录。公开分发须另行评审。

反馈请附上系统与架构、产品版本、完整提交号、重现步骤、预期和实际结果。请先移除连接串、SQL 原文、结果行、令牌和本机路径，勿附整个用户目录或授权快照。
