# Nyala Studio 1.0.0-rc.2 内部试用说明

面向 macOS Apple Silicon 与 Windows x64。此候选版仅用于内部验收。请使用受信任的构建和测试数据库，保存工作后再更换应用。

## 这版有什么变化

1. 在连接树中分组、重命名、复制连接。复制配置后需单独提供凭据。可搜索、筛选、收藏和刷新对象，双击表查看字段、键、约束、DDL 和分页数据。统计与生成的定义请留意来源提示。右键生成的 SQL 需手动执行。
2. 点击结果列头排序。右键或 Shift+F10 可筛选、固定、隐藏、调宽或复制为 SQL、JSON、CSV 和 Markdown。排序和筛选只处理已缓存的行。双击或回车可查看长文本和 JSON。
3. 使用编辑器的格式化、语法提示、模板、联接及子查询补全，悬停看说明，F12 跳转到对象。诊断只检查常见错误。按 Cmd+Enter（Windows 用 Ctrl+Enter）执行单条查询。SQLite、MySQL 用 ?，PostgreSQL 用 $1、$2 等。参数弹窗支持数值、布尔、NULL 和文本，显式输入 text:001 可保留前导零。
4. 在手动事务外，按 Cmd+Shift+Enter（Windows 用 Ctrl+Shift+Enter）顺序运行只读脚本。命令面板还可执行选区或指定出错后继续。默认遇错停止，无法确定执行结果时总会停止。每次最多 64 条，按标签复查预览与耗时，查看完整结果请单独执行对应语句。
5. Cmd+Alt+Shift+C 聚焦连接树，Cmd+Alt+Shift+R 聚焦结果。Windows 将 Cmd 换成 Ctrl。简体中文环境使用内置的 Nyala 翻译，也可用启动参数 --locale=zh-cn。上游界面保留原语言。现有语言包优先。SQL 助手的外部处理仍需逐次核对分享内容、授权并手动运行 Codex 命令，生成的建议只进入草稿。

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
