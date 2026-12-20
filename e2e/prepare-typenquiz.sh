#!/usr/bin/env bash
# Fetches the public MIT-licensed Base44 export Martin-Christian/typenquiz at a pinned commit and builds it
# exactly as exported: no source edits, only the env vars Base44's own README asks for.
set -euo pipefail
SHA=d0f0ffe0e47ccbf82691cc2cd1d13742bfab1993
DIR="${1:-$(dirname "$0")/.apps/typenquiz}"
APP_ID="${APP_ID:-typenquiz-local}"
if [ ! -f "$DIR/package.json" ]; then
  mkdir -p "$DIR"
  curl -fsSL "https://codeload.github.com/Martin-Christian/typenquiz/tar.gz/$SHA" | tar xz -C "$DIR" --strip-components=1
fi
cd "$DIR"
grep -q "MIT License" LICENSE
npm ci --no-audit --no-fund
VITE_BASE44_APP_ID="$APP_ID" npx vite build
echo "built $DIR/dist (commit $SHA, VITE_BASE44_APP_ID=$APP_ID)"
