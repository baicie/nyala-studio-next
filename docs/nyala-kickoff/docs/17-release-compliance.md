# 17 · 开源发行、产品身份、依赖许可与更新

> 工程实施清单，不构成法律意见；发布前应根据当期产品配置、各许可证/服务条款再审计。

## 本机预览升级

[macOS 安装与恢复](../../adr/0016-macos-upgrade-recovery.md)使用固定产物目录、本地构建记录、应用 CDHash 与运行时 SHA-256，安装时复核签名和产品身份。临时签名不认证发行者，不启用联网更新，不授权外部包。首发前只验收当前构建和应用包回滚。正式签名、公证和分发验证暂缓至对外发行准备阶段。

## 开源许可

Code OSS `microsoft/vscode` 源码采用 MIT；保留原版权、许可证与 Notice；自有 Nyala 代码许可须确定是否 MIT 或其它兼容许可，依赖含 OSS native/third-party 许可，不能只复制 Code OSS 的 LICENSE 文件就宣称所有资产均授权。官方 Microsoft VS Code 发行版、图标/商标及 Marketplace 服务授权不同于其开源源码。

## 产品身份表

| 字段 | 独立化方向 |
|---|---|
| Product Name | Nyala Studio |
| executable / cli | 独立名称避免覆盖 `code` |
| user data dir | `.nyala-studio`（示意，需按 OS 规范） |
| protocol URI | `nyala://`（示意） |
| bundle id | `dev.nyala.studio`（示意，需实际唯一性审查） |
| Windows AppID | 自有 ID/GUID，不用 Code OSS GUID |
| crash/telemetry/update | 默认不指向微软服务 |
| extension gallery | VSIX 侧载，后续 Open VSX |

`product.json` 不是所有发行字段唯一来源，还须检查 build 脚本、installer、资源、服务字段、内部默认插件和签名配置。

## 发行渠道

- Preview/Stable 两渠道；版本语义、UpdateManifest、回滚策略独立。
- 首发：macOS arm64、Windows x64；Linux/ARM 逐步添加。
- macOS Code Signing/Notarization，Windows 签名/信誉，Linux Desktop Integration 后续。
- 生成 SBOM/许可证清单，扫描 npm/Rust CVE；升级要有校验 SHA/签名，禁止不受信任的 Sidecar。

## P0 实际审计结果（2026-10-19）

当前 `product.json` 和相关启动/构建配置已完成一轮初始化审计：

| 项目 | P0 状态 | 处理与边界 |
|---|---|---|
| 产品身份、数据目录、协议、平台 ID | 已替换为 Nyala | `Nyala Studio`、`.nyala-studio*`、`nyala://` 和独立开发态目录；发行前仍需确认 GUID/Bundle ID 的最终唯一性 |
| Copilot/Chat/Agent 默认入口 | 默认禁用 | `defaultChatAgent` 使用空扩展/供应商 ID，相关账号、entitlement、MCP、quota 和文档 URL 置空；Chat entitlement 在未配置扩展时短路。Copilot 源码仍保留用于上游构建兼容，不代表服务可用或获授权 |
| 同步、Marketplace、自动更新 | 默认关闭/未配置 | 未配置微软 Marketplace、同步和更新 feed；扩展以仓库内置和后续明确的 VSIX/Open VSX 策略为准 |
| 遥测/语音 | 未配置产品服务 | 产品字段中不再提供 voice WebSocket 或微软服务 URL；通用上游遥测代码仍存在，发布前需以最终构建参数和隐私声明复核 |
| 内置调试扩展 | 保留开源上游依赖 | `ms-vscode.js-debug-companion`、`ms-vscode.js-debug`、`ms-vscode.vscode-js-profile-table` 固定版本、SHA 和 GitHub 源码地址；这些是开源代码依赖，不是 Marketplace 在线服务。需在发行物中随附其许可证/NOTICE |
| Webview 外部资源 | 受限 allowlist | 默认外部 Webview CDN 地址已移除；server CSP 中保留的 `vscode-cdn.net` 仅是上游 Webview 运行所需的兼容 allowlist，发布前应决定是否改为本地资源并复核 CSP |
| 许可证/版权 | 保留上游归因 | Code OSS MIT 许可证和 Microsoft/第三方版权信息继续保留；Nyala 自有代码的发行许可与完整 SBOM 仍是发布前任务 |

这份表说明 P0 的默认边界已经落地，不构成微软服务、Marketplace、同步或 Copilot 的再分发授权。

