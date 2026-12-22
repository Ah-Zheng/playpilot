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
  echo "錯誤: 未偵測到 pnpm，請先執行 corepack enable 或參閱 https://pnpm.io/installation 安裝後重試" >&2
  exit 1
fi
echo "    使用 pnpm $(pnpm -v)"

echo "==> [3/6] 安裝專案相依套件"
pnpm install --frozen-lockfile

echo "==> [4/6] 安裝 Playwright Chromium"
pnpm --filter playpilot exec playwright install chromium

echo "==> [5/6] 編譯並安裝 playpilot / pp 啟動腳本"
pnpm build

# 啟動腳本寫死 Node 26 的絕對路徑，切換 nvm 版本後指令仍可用且固定以 Node 26 執行
NODE_BIN="$(command -v node)"
BIN_DIR="${PLAYPILOT_BIN_DIR:-$HOME/.local/bin}"
mkdir -p "$BIN_DIR"
for name in playpilot pp; do
  rm -f "$BIN_DIR/$name"
  cat > "$BIN_DIR/$name" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$ROOT_DIR/packages/cli/dist/cli.js" "\$@"
EOF
  chmod +x "$BIN_DIR/$name"
  echo "    已建立: ${BIN_DIR}/${name}（使用 ${NODE_BIN}）"
done

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "    注意: $BIN_DIR 不在 PATH 中，請在 ~/.zshrc 加入："
    echo "      export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

echo "==> [6/6] 連結配套 Skill"
link_skill() {
  local target_dir="$1"
  mkdir -p "$target_dir"
  for skill in playpilot playpilot-test; do
    if [ -d "$ROOT_DIR/skills/$skill" ]; then
      ln -sfn "$ROOT_DIR/skills/$skill" "$target_dir/$skill"
      echo "    已連結: $target_dir/$skill -> $ROOT_DIR/skills/$skill"
    fi
  done
}

if [ "${PLAYPILOT_SKIP_SKILL_LINK:-0}" != "1" ]; then
  link_skill "$HOME/.claude/skills"
  if [ -d "$HOME/.gemini" ]; then
    link_skill "$HOME/.gemini/skills"
  fi
fi

if [ -d "$HOME/.claude" ]; then
  if [ "${PLAYPILOT_CONFIGURE_CLAUDE:-0}" = "1" ]; then
    echo ""
    echo "==> 設定 Claude Code（~/.claude/settings.json）"
    "$BIN_DIR/playpilot" setup-claude || true
  elif [ -t 0 ] && [ -t 1 ]; then
    echo ""
    reply=""
    read -r -p "偵測到 Claude Code，是否自動設定 ~/.claude/settings.json（沙箱排除與權限）？[y/N] " reply || true
    case "$reply" in
      [yY]|[yY][eE][sS])
        "$BIN_DIR/playpilot" setup-claude || true
        ;;
      *)
        echo "    略過 Claude Code 設定；日後可執行 playpilot setup-claude 自動補齊"
        ;;
    esac
  else
    echo "    提示: 若在 Claude Code 沙箱環境使用，請執行 playpilot setup-claude 自動補齊 ~/.claude/settings.json"
  fi
fi

echo ""
echo "PlayPilot 安裝完成！版本: $("$BIN_DIR/playpilot" --version)"
echo "試跑看看: playpilot open https://example.com && playpilot check && playpilot stop"
