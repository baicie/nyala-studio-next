# ADR 0017 · N-405 当前构建的原生安装验证

## 决策

Windows x64 与 macOS arm64 分别用本机工具构建。每个包包含同一提交的 Electron 桌面端和 Rust release 运行时。安装后通过隔离配置启动包内的工作台，执行 SQLite 查询并正常退出。首发前不提供旧预览格式兼容、正式签名、公证或在线更新。

上游打包任务会清空共享输出目录 `../VSCode-win32-x64` 或 `../VSCode-darwin-arm64`。构建入口和调用打包任务前都会检查目录，发现 `data` 或 `*-portable-data`（包括失效链接）立即停止。请将个人资料存放在输出目录之外，避免同时使用或修改待重新打包的应用。

## Windows x64

1.0.0-rc.1 增加[受管安装替换与恢复](0019-internal-candidate.md)。以下步骤仍用于首次安装。

在普通用户的本地工作树中使用 x64 Node.js、仓库固定版本的 pnpm、Rust MSVC、Visual Studio C++ 工具、Windows SDK 与 PowerShell 7.4 以上版本。先运行 `pnpm run preinstall` 和 `pnpm install --frozen-lockfile`。在仓库根目录运行以下命令。

```powershell
node --experimental-strip-types scripts/nyala/install-windows.ts --build-only
node --experimental-strip-types scripts/nyala/install-windows.ts --install-only
```

也可不加参数一次完成。安装后默认先运行隔离冒烟，再打开常用窗口。使用 `--no-open` 跳过常用窗口。构建和冒烟使用当前提交，请勿在同一输出目录并行构建。使用 `--install-only` 前不要切换提交。

- 复用上游 Windows 桌面打包任务与锁文件内的 Inno Setup。SDK 的 signtool 用于上游二进制资源处理。安装器位于 `.build/nyala-win32-x64/NyalaStudioSetup-x64.exe`。同目录的 `receipt.json` 记录提交、版本、安装器和关键文件的 SHA-256。摘要用于检测损坏或混包，无法认证发行者。只使用可信构建。
- 安装器使用 Nyala 自有的当前用户 AppId、快捷方式和卸载注册。目标固定为 `%LOCALAPPDATA%\Programs\Nyala Studio`，不提权、不改 PATH 或文件关联，不强制退出用户进程。只允许全新目录或空目录。重新安装前先保存文件、退出应用，在 Windows 的「已安装的应用」中卸载并检查剩余文件。禁止直接清空个人目录。
- 完成构建后可直接运行安装器。脚本安装额外校验收据和已安装文件并执行桌面冒烟。手动验证可运行 `node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --app "$env:LOCALAPPDATA\Programs\Nyala Studio"`。测试失败时保留安装现场，检查输出和证据目录。
- 打包版仅查找 `Nyala Studio.exe` 同目录的 `nyala-runtime.exe`。缺失或遇到链接时拒绝启动引擎，不使用开发版环境变量。继续通过原有的主进程监督器和受限 RPC 执行查询。

## macOS arm64

沿用 [ADR 0016](0016-macos-upgrade-recovery.md)。先执行 `scripts/nyala/install-macos.sh --build-only`，再用 `node --experimental-strip-types scripts/nyala/smoke-macos-install.ts` 在临时目录验证安装、查询、退出和卸载。日常配置保持独立。本机使用私有模拟废纸篓。在确认退出旧版后，通过 `scripts/nyala/install-macos.sh --install-only` 安装到应用程序目录。

## 双平台验证

[原生构建工作流](../../.github/workflows/nyala-native.yml)分别在 GitHub 托管的 Windows 和 macOS 上运行。Windows 只在全新托管环境调用自动卸载测试，核对卸载注册、程序文件、测试配置与未托管文件。macOS 在私有应用目录安装，托管环境有系统 trash 工具时验证真实回收，否则明确记录模拟范围。每个平台通过后保留安装产物、校验记录、组件清单和汇总测量值七天，禁止上传测试用户目录、数据库或凭据。按[测试矩阵](../nyala-kickoff/docs/15-testing-performance.md#双平台原生安装)记录每个构建的实际结果。