## 外部服务审计

新版 Code OSS 1.142.0 的 `product.json` 含 Agent/Copilot 等默认服务配置字段。**默认保留源码不等于可以直接使用、发行这些服务**。应逐条确认：

1. 是否属于开源可再分发资产？
2. 是否需要微软账号、API 密钥或商业服务协议？
3. 是否有意外联网/遥测/数据上传？
4. 是否需要 UI 开关、删除 build asset 或替换默认源？
5. 不合法/不可用时如何友好降级或禁用？

disabled 配置中的扩展 ID 和 social provider ID 必须为空；尤其不能为 Microsoft provider 保留非空占位值，否则 Chat 的后台探测会把它当成可用认证入口并调用 `getSessions('microsoft', ...)`。

## 发布流程

1. Release Branch 从已通过测试的 `nyala/main` 创建。
2. Lockfile、Rust lock、依赖版本、产物 Hash 固定。
3. 本地构建/至少一个 CI 原生构建，通过 SQL E2E、安全与 License audit。
4. 签名、安装卸载、默认目录隔离、更新/回滚验证。
5. 生成 Release Notes：功能、已知限制、数据存储变更、SQL 安全注意事项。
6. 公开安装包的校验和、开源许可证、隐私声明/联系方式。

## 合规特别提醒

- 使用 Open VSX 时要遵守它的 API 条款与扩展本身的许可证，不保证 VS Code Marketplace 所有扩展可获取。
- 默认不采集数据库连接、SQL、Schema、结果数据。诊断报告需要明示用户选择、脱敏。
- 发行“一个可以执行生产 SQL 的 IDE”意味着安全确认、Secret 管理和错误提示并非可选 UX 美化。

## P6.2 · 1.0.0-rc.1 内部候选版复核

本轮允许本机与隔离 CI 验证，**公开分发仍为 BLOCKED**。正式签名、公证、旧版本兼容为 NOT RUN。发布前须关闭下列风险或逐项记录责任人、适用性判断、补偿措施和接受期限。重新构建或变更锁文件后重跑检查。

### 产品与隐私

- `scripts/nyala/validate-product.ts` 校验 Chat 默认身份、Agent Host 启动拒绝、Copilot 内置扩展排除、拼写词典下载限制和两个声明式连接器。另查 `product.json` 及安装版的服务配置。未设置微软扩展商店、产品更新、设置同步或遥测上报地址。内置 GitHub 与 Microsoft 认证扩展仍在，配置核对不能证明所有路径均无网络请求。
- 连接服务通过 `ISecretStorageService` 按端点读取凭据，拒绝明文持久化回退。三种数据库均由 Rust 运行时执行查询。检查 SQLite 只读打开和 `query_only`、PostgreSQL 只读会话和 MySQL 只读事务。同时使用最小权限账号。按[安装版矩阵](15-testing-performance.md)用隔离数据回归，禁止归档真实 SQL、凭据、结果、测试配置目录或外部工具会话。
- [历史记录](../../adr/0015-query-history.md)默认关闭。可选脱敏仍可能保留对象名。[Codex](../../adr/0018-sql-assistant.md)仅经用户预览、授权并自行执行命令后使用，问题和选中结构可能发往外部。复核单次快照、过期、撤销、拒绝越权及未绑定草稿。撤销不会收回外部客户端已取得的数据。

### 复查安装包与依赖公告

在与受审构建同提交的原生机器上使用仓库固定的 Node、pnpm 和已准备的 Rust 缓存。示例使用 macOS，Windows 上 `--app` 指向安装目录。清单输出目录必须尚不存在。已取得 CI 对应目标的清单时，可直接使用其 `licenses.json` 做后续比对。

```sh
node --experimental-strip-types scripts/nyala/validate-product.ts
node --experimental-strip-types --test scripts/nyala/release-inventory.test.ts
evidence="$(mktemp -d)"
node --experimental-strip-types scripts/nyala/release-inventory.ts \
  --app "/Applications/Nyala Studio.app" --out "$evidence/installed"
pnpm audit --registry=https://registry.npmjs.org/ --json > "$evidence/all.json"
pnpm audit --prod --registry=https://registry.npmjs.org/ --json > "$evidence/prod.json"
node --experimental-strip-types scripts/nyala/release-audit.ts \
  --inventory "$evidence/installed/licenses.json" --all "$evidence/all.json" \
  --production "$evidence/prod.json" > "$evidence/triage.json"
cargo audit --file rust/Cargo.lock --json > "$evidence/runtime.json"
```

