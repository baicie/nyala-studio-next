# Nyala P0 Patch Ledger

## P12 表数据统计与定位

1.0.0-rc.7 基于 Code OSS 1.151.1，仅同步版本标识与内置扩展引擎约束。统计与定位在 Nyala 模块内完成。同步后按 [ADR 0030](../docs/adr/0030-table-navigation.md) 核对只读会话、按需统计、短帧和跳转。

## P11 全表筛选与排序

1.0.0-rc.6 继续使用 Code OSS 1.151.1。版本与内置扩展引擎约束同步更新。筛选、排序、分页、导出均在 Nyala 模块内。同步后按 [ADR 0029](../docs/adr/0029-table-filters.md) 核对参数绑定、分页和只读隔离。

## P10 表数据导入与导出

1.0.0-rc.5 继续使用 Code OSS 1.151.1。更新版本及内置扩展引擎约束，表页与导入导出保留在 Nyala 模块中。同步后检查文件选择、草稿退出保护、只读结果释放及本地文件发布。见 [ADR 0028](../docs/adr/0028-table-transfer.md)。

## P9 结构设计器

1.0.0-rc.4 沿用 Code OSS 1.151.1。版本、语言包、内置扩展约束和运行时同步更新。结构编辑器、授权和执行保留在 Nyala 模块内。上游同步后核对编辑器关闭、窗口隔离、原生确认和语言包。见 [ADR 0027](../docs/adr/0027-schema-designer.md)。

## P8 受控写入

产品版本调整为 1.0.0-rc.3。沿用 Code OSS 1.151.1 与原扩展 API 标识，更新桌面、Web 回退、内置扩展引擎约束和运行时版本。写事务、原生授权、表格编辑与缓存调整均在 Nyala 模块内，不新增上游核心入口。同步时复核版本对齐、主进程窗口归属和原生对话框行为。见 [ADR 0026](../docs/adr/0026-transactional-writes.md)。

## P7 数据库工作台

产品版本为 1.0.0-rc.2，基线仍为 Code OSS 1.151.1。主进程仅在缺少外部语言包且为简体中文时选取随包消息，其余保留既有入口。上游提供内置局部翻译机制后再移除此差异。回归覆盖英中启动、原生安装和三库只读工作台。参考 [ADR 0024](../docs/adr/0024-workbench-presentation.md)。

按下方命令统计共 **164** 项，涉及 84 个上游文件、74 个产品源文件、2 个构建文件和 4 个连接器清单。

## P7 运行时依赖复核

沿用 Code OSS 1.151.1。为桌面、原生 SQLite 解包和构建归档统一调整 tar。上游完成迁移后一起移除构建调用差异和 SQLite 补丁。沙箱的 Zod 覆盖和停用的 Copilot API 分发限制见 [ADR 0025](../docs/adr/0025-runtime-dependencies.md)。

按下方命令统计共 **147** 项，涉及 84 个上游文件、57 个产品源文件、2 个构建文件和 4 个连接器清单。

## P6 内部候选版复核

复用下方按路径统计的命令。当前共 **139** 项，77 个修改的上游文件、57 个产品源文件、1 个 Windows 安装定义与 4 个连接器清单。相对 N-406 增加 P5 产品源文件及本轮依赖与锁文件差异。产品版本为 1.0.0-rc.1。依赖覆盖仅在上游锁定经过回归的修复版后移除，届时重做许可和实包清单、数学渲染、桌面及连接器回归。

2026-12-27 更新。同步演练从 Code OSS `1.151.0`（`b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97`）到 `1.151.1`（`5333c1dd678257d8b3d71cbd683e0923ad2d3d0d`）。见[冲突和回归记录](upstream-compatibility.md)。

## N-406 补丁复核

`patchCount` 为 **130**。从 N-405 的首父树重新统计，两个标签间没有新增产品补丁路径。已跟踪的上游文件修改 75 个，含空白和上游测试。新增产品源文件 50 个（Workbench 42、运行时适配 8），另计 Windows 安装定义 1 个、两个连接器实际加载的清单和本地化清单共 4 个。排除自有测试、README、合同、Rust 工作区、脚本、文档和 Nyala 自有 CI。上次同步的 89 是当时树的数字。

```sh
git diff --no-renames --name-status 1.151.1 HEAD | awk '
  $1=="M" {m++}
  $1=="A" && $2~/^src\/vs\/(workbench\/contrib\/nyala|platform\/nyalaRuntime)\// && $2!~/\/test\// && $2~/\.(ts|css)$/ {s++}
  $1=="A" && $2~/^build\// {b++}
  $1=="A" && $2~/^extensions\/nyala-[^\/]+\/package(\.nls)?\.json$/ {e++}
  END {print m, s, b+0, e+0, m+s+b+e}'
```

- `package.json` 和 `extensions/copilot/package.json` 继续保留开发版产品身份，复查安装、编译和禁用聊天的启动日志。上游允许完全独立配置产品身份时再移除此差异。
- `product.json` 与 `src/vs/platform/product/common/product.ts` 保留独立 Extension API 版本，跟随正式标签。用产品校验、扩展管理测试和 Webview 激活验证。移除条件沿用 ADR 0003。
- `build/win32/nyala-studio.iss` 和两个连接器的运行清单随 N-405 基线纳入统计。前者由 Windows 用户安装及保留数据卸载验证，后者由连接器启停及三库测试验证。对应功能撤销后同步移除。

