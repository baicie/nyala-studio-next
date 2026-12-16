#!/bin/bash
# Build and install a local macOS preview. Run from a prepared Nyala checkout.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$(uname -s)" == Darwin ]] || { echo "Requires macOS." >&2; exit 1; }
arch="$(node -p 'process.arch')"
[[ "$arch" == arm64 && "$(uname -m)" == arm64 ]] || { echo "Requires native Apple Silicon Node.js." >&2; exit 1; }
app="/Applications/Nyala Studio.app"
package="../VSCode-darwin-$arch/Nyala Studio.app"
export GOMAXPROCS="${GOMAXPROCS:-3}"
BUILD_SOURCEVERSION="$(git rev-parse HEAD)"
export BUILD_SOURCEVERSION

# Use the upstream desktop pipeline, excluding the optional Copilot extension.
cargo build --locked --release --manifest-path rust/Cargo.toml -p nyala-runtime
node --experimental-strip-types scripts/nyala/validate-product.ts
rm -rf .build/extensions
pnpm run gulp copy-codicons compile-non-native-extensions-build compile-extension-media-build
GOMEMLIMIT="${GOMEMLIMIT:-1536MiB}" node --max-old-space-size=4096 build/next/index.ts bundle --out out-vscode-min --target desktop --minify --nls
CI=true pnpm run gulp "vscode-darwin-$arch-min-ci"

# Sign from the embedded executable outwards. This identity is for local use only.
install -m 755 rust/target/release/nyala-runtime "$package/Contents/MacOS/nyala-runtime"
codesign --force --sign - --timestamp=none "$package/Contents/MacOS/nyala-runtime"
codesign --force --deep --sign - --timestamp=none "$package"
codesign --verify --deep --strict "$package"

# Never terminate a user session or overwrite an unrelated app. Keep the last
# installation available until the new copy has passed the SQLite smoke test.
if [[ -L "$app" ]] || { [[ -e "$app" ]] && [[ "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" != dev.nyala.studio ]]; }; then
	echo "Unexpected application at $app" >&2
	exit 1
fi
if pgrep -f "^$app/Contents/MacOS/Nyala Studio( |$)" >/dev/null; then
	echo "Quit Nyala Studio before replacing it. The new package is in $package." >&2
	exit 1
fi
stage="$(mktemp -d /Applications/.nyala-install.XXXXXXXX)"
rollback() {
	if [[ -d "$stage/previous.app" ]]; then
		if [[ -d "$app" ]]; then mv "$app" "$stage/failed.app"; fi
		mv "$stage/previous.app" "$app"
	elif [[ -f "$stage/first-install" && -d "$app" ]]; then
		mv "$app" "$stage/failed.app"
	fi
	rm -rf "$stage"
}
trap rollback EXIT
ditto "$package" "$stage/new.app"
if [[ -d "$app" ]]; then
	mv "$app" "$stage/previous.app"
else
	touch "$stage/first-install"
fi
mv "$stage/new.app" "$app"
codesign --verify --deep --strict "$app"
node --experimental-strip-types scripts/nyala/smoke-sqlite.ts --app "$app"
trap - EXIT
rm -rf "$stage"
open -g "$app"