- 逐条运行并保留退出状态。[pnpm audit](https://pnpm.io/cli/audit) 有命中时返回非零。网络错误、报告不完整或两次审计跨公告变动均需重跑。记录日期和锁文件 SHA-256，确保两份报告来自同一根锁。另在 `build`、`remote` 分别执行 pnpm 审计，在 `build/agent-sdk/agents/{claude,codex}` 分别执行 `npm audit --package-lock-only --ignore-scripts --json`。对其他 Rust 锁逐一执行 [cargo audit](https://rustsec.org/)，记录公告库提交和是否检查撤回版本。
- `sbom.cdx.json` 采用 [CycloneDX 1.6](https://cyclonedx.org/docs/1.6/json/)。`licenses.json` 记录平台、提交、锁文件与运行时摘要、归档和声明文件摘要。清单读取应用内 Electron 目标版本、内置扩展、ASAR 和磁盘 npm 模块，并核对模块版本存在于锁中。Rust 部分取目标平台正常依赖图，排除构建、开发和过程宏依赖。静态链接的 C 库、无独立清单的打包代码、Chromium 子组件和平台库仍需按来源核查。
- `triage.json` 按公告和版本分行。总数以报告的公告数为准。`manifest` 表示包名和版本在实包清单匹配。`bundle-review` 表示生产路径涉及根项目或已安装扩展，仍需检查打包代码。`workspace` 表示生产路径只见于其他工作区。`development` 表示仅在全量审计出现，仍需检查构建期风险。任何类别都不能直接推断可利用性。

### 首轮扫描与公开发布阻断项

2026-12-27 以 `585207676a2f4823e119ef0ac14624f5c604ca24` 的 macOS 安装版为基线。最终双平台版本、组件数和摘要以同提交验收证据为准。

| 范围 | 结果和处理 |
|---|---|
| 根工作区 57 个项目 | 全量 69 → 56 条公告，其中高危 34 → 31。生产 52 → 42，其中高危 28 → 26。两组均无严重级。升级隧道依赖、Axios、semver、KaTeX、两项 Markdown 扩展使用的 Zod 4 等。原生重装后须重查实包。|
| 桌面模块 | 基线匹配 6 个风险包版本。重点复查 `tar@7.5.24` 和 `zod@3.25.76`。前者用于构建和可选 SDK、语音归档解压。8 移除当前构建所用的 Parser 事件接口，并改变同步解压 API。仅用核验过的构建输入，禁用非受控下载，发布前迁移并复测。后者由沙箱运行时引入，须更新调用方并验证输入上限。|
| 已安装扩展的生产依赖 | Emmet 的 image-size、Microsoft 认证的 MSAL、Markdown 的 domutils 与 css-what，以及语言服务的 minimatch 均需核对最终打包路径。内部回归仅用受控工作区和测试账号，公开发行前升级、移除相关能力或证明受影响代码未交付。|
| SQL 运行时 | RustSec 公告库 `a2b2d223778c83426a56eee2f20ae3eb3127c50e`。锁文件漏洞 8 → 0。`chrono` 仍有停止维护告警 RUSTSEC-2026-0543，需跟踪日期类型替代方案。|
| 其他安装根与可选组件 | build 与 remote 的 pnpm 锁分别命中 15、25 条。前者用于构建，后者为独立服务端。可选 Codex SDK 锁 npm 审计为 0。Claude SDK 独立锁有 10 个风险包，含 cross-spawn 和 proxy-addr 两个严重级。当前助手通过用户已有的 Codex CLI 使用本地 MCP。启用可选 SDK 前须独立修复和复测。|
| 其他 Rust 锁 | CLI 命中 13 条，ripple 测试选择器、上游 Windows 更新器和 Copilot 启动器各 3 条。独立锁使用同份公告库，未检查撤回版本。两个打包脚本只编译 `nyala-runtime`。macOS 的 `bin/code` 是脚本。Windows 安装清单 `build/win32/nyala-studio.iss` 排除 `tools`、`bin/copilot-shim`。启用独立组件前另审。|
| 许可证 | 保留 Code OSS LICENSE、ThirdPartyNotices 和三个调试扩展的 Notices。对 `@vscode/copilot-api` 的 SEE LICENSE、`buildcheck` 和 `ssh2` 的独立许可文本、Codicons 署名以及 MPL/LGPL 组件逐项复核。禁用服务不能代替对随包 SDK、二进制和扩展的再分发授权审查。|
