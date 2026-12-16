#!/bin/bash
# Run the locally built Nyala desktop preview with a dedicated, persistent profile.
set -eu
umask 077
root="$(cd "$(dirname "$0")/../.." && pwd)"
app="$root/.build/electron/Nyala Studio.app"
profile="$HOME/Library/Application Support/Nyala Studio SQLite Preview"
if [[ ! -d "$app" || ! -f "$root/out/vs/workbench/workbench.common.main.js" || ! -x "$root/rust/target/debug/nyala-runtime" ]]; then
	printf '%s\n' 'Build the client, Electron and the debug Rust runtime before starting the preview.' >&2
	exit 1
fi
mkdir -p "$profile/user-data/User" "$profile/shared-data" "$profile/extensions"
settings="$profile/user-data/User/settings.json"
if [[ ! -e "$settings" ]]; then
	printf '%s\n' '{"workbench.secondarySideBar.defaultVisibility":"hidden","workbench.startupEditor":"none","chat.disableAIFeatures":true}' > "$settings"
fi
exec /usr/bin/open -n "$app" --env NODE_ENV=development --env VSCODE_DEV=1 --args "$root" \
	--user-data-dir="$profile/user-data" --shared-data-dir="$profile/shared-data" \
	--extensions-dir="$profile/extensions" --disable-extension=vscode.vscode-api-tests \
	--use-inmemory-secretstorage --disable-telemetry --disable-updates --disable-experiments \
	--skip-welcome --skip-release-notes
