#!/bin/bash
# Internal build step. install-macos.ts holds the package lock and records the verified build.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$1" == "$(git rev-parse HEAD)" ]]
export BUILD_SOURCEVERSION="$1"
export GOMAXPROCS="${GOMAXPROCS:-3}"
package="../VSCode-darwin-arm64/Nyala Studio.app"

# Use the upstream desktop pipeline, excluding the optional Copilot extension.
cargo build --locked --release --manifest-path rust/Cargo.toml -p nyala-runtime
node --experimental-strip-types scripts/nyala/validate-product.ts
rm -rf .build/extensions
pnpm run gulp copy-codicons compile-non-native-extensions-build compile-extension-media-build
GOMEMLIMIT="${GOMEMLIMIT:-1536MiB}" node --max-old-space-size=4096 build/next/index.ts bundle --out out-vscode-min --target desktop --minify --nls
node --experimental-strip-types scripts/nyala/package-output.ts "${package%/*}"
CI=true pnpm run gulp "vscode-darwin-arm64-min-ci"
node --experimental-strip-types scripts/nyala/package-locale.ts "$package/Contents/Resources/app/out"

# Sign from the embedded executable outwards. This identity is for local use only.
install -m 755 rust/target/release/nyala-runtime "$package/Contents/MacOS/nyala-runtime"
codesign --force --sign - --timestamp=none "$package/Contents/MacOS/nyala-runtime"
codesign --force --deep --sign - --timestamp=none "$package"
codesign --verify --deep --strict "$package"