## 早期交付记录

此 ledger 只登记产品差异；SQL Runtime 已有 `rust/` 下的 stdio 分帧、hello/health（N-101/N-102）、SQLite Profile/Session（N-104，PR #33，`195475b84b3`）、metadata、查询执行 + 结果句柄与只读强制（N-105/N-106/N-109），均不改上游文件；N-110 的 TS/Rust 生成声明同样不改上游文件（TS 侧新增 1 个 Nyala 源文件）。N-103 Supervisor 已随 PR #35（`24c3cc7aa23`）合入；P1 的 SQL 正确性加固随 PR #45（`673f8e4c6a0`）合入；P2 的 Runtime Bridge 与 N-201 Connections 随 PR #46（`4532c084134`）合入；PR #49（`563fc665f16`）补上会话所有权、Profile 身份与 `executionRollback` 语义；PR #50（`e6f94e042bc`）交付 N-202 查询编辑器与每查询上下文。Renderer 已能打开只读 SQLite 会话、浏览 schema 并编辑/绑定 SQL 标签页；执行命令与结果网格仍未交付（N-203/N-204）。

## SQLite 只读试用版（PR #55）

在 `build/lib/stylelint/vscode-known-variables.json` 的 `others` 中登记虚拟结果表格的三个布局变量 `--nyala-column-width`、`--nyala-gutter`、`--nyala-row-height`。上游同步后核对 `nyalaResultsGrid.ts` 与 `nyalaResults.css` 并运行 hygiene。结果表格不再使用这些变量时删除相应条目。

`feat/sqlite-preview` 将 N-203 草稿和 [N-204 首版结果面板](../docs/adr/0009-sqlite-preview.md) 集成到上述基线。查询、结果面板和测试放在 Nyala 自有目录。对已跟踪的 `eslint.config.js` 补充 `contrib/nyala/*/common` 的依赖约束，禁止从通用层引入浏览器层。上游能识别这一级嵌套目录后移除该条目。下列计数仍对应主线同步基线。

N-204 在 `src/vs/workbench/contrib/output/browser/outputView.ts` 增加视图标题的 `IActionViewItemService` 查询，未注册时回退至原有渲染。两项菜单及启动默认值由 `contrib/nyala/bootstrap/browser/nyalaOutput.ts` 提供。上游 Output 视图支持该扩展点后移除这处补丁。同步时核对 `output.activechannel`、`workbench.output.menu.switchOutput` 和 `workbench.action.showOutputChannels`，复跑 [Output 选择、取消和重载测试](../scripts/nyala/smoke-sqlite.ts)，结果见[测试矩阵](../docs/nyala-kickoff/docs/15-testing-performance.md)。

2026-12-17 · [N-206 文件恢复](../docs/adr/0007-n202-query-editor-context.md)。macOS 关闭最后一个窗口后从 Dock 激活时，上游强制新建空工作区，导致已有的标签布局不可用。只在 `src/vs/code/electron-main/app.ts` 的激活路径发起 `restoreLastClosedWindow`。在 `src/vs/platform/windows/electron-main/` 中由 `windows.ts` 声明参数、`windowsStateHandler.ts` 提供最后关闭的窗口状态、`windowsMainService.ts` 复用原生恢复策略及无文件夹窗口的备份 ID。SQL 内容不进入主进程。同步时复核[关窗后重开、显式新建与禁用恢复](../docs/nyala-kickoff/docs/15-testing-performance.md)。

