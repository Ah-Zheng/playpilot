#!/usr/bin/env bash
# PlayPilot 可攜包啟動腳本：以包內 Node runtime 執行，不依賴系統 Node。
set -euo pipefail

# 解析軟連結（~/.local/bin/playpilot → <安裝目錄>/current/bin/playpilot），找出包的根目錄
src="${BASH_SOURCE[0]}"
while [ -L "$src" ]; do
  dir="$(cd -P "$(dirname "$src")" && pwd)"
  src="$(readlink "$src")"
  [[ "$src" != /* ]] && src="$dir/$src"
done
ROOT="$(cd -P "$(dirname "$src")/.." && pwd)"

export PLAYPILOT_PACKAGE_ROOT="$ROOT"

# full 版內附 browsers/；lite 版沒有，install-browser 會裝到狀態目錄，升級後仍保留
if [ -n "${PLAYPILOT_BROWSERS_PATH:-}" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$PLAYPILOT_BROWSERS_PATH"
elif [ -d "$ROOT/browsers" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$ROOT/browsers"
else
  export PLAYWRIGHT_BROWSERS_PATH="${PLAYPILOT_HOME:-$HOME/.playpilot}/browsers"
fi

exec "$ROOT/runtime/node" "$ROOT/app/dist/cli.js" "$@"
