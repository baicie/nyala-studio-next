# Called by install-windows.ts from a prepared native Windows checkout.
#Requires -Version 7.4
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string] $Commit)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Join-Path $PSScriptRoot '../..')
if (-not $IsWindows -or (git rev-parse HEAD) -ne $Commit) { throw 'Expected the current Windows checkout.' }
$env:BUILD_SOURCEVERSION = $Commit
$env:VSCODE_ARCH = 'x64'
$env:CI = 'true'
if (-not $env:GOMAXPROCS) { $env:GOMAXPROCS = '3' }
if (-not $env:GOMEMLIMIT) { $env:GOMEMLIMIT = '2048MiB' }

# Upstream patches version resources of native dependencies, using the SDK
# to check for existing signatures. This does not sign a Nyala release.
if (-not (Get-Command signtool.exe -ErrorAction SilentlyContinue)) {
    $sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -File |
        Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $sdk) { throw 'Windows SDK x64 tools are required.' }
    $env:PATH = "$($sdk.DirectoryName);$env:PATH"
}

cargo build --locked --release --manifest-path rust/Cargo.toml -p nyala-runtime
node --experimental-strip-types scripts/nyala/validate-product.ts
if (Test-Path -LiteralPath .build/extensions) {
    $extensions = Get-Item -LiteralPath .build/extensions -Force
    if ($extensions.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected extensions link.' }
    Remove-Item -LiteralPath $extensions.FullName -Recurse -Force
}
pnpm run gulp copy-codicons compile-non-native-extensions-build compile-extension-media-build
node --max-old-space-size=4096 build/next/index.ts bundle --out out-vscode-min --target desktop --minify --nls
node --experimental-strip-types scripts/nyala/package-output.ts ../VSCode-win32-x64
pnpm run gulp vscode-win32-x64-min-ci
node --experimental-strip-types scripts/nyala/package-locale.ts "../VSCode-win32-x64/resources/app/out"
