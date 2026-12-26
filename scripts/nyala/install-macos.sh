#!/bin/bash
# Build and install a local macOS preview. Run from a prepared Nyala checkout.
set -euo pipefail
cd "$(dirname "$0")/../.."

[[ "$(uname -s)" == Darwin ]] || { echo "Requires macOS." >&2; exit 1; }
arch="$(node -p 'process.arch')"
[[ "$arch" == arm64 && "$(uname -m)" == arm64 ]] || { echo "Requires native Apple Silicon Node.js." >&2; exit 1; }
[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]] || { echo "Requires Node.js 24 or newer." >&2; exit 1; }
exec node --experimental-strip-types scripts/nyala/install-macos.ts "$@"