桌面应用图标直接沿用 [Nyala Studio 原项目的图标](https://github.com/baicie/nyala-studio/tree/62583c2d4ed751d56702649f5e83f289071abae6/src-tauri/icons)。`resources/darwin/code.icns`、`resources/win32/code.ico`、`resources/linux/code.png` 分别对应原项目的 `icon.icns`、`icon.ico`、`icon.png`。同步时保留这三个应用图标，按 Git blob 核对原件，macOS 打包后按 `CFBundleIconFile` 核对安装包内的文件。

2026-12-17 · [ADR 0005](../docs/adr/0005-disabled-chat-runtime-egress.md) 补充修复。试用分支在 `src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts` 注册 Copilot CLI 插件发现前核对产品是否配置了默认聊天代理。上游能自行跳过不可用的本地宿主后移除这处判断。同步时复跑 SQLite 冒烟中的启动日志检查。

## 历史计数口径

1.151.0 同步时的 `patchCount` 为 `89`，其中 66 个已跟踪的上游文件发生修改，另有 23
个 Nyala 源文件新增（15 个在 `src/vs/workbench/contrib/nyala/`，8 个在 `src/vs/platform/nyalaRuntime/`）。与运行或打包有关的 `build/` 输入也计入补丁数；`docs/`、
`.github/workflows/nyala-ci.yml`、`scripts/nyala/`、`nyala/` 元数据和 Nyala 自有的 `rust/`
Cargo workspace（不在上游树内，见 [ADR 0002](../docs/adr/0002-rust-runtime-workspace.md)）不计入
该数字，但仍属于当前工作树，提交前应随变更审阅。

`46` 是治理 PR #15/#16/#17 合并到 `nyala/main` 后的实测值（历史记录）。相对 1.143.0 同步时的 `45`
只增加 1 个：`.github/dependabot.yml`（新增的上游跟踪文件修改）；`AGENTS.md` 与
`.github/pull_request_template.md` 的修改在同步当时已计入 `45`，治理 PR 只在其上追加内容。
后续每次上游同步、或上游跟踪文件的增删改，都要按同一口径重算，并且只在**合并之后**更新，
避免为未合并的 PR 虚增补丁数。

`50` 是 PR #23、#24、#26 合并后在 `nyala/main` `2db1dcd73ca` 上的实测值（2026-11-01）：与 `1.143.0` 相比，修改的上游跟踪文件从 44 个增加到 48 个，新增的 4 个都来自 PR #24（见下）；Nyala Workbench 源文件新增仍为 2 个。结果与下面几段的合并前预测一致。

`fix/p0-windows-smoke` 不改变该数字：它修改的是已计入的 Nyala 自有文件 `nyala.contribution.ts`（只加 `export`），
新增的 `src/vs/workbench/contrib/nyala/test/browser/nyalaBootstrap.test.ts` 是 Nyala 自有测试、不是上游跟踪文件，
`scripts/nyala/smoke-electron.ts` 按口径不计入。没有触碰任何上游跟踪文件。

`fix/extension-api-version`（PR #24）合并后该数字由 `46` 变为 `50`：新增修改 4 个此前与 `1.143.0` 一致的上游跟踪文件
（`src/vs/base/common/product.ts`、`localProcessExtensionHost.ts`、`remoteExtensionHost.ts`、`webWorkerExtensionHost.ts`）；
`product.json` 与 `src/vs/platform/product/common/product.ts` 已计入，`scripts/nyala/validate-product.ts` 与
`docs/adr/0003-extension-api-version.md` 按口径不计入。`upstream-base.json` 已在合并后（2026-11-01）更新。

`fix/disabled-chat-runtime`（基于 `fix/extension-api-version`）不再改变该数字：它修改的上游跟踪文件
`product.json`、`src/vs/base/common/product.ts`、`extensionsScannerService.ts` 及其测试、`chatEntitlementService.ts`
都已计入；新增的 `src/vs/workbench/contrib/nyala/test/common/nyalaDisabledChat.test.ts` 是 Nyala 自有测试，
`scripts/nyala/` 按口径不计入。两个 PR 均已合并，`patchCount` 为 `50`。

`fix/close-runtime-egress`（PR #34）合并后 `patchCount` 由 `50` 变为 `52`：新增修改 2 个此前与 `1.143.0` 一致的上游跟踪文件——`src/vs/platform/agentHost/browser/agentHostEnablementService.ts`（+5/−1，+1）与 `src/vs/platform/agentHost/electron-main/electronAgentHostStarter.ts`（+8/−0，+1）；`src/mainImpl.ts`、`src/vs/base/common/product.ts`、`src/vs/workbench/services/chat/common/chatEntitlementService.ts` 已计入（+0）；没有新增 `src/` 下的非测试源文件（+0）；`nyalaDisabledChat.test.ts`、`src/vs/workbench/contrib/nyala/test/browser/nyalaAgentHostEnablement.test.ts`（测试）、`scripts/nyala/validate-product.ts`、`scripts/nyala/smoke-electron.ts`、`docs/adr/0005-disabled-chat-runtime-egress.md` 与 `nyala/` 元数据按口径不计入。修改的上游跟踪文件由 48 个变为 50 个。已以 squash `2b73f20285c` 合入 `nyala/main`（2026-11-01）。

`feat/p1-runtime-supervisor`（N-103，PR #35）合并后 `patchCount` 由 `52` 变为 `57`：修改的上游跟踪文件 50 → 51，新增 1 个此前与 `1.143.0` 一致的 `src/vs/code/electron-main/app.ts`（1 行 import、1 行注释、1 行 `createInstance`）；新增的非测试 Nyala 源文件 2 → 6，新增的 4 个是 `src/vs/platform/nyalaRuntime/common/nyalaRuntimeProtocol.ts`、`src/vs/platform/nyalaRuntime/node/nyalaRuntimeProcess.ts`、`src/vs/platform/nyalaRuntime/node/nyalaRuntimeSupervisor.ts`、`src/vs/platform/nyalaRuntime/electron-main/nyalaRuntimeMainHandler.ts`。`src/vs/platform/nyalaRuntime/test/**`（含 `fixtures/`）是 Nyala 自有测试，`scripts/nyala/smoke-runtime.ts`、`docs/adr/0004-runtime-supervisor.md` 与 `.github/workflows/nyala-ci.yml` 按口径不计入。已以 squash `24c3cc7aa23` 合入 `nyala/main`（2026-11-01）。

`57` 是 PR #33/#34/#35 全部合入后在 `nyala/main` `24c3cc7aa23` 上的实测值（2026-11-01）：以基线 `2d0b7506a36c` 对比，修改的上游跟踪文件 51 个（`git diff --diff-filter=M` 共 51 项，等于此前 48 个加上 #34 的 2 个与 #35 的 `app.ts`），新增的非测试 Nyala 源文件 6 个（`nyala.contribution.ts`、`nyalaConnectionsView.ts` 与 4 个 `src/vs/platform/nyalaRuntime/` 源文件）。`upstream-base.json` 已同步为 `57` 并把 `patchCountBasis` 改为 “Nyala source files”。

`63` 是 `nyala/main` `cff320ad65e` 上的实测值（2026-11-02，N-110 分支重算）：修改的上游跟踪文件 57 个、新增的非测试 Nyala 源文件 6 个。比 `61` 多的 2 个是 PR #19（dependabot，`@vscode/markdown-editor` `0.0.2-130` → `0.0.2-144`）合入的 `extensions/markdown-language-features/package.json` 与 `package-lock.json`——它们此前与 `1.143.0` 一致，PR #19 只登记了 npm 依赖升级，没有同步 ledger，`upstream-base.json` 因此停在 `61`。本次按口径补记并更正为 `63`。风险与移除条件同 PR #20：上游升级同一依赖时该差异自然消失。

`64` 是 N-110（PR #39，squash `113a170be69`）合入后的实测值（2026-11-02）：新增的非测试 Nyala 源文件 6 → 7，新增的是 `src/vs/platform/nyalaRuntime/common/nyalaRuntimeContract.generated.ts`（由 `scripts/nyala/generate-rpc-contract.ts` 生成，按 `src/` 下源文件计）；修改的上游跟踪文件仍为 57。生成器本身、`rust/` 下的 `contract.rs` 与文档按口径不计入。`upstream-base.json` 已在合并后更新为 `64`。

`61` 是 PR #20（dependabot，四个 workflow 的 GitHub Actions 版本升级）合入后、`nyala/main` `4b5c38345b8` 上的实测值（2026-11-02）：修改的上游跟踪文件 51 → 55，新增的 4 个是 `.github/workflows/css-order-scan.yml`、`pr-darwin-test.yml`、`pr-linux-test.yml`、`pr-win32-test.yml`——它们此前与 `1.143.0` 一致，该 PR 把其中的 `actions/setup-node`、`actions/cache`、`actions/upload-artifact`、`actions/download-artifact` 升到新版本。同一 PR 也改了已计入的 `.github/workflows/nyala-ci.yml`；其余 9 个 workflow 已在补丁集内，不重复计数。没有新增或删除 Nyala 源文件，仍为 6 个。风险：上游再次升级这些 action 时会产生行级冲突，按上游版本重新套用即可，无产品语义；移除条件：Nyala 不再固定 action 版本，或上游自己完成同等升级时该差异自然消失。

`71` 是 PR #46（squash `4532c084134`）合入后的实测值（2026-11-03）：修改的上游跟踪文件仍为 57（PR #45 不改 `src/vs/**`；PR #46 只改已计入的 `src/vs/code/electron-main/app.ts`，+4 行）；新增的非测试 Nyala 源文件 7 → 14，新增的 7 个是 `src/vs/platform/nyalaRuntime/common/nyalaRuntimeIpc.ts`、`src/vs/platform/nyalaRuntime/common/nyalaRuntimeRequest.ts`、`src/vs/platform/nyalaRuntime/electron-main/nyalaRuntimeChannel.ts`、`src/vs/workbench/contrib/nyala/connections/common/nyalaConnectionService.ts`、`src/vs/workbench/contrib/nyala/connections/browser/nyalaRuntimeBridge.ts`、`src/vs/workbench/contrib/nyala/connections/browser/nyalaConnectionsTree.ts`、`src/vs/workbench/contrib/nyala/connections/browser/nyalaConnectionService.contribution.ts`。测试与 fixtures、`docs/`、`rust/`、`scripts/nyala/` 与 `.github/workflows/nyala-ci.yml` 按口径不计入。风险：`app.ts` 的四处新增与上游 `initChannels` / `CodeApplication.startup()` 相邻，同步时按位置保留；移除条件：上游提供可注册的 Main 进程 IPC 通道扩展点。

`80` 是 PR #49（squash `563fc665f16`）与 PR #50（squash `e6f94e042bc`）先后合入 `nyala/main` 后的实测值（2026-11-03，实测基于 `e6f94e042bc`）：
修改的上游跟踪文件仍为 **57**——PR #49 只改 Nyala 自有文件；PR #50 只改已计入的 `src/vs/workbench/workbench.common.main.ts`（+1 行注册查询编辑器贡献）。
新增的非测试 Nyala 源文件 14 → **23**，PR #50 新增的 9 个是
`src/vs/workbench/contrib/nyala/query/browser/nyalaQuery.contribution.ts`、
`nyalaQueryEditorPane.ts`、`query/browser/media/nyalaQueryEditor.css`、
`query/common/nyalaQueryContext.ts`、`nyalaQueryContextService.ts`、`nyalaQueryDocument.ts`、
`nyalaQueryDocumentService.ts`、`nyalaQueryEditorInput.ts`、`nyalaQueryResource.ts`。
`src/vs/workbench/contrib/nyala/test/**`、`docs/`、`.github/workflows/nyala-ci.yml`、`scripts/nyala/`、`rust/` 与 `nyala/` 元数据按口径不计入。
风险：`workbench.common.main.ts` 的注册行与上游贡献列表相邻，同步时按位置保留；移除条件：上游提供可自动发现的 Workbench 贡献注册点。

本次同步由 80 变为 89。11 处旧差异已由上游吸收或删除，新增 4 个工作流保护、1 个听写服务保护和 15 个只含空白的差异。详见[冲突与复核清单](upstream-compatibility.md#冲突与复核清单)。

## 改动清单

| 范围 | 文件 | 目的与风险 | 验证 |
|---|---|---|---|
| 产品身份 | `product.json`、`src/vs/platform/product/common/product.ts` | Nyala 名称、版本、数据目录、协议、平台 ID；默认 Chat/认证/更新相关 URL 置空。风险是未来新增上游产品字段可能重新引入外部服务。 | JSON 解析、产品字段断言、原生窗口标题 |
| 启动与目录 | `src/mainImpl.ts`、`src/vs/platform/environment/**`、`src/vs/workbench/services/environment/**` | 使用 Nyala 数据目录并保持 dev 目录隔离。风险是不同渠道迁移策略尚未定义。 | Electron 启动、目录字段检查 |
| 内置扩展扫描 | `src/vs/platform/extensionManagement/**`、`src/vs/server/node/extensionsScannerService.ts` | 适配 Nyala 数据目录和禁用的自动更新扩展列表。风险是未覆盖完整扩展安装矩阵。 | 定向扩展扫描测试、compile |
| Workbench 入口 | `src/vs/workbench/workbench.common.main.ts` | 只增加 Nyala Contribution 入口。风险集中在上游入口冲突，升级时优先解决。 | compile、原生 Workbench smoke |
| Nyala Contribution | `src/vs/workbench/contrib/nyala/bootstrap/browser/nyala.contribution.ts`（新增） | `nyala.hello`、Command Palette、状态栏和 Connections 容器/命令。生命周期使用 Workbench contribution 与 Disposable。`NyalaStatusContribution` 导出供单元测试注册到独立的 contributions registry。 | 命令执行、状态栏、View 显示；`nyalaBootstrap.test.ts`；Windows 原生冒烟（含 2 次 Reload Window） |
| Connections View | `src/vs/workbench/contrib/nyala/bootstrap/browser/nyalaConnectionsView.ts`（新增） | 只提供占位 View，不连接数据库。 | 原生 View smoke；`nyalaBootstrap.test.ts` 覆盖 Reload 后重建 |
| 品牌/脚本/资源 | `README.md`、`scripts/code.{sh,bat}`、`resources/**`、`build/**`、`eslint.config.js` | CLI、WSL、Web manifest、Linux/Debian/RPM/Snap 元数据、Windows 资源和开发产物品牌同步；移除 Linux 安装脚本添加 Microsoft apt 源的逻辑。风险是实际各平台包尚未构建安装。 | shell/json 检查、hygiene、diff check |
| Debian packaging | `resources/linux/debian/postinst.template`、`resources/linux/debian/templates.template` | 删掉 postinst 中的 Microsoft apt 源注册与签名 key 写入、以及模板里的 `add-microsoft-repo` 问询；保留上游的 symlink/alternatives/mime/desktop 与 Copilot CLI 提示。1.143 同步后不再通过 gulpfile 移除 debconf 模板（旧做法会让新 postinst 的问询变成未注册模板）。 | postinst `bash -n`、模板 marker 计数、hygiene |
| 依赖治理 | `.github/dependabot.yml` | 暂停三个生态的定期版本更新 PR。同步时保留各项 `open-pull-requests-limit: 0`、Actions 分组和 npm 依赖范围。按[依赖治理说明](../docs/nyala-governance/13-dependency-and-workflow-governance.md)恢复。 | YAML 解析、逐项验证上限和原有策略、`git diff --check` |
| 扩展 API 版本 | `src/vs/base/common/product.ts`、`src/vs/workbench/services/extensions/electron-browser/localProcessExtensionHost.ts`、`src/vs/workbench/services/extensions/common/remoteExtensionHost.ts`、`src/vs/workbench/services/extensions/browser/webWorkerExtensionHost.ts`、`product.json`、`src/vs/platform/product/common/product.ts` | 新增可选字段 `extensionApiVersion`（= 基线 Tag `1.151.0`），三个 Extension Host 把它作为 `vscode.version` 交给扩展，缺省回退 `version`；产品版本仍为 `0.0.1-dev.0`。修复内置 css/html/json/markdown 语言服务因 `vscode-languageclient` semver 检查而激活失败。风险：每次上游同步必须改为新 Tag（校验脚本强制）；第三方 VSIX 的 `engines.vscode` 校验仍用产品版本。见 [ADR 0003](../docs/adr/0003-extension-api-version.md)。移除条件：产品版本本身满足 `^1.x`，或上游提供独立 API 版本字段。 | `npm run nyala:validate-product`（含 2 个负向对照）、typecheck-client、compile、Windows 原生探针（4 个语言服务激活、Markdown 预览渲染）、`smoke-electron.ts` |
| 依赖元数据 | 根与 `extensions/copilot/` 的 `package.json` | 保留产品名、作者、脚本和开发版本，pnpm 版本与锁文件跟随上游。 | 冻结安装、产品校验、compile |
| CI | `.github/workflows/{pr-pnpm-store,pr-ripple,pr-workspace-images,rulesets}.yml` | 限制依赖上游专属环境或仓库权限的作业。上游有等价限制时删除。 | YAML 解析、审阅触发条件 |
| 听写服务 | `chatSpeechToTextService.ts`、已计入的 `chatEntitlementService.ts` | 初始隐藏 Chat，无默认代理时跳过听写认证预热。退出条件见 [ADR 0005](../docs/adr/0005-disabled-chat-runtime-egress.md)。 | Node、Chromium、Electron |
| 上游空白 | [15 个文件](upstream-compatibility.md#冲突与复核清单) | 只清理本次合入触发 diff 检查的行尾和文件尾空白。上游修复后移除。 | git diff --check、忽略空白比较 |
| 服务边界 | `product.json`、`src/vs/platform/product/common/product.ts`、`src/vs/workbench/services/chat/common/chatEntitlementService.ts` | disabled Chat 使用空扩展/供应商 ID，并在未配置扩展时跳过 entitlement 初始化，避免安装占位扩展。空 ID 本身挡不住内置扩展：见下一行。 | `npm run nyala:validate-product`、typecheck、compile-client |
| 内置 Chat 关闭 | `product.json`（`skipBuiltinExtensions`）、`src/vs/base/common/product.ts`（新增可选字段；该文件已由「扩展 API 版本」一行计入）、`src/vs/platform/extensionManagement/common/extensionsScannerService.ts`、`src/vs/workbench/services/chat/common/chatEntitlementService.ts`；测试 `src/vs/platform/extensionManagement/test/node/extensionsScannerService.test.ts`（已计入），以及 Nyala 自有的 `src/vs/workbench/contrib/nyala/test/common/nyalaDisabledChat.test.ts`（新增，不是上游跟踪文件） | 开发态把 `extensions/` 下每个目录都当作内置扩展扫描，打包的 `GitHub.copilot-chat` 因此加载、注册默认参与者 `github.copilot.editsAgent`，并在启动时经 `getAnyAdoSession` 静默请求 `microsoft` 会话（激活 `vscode.microsoft-authentication`）。上游原本靠 `defaultChatAgent.chatExtensionId` 在未完成 setup 时禁用该扩展，空 ID 让这条保护也失效。修复：产品字段 `skipBuiltinExtensions` 与环境变量 `VSCODE_SKIP_BUILTIN_EXTENSIONS` 语义相同，由扫描器合并处理，开发态与打包态都生效；产品禁用默认 Chat 时 `ChatEntitlementService` 置 `chatSetupHidden=true`，且 `setForceHidden(false)`（账户策略门）不能撤销。风险：上游新增带 Chat 贡献点的内置扩展时，`nyala:validate-product` 会失败，需要把它加进列表。 | `nyala:validate-product`（扫描 `extensions/*/package.json` 的 Chat 贡献点）、定向单测、`typecheck-client`、原生冒烟 |
| Agent Host 关闭 | `src/vs/platform/agentHost/browser/agentHostEnablementService.ts`（新增修改的上游跟踪文件，+5/−1）、`src/vs/platform/agentHost/electron-main/electronAgentHostStarter.ts`（新增修改的上游跟踪文件，+8/−0）、`src/vs/base/common/product.ts`（新增 `hasDefaultChatAgent`；已计入）、`src/vs/workbench/services/chat/common/chatEntitlementService.ts`（改用同一谓词；已计入）；测试为 Nyala 自有的 `nyalaDisabledChat.test.ts` 与 `nyalaAgentHostEnablement.test.ts` | 调用链：renderer 的 `AgentHostPrewarmContribution`（`services/agentHost/electron-browser/agentHostService.ts`）在 `IAgentHostEnablementService.enabled` 为 true 时创建 `AgentHostPrewarmer` → `startAgentHost()` → `vscode:createAgentHostMessageChannel` → 主进程 `AgentHostProcessManager` 启动 utility 进程（main.log `agent host started`），随后 renderer 的 Agent Host 认证解析读到 `api.github.com` 资源。`enabled` 只看「非 Web」和 `chat.disableAIFeatures`，与 `defaultChatAgent` 无关。修复分两层：① 桌面与 Agents 窗口共用的 `BrowserAgentHostEnablementService` 把「产品配置了默认 Chat Agent」并入运行时可用条件，产品禁用时 `enabled` 恒为 false、`agentHostEnabled` 上下文键为 false，编辑器窗口的 Restart/Debug/Profile Agent Host 命令随之不可用（Profile 在 Agents 窗口的前置条件不读该键，未验证 Agents 窗口），与用户设置 `chat.disableAIFeatures: true` 时状态相同；② 只要 renderer 门控，主进程仍有三个不读 `enabled` 的 spawn 入口——`vscode:restartAgentHost`（`restartAgentHost()` 发送，`AgentHostProcessManager.restart()` 无条件 `_start()`）、企业 OTel 策略变化（`_onRequestRestart` 触发同一条 `restart()`）、`app.ts` 在 `VSCODE_GENERATE_NODE_COMPILE_CACHE=1` 或 `VSCODE_MEASURE_NODE_COMPILE_CACHE=1` 时的 `agentHostProcessManager.start()`——所以 `ElectronAgentHostStarter.start()` 开头也用同一谓词拒绝，并抛 `AgentHostStartError(..., true)`：restart 与 OTel 两条只记录 `AgentHostProcessManager: failed to restart agent host`，窗口连接收到 `fatal: true` 错误响应，编译缓存模式下 `app.ts` 在 `ready` 前 `await` 的 `start()` 把 fatal 错误交给 `main.ts` 的 `quit()`，应用启动阶段退出（Nyala 无 `quality`，构造流程不会设置该变量）。`missionControlSharingService.ts:292` 的 `startAgentHost()` 因 `_configure()` 在 `sentiment.hidden`（PR #26 的 `chatSetupHidden`）时提前返回而不会执行，即使执行也只到主进程门控。风险：上游若新增不经过 `ElectronAgentHostStarter.start()` 的启动方式，主进程门控不覆盖（原生冒烟「Agent Host 不启动」会 FAIL）；Web 版 `WebAgentHostEnablementService` 未改，Nyala 当前不发 Web。被否决的替代方案：① 只改 `AgentHostPrewarmContribution`：`src/` 下另有 22 个非测试文件读取该服务（包括远程 Agent Host 客户端、Chat 的 Agent Host contribution、Agents 窗口的 provider），上下文键也仍为 true；② 只在主进程拒绝启动：renderer 仍会连接，每次预启动走失败日志与错误通知，UI 仍认为可用（本方案保留 renderer 门控，主进程是第二层）；③ 只改 `AgentHostProcessManager.restart()`：restart 只是 `_start()` 的入口之一，挡不住 `app.ts` 的 `start()` 与窗口连接，且要把 `IProductService` 注入 manager，门控更难被 `nyala:validate-product` 断言；④ 只在 renderer 的 `restartAgentHost()` 里判断：主进程监听器接受任意窗口的 IPC，renderer 检查不是边界，OTel 与编译缓存放两条也不经过它；⑤ 改 `src/vs/code/electron-main/app.ts`：与 PR #35 在约 780 行附近重叠，且该文件与启动策略耦合最松，补丁更宽；⑥ 上游子类覆盖模式（在 `workbench.desktop.main.ts`、`sessions.desktop.main.ts` 注册 Nyala 子类）：这两个文件此前与 `1.143.0` 一致，改动即 +2，还要新增 `src/` 下的子类源文件（每个 +1），补丁面大于本方案，上游改构造参数时子类会静默漂移；⑦ 用产品默认值把 `chat.disableAIFeatures` 设为 true：本仓库没有产品级配置默认值机制，且这是用户可改的设置，用户改回即重新启动，不构成产品边界；⑧ 从 `workbench.desktop.main.ts` 去掉 Agent Host 服务注册：多个 contribution 依赖这些服务，DI 实例化会失败；⑨ 在 `agentHostEnablementService.ts` 内联判断空 ID：与 `chatEntitlementService.ts` 形成两份可能漂移的判断，单测只能覆盖其中一份。移除条件：Nyala 提供自己的默认 Chat Agent 或 Agent 运行时，并用新 ADR 重新决定 Agent Host 的启用条件；或上游让 Agent Host 的启用判断读取 `defaultChatAgent`。 | `nyalaDisabledChat.test.ts`（谓词对已发布产品为 false）、`nyalaAgentHostEnablement.test.ts`（从 `getSingletonServiceDescriptors()` 取注册的描述符、用空 ID 产品服务实例化，断言 `enabled.get() === false`；去掉门控后失败）、`nyala:validate-product`（断言两处门控仍在，含负向对照）、`typecheck-client`、原生冒烟「Agent Host 不启动」（同一一步内用 `vscode:restartAgentHost` 触发 restart，断言 main.log 只有 `failed to restart agent host`） |
| 拼写词典下载关闭 | `src/mainImpl.ts`（已计入） | 调用链：Electron 每创建一个 session（`Session` 构造函数）就调用 `SpellcheckService::InitializeDictionaries`，按 profile 偏好 `spellcheck.dictionaries`（为空时 `ElectronBrowserContext` 按系统 locale 填 `en-US`）加载 Hunspell 词典，本地 `Dictionaries/` 没有时从 `https://redirector.gvt1.com/edgedl/chrome/dict/` 下载（Chromium `spellcheck_hunspell_dictionary.cc`）。这与 `webPreferences.spellcheck` 无关，所以主窗口设为 false 仍会下载；发起方是 default session 本身，不是某个窗口。修复：`app.on('session-created', session => session.setSpellCheckerLanguages([]))`，在 `ready` 之前注册，覆盖 default session 与之后的所有 partition（含集成浏览器）。`session-created` 与构造函数在同一个任务内同步触发，而下载要等文件任务回调后才开始；清空偏好会触发 `LoadDictionaries` 重建词典列表，挂起的回调随旧对象一起作废。风险：所有 session 失去拼写检查，集成浏览器的拼写建议与「Add to Dictionary」不再出现；上游若把首个 session 的创建移到 `mainImpl.ts` 注册监听之前，该保护会失效（`nyala:validate-product` 只断言这行仍在，时序由原生冒烟的 NetLog 检查验证）。被否决的替代方案：① `webPreferences.spellcheck: false`：主窗口已经是 false，挡不住 session 级加载；② `setSpellCheckerEnabled(false)`：只改 `spellcheck.enabled`，`LoadDictionaries` 不读它，仍会下载；③ `setSpellCheckerDictionaryDownloadURL` 指向回环或空地址：下载机制仍在，改成一次失败的本地请求和错误日志；④ 放进 `CodeApplication.configureSession`（`app.ts`）：此时 default session 已由 `ProtocolMainService` 创建，错过 `session-created`，事后再清空与已排队的下载存在竞态；⑤ Chromium 开关或 feature：没有找到 Electron 43 中能阻止 `SpellcheckService` 加载词典的公开开关（未验证，不采用）。移除条件：产品需要拼写检查时，随产品打包词典或把 `setSpellCheckerDictionaryDownloadURL` 指向 Nyala 控制的地址（同时更新 ADR 0005）；或 Electron 提供不下载词典的 session 选项。 | `nyala:validate-product`（断言该行存在，含负向对照）、原生冒烟「NetLog 无非回环主机」（全新 `--user-data-dir`，`Dictionaries/` 为空） |
| P2 Runtime Bridge / N-201 Connections | `src/vs/platform/nyalaRuntime/{common/nyalaRuntimeIpc.ts,common/nyalaRuntimeRequest.ts,electron-main/nyalaRuntimeChannel.ts}`、`src/vs/workbench/contrib/nyala/connections/**`（均新增）；`src/vs/code/electron-main/app.ts`（已计入，+4 行）、`src/vs/platform/nyalaRuntime/electron-main/nyalaRuntimeMainHandler.ts`（已计入，新增 `get`/`createChannel` 与 feature 协商）、`src/vs/workbench/contrib/nyala/bootstrap/browser/{nyala.contribution.ts,nyalaConnectionsView.ts}`（已计入）。见 [ADR 0006](../docs/adr/0006-p2-workbench-runtime-bridge.md)。 | Renderer 只能调用六个白名单命令，参数在 Main 进程按 v1 合同校验，窗口 id 取自 IPC ctx；Session 与 `runtimeGeneration` 一并失效。风险：`app.ts` 的注册与上游 `initChannels` 相邻；`supportedFeatures` 必须与白名单同步，否则 Runtime 回 `PROTOCOL_MISMATCH`（已在 CI 中捕获一次）。 | `nyalaRuntimeRequest.test.ts`、`nyalaConnectionService.test.ts`、`nyalaRuntimeChannel.test.ts`（真实进程）、`typecheck-client`、四项必需检查 |
| Runtime Supervisor | `src/vs/code/electron-main/app.ts`；`src/vs/platform/nyalaRuntime/**`（新增） | Electron Main 为每个窗口启动一个 `nyala-runtime`（直接 spawn，不经 shell），完成 `runtime.hello` / `runtime.health`，崩溃后指数退避重启（500 ms 起、上限 10 s、连续 5 次），Reload 换代，窗口关闭与应用退出时先关 stdin、3 s 后 kill。`app.ts` 只加 import 与一次 `createInstance`；Handler 自己订阅 `ILifecycleMainService` / `IWindowsMainService` 的事件，并在 shutdown join 结束后 dispose 自身。风险：上游调整 `CodeApplication.startup()` 中 `UserDataProfilesHandler` 附近的代码时会冲突，按位置保留这两行即可；打包构建还没有 Runtime 二进制，Supervisor 进入 failed（warning 日志），IDE 照常启动。未采纳：由 `CodeApplication._register` 持有（关闭时先 dispose，进程被 kill 而不是有序退出）；改 `windowsMainService` / `lifecycleMainService`（多改上游文件）；放进 `utilityProcess` 或 Shared Process（多一层 JS 或 IPC）；所有窗口共享一个 Runtime（v1 Session 没有窗口归属）。见 [ADR 0004](../docs/adr/0004-runtime-supervisor.md)。移除条件：`app.ts` 的两行只在上游提供可注册 Main 进程组件的扩展点、或 Runtime 改由其他宿主托管时移除；`src/vs/platform/nyalaRuntime/**` 随 Runtime 存在而保留。 | 假 runtime 单测与真实 `cargo build` 产物集成测试（`Unit tests (node)` job）、`typecheck-client`、`valid-layers-check`、定向 ESLint / hygiene、`scripts/nyala/smoke-runtime.ts`（Windows 原生冒烟） |

## 同步记录

| 日期 | 上游 Tag / SHA | 上游增量 | 冲突与处理 | 回归 |
|---|---|---|---|---|
| 2026-12-16 | `1.143.0` `2d0b7506` → `1.151.0` `b0a88f1a` | 5547 commits / 11962 files | 133 个冲突中 112 个取目标标签，21 个逐项核对 Nyala 意图。初步解决用时 2 分 54 秒。 | [macOS、Web、扩展、Rust 与未覆盖项](upstream-compatibility.md) |
| 2026-10-29 | `1.142.0` `d956e8a6` → `1.143.0` `2d0b7506` | 731 commits / 3431 files | 53 个冲突：46 个纯上游分歧直接取上游版本（我们的差异来自 1.142 发行分支，上游主干已被新实现替代）；7 个含 Nyala 意图手工合并——`package.json`/`package-lock.json`（名称 `nyala-studio-dev`、版本 `0.0.1-dev.0`、两个 nyala 校验脚本）、`extensions/copilot/package.json`+`lock`（engines.vscode 钉在 `^0.0.1-dev.0`）、`.github/workflows/chat-lib-package.yml`（上游已改成 manual-only，Nyala 的分支过滤补丁自然失效，取上游）、debian `postinst.template`/`templates.template`（删 Microsoft apt 段，其余跟上游） | `typecheck-client`、`npm run compile`、`gulp hygiene`、`nyala:validate-product`、`nyala:validate-rpc`、`git diff --check` 全部通过（详见 `nyala/upstream-compatibility.md`） |

1.143.0 同步方法（脚本与产物留在 `sync/code-oss-1.143.0` 分支）：`git merge <tag>` 生成真正的合并提交，
上游全部 731 个提交与历史保持为祖先，不做 squash、不做 rebase。

## 维护规则

后续每次上游同步都应增加一行记录：上游 Tag/SHA、冲突文件、手工处理、回归命令和未覆盖平台。不得把此初始化 patch 当成 SQL 功能或发行签名完成证明。
