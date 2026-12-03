#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/6] 檢查 Node.js 環境"
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  # shellcheck disable=SC1091
  source "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  if [ -f ".nvmrc" ]; then
    nvm use || nvm install
  fi
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 26 ]; then
  echo "錯誤: 需要 Node.js 26+，目前版本為 $(node -v)" >&2
  exit 1
fi
echo "    使用 Node.js $(node -v)"

echo "==> [2/6] 檢查 pnpm"
if ! command -v pnpm >/dev/null 2>&1; then
  echo "    未偵測到 pnpm，正在全域安裝 pnpm..."
  npm install -g pnpm
fi
echo "    使用 pnpm $(pnpm -v)"

echo "==> [3/6] 安裝專案相依套件"
pnpm install

echo "==> [4/6] 安裝 Playwright Chromium"
pnpm exec playwright install chromium

echo "==> [5/6] 編譯並全域連結 playpilot / pp"
pnpm build
npm link

echo "==> [6/6] 連結配套 Skill"
link_skill() {
  local target_dir="$1"
  mkdir -p "$target_dir"
  ln -sfn "$ROOT_DIR/skills/playpilot" "$target_dir/playpilot"
  echo "    已連結: $target_dir/playpilot -> $ROOT_DIR/skills/playpilot"
}

if [ "${PLAYPILOT_SKIP_SKILL_LINK:-0}" != "1" ]; then
  link_skill "$HOME/.claude/skills"
  if [ -d "$HOME/.gemini" ]; then
    link_skill "$HOME/.gemini/skills"
  fi
fi

echo ""
echo "PlayPilot 安裝完成！版本: $(playpilot --version)"
echo "試跑看看: playpilot open https://example.com && playpilot check && playpilot stop"
