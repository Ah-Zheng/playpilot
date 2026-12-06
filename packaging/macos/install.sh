#!/usr/bin/env bash
# PlayPilot 可攜包安裝腳本（隨包附帶）。
#   ./install.sh                       安裝或升級
#   ./install.sh --configure-claude    安裝並自動設定 ~/.claude/settings.json
#   ./install.sh --allow-unnotarized   允許對未公證可攜包移除隔離屬性（com.apple.quarantine）
#   ./install.sh --uninstall           移除程式與連結（保留 ~/.playpilot 狀態與登入態）
#
# 環境變數：
#   PLAYPILOT_INSTALL_DIR        安裝目錄（預設 ~/.local/share/playpilot）
#   PLAYPILOT_BIN_DIR            指令連結目錄（預設 ~/.local/bin）
#   PLAYPILOT_SKIP_SKILL_LINK    設為 1 時不連結 Claude / Gemini Skill
#   PLAYPILOT_CONFIGURE_CLAUDE   設為 1 時自動執行 playpilot setup-claude
#   PLAYPILOT_ALLOW_UNNOTARIZED  設為 1 時對未公證包移除 com.apple.quarantine（公司電腦請優先用已公證包）
#   PLAYPILOT_KEEP_OLD           設為 1 時保留舊版本目錄
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_ROOT="${PLAYPILOT_INSTALL_DIR:-$HOME/.local/share/playpilot}"
BIN_DIR="${PLAYPILOT_BIN_DIR:-$HOME/.local/bin}"
while [ "$INSTALL_ROOT" != "/" ] && [[ "$INSTALL_ROOT" == */ ]]; do INSTALL_ROOT="${INSTALL_ROOT%/}"; done
while [ "$BIN_DIR" != "/" ] && [[ "$BIN_DIR" == */ ]]; do BIN_DIR="${BIN_DIR%/}"; done
SKILL_TARGETS=("$HOME/.claude/skills")
[ -d "$HOME/.gemini" ] && SKILL_TARGETS+=("$HOME/.gemini/skills")

validate_install_root() {
  case "$INSTALL_ROOT" in
    ""|"/"|"$HOME"|"$HOME/.local"|"$HOME/.local/share"|"/usr"|"/usr/local"|"/opt"|"/tmp"|"/var")
      echo "錯誤: 不安全的安裝目錄 PLAYPILOT_INSTALL_DIR=${INSTALL_ROOT:-<空>}，請改用專用子目錄（例如 ~/.local/share/playpilot）" >&2
      exit 1
      ;;
  esac
}

read_info() {
  grep "^$1=" "$PKG_DIR/BUILD_INFO" 2>/dev/null | head -1 | cut -d= -f2-
}

# 只移除指向安裝目錄的連結，避免誤刪使用者自建的同名檔案
remove_link_if_ours() {
  local link="$1"
  if [ -L "$link" ] && [[ "$(readlink "$link")" == "$INSTALL_ROOT"/* ]]; then
    rm -f "$link"
    echo "    已移除: $link"
  fi
}

stop_current_daemon() {
  if [ -x "$INSTALL_ROOT/current/bin/playpilot" ]; then
    "$INSTALL_ROOT/current/bin/playpilot" stop >/dev/null 2>&1 || true
  fi
}

uninstall() {
  validate_install_root
  echo "==> 移除 PlayPilot"
  stop_current_daemon
  for name in playpilot pp; do
    remove_link_if_ours "$BIN_DIR/$name"
  done
  for target in "${SKILL_TARGETS[@]}"; do
    for skill in playpilot playpilot-test; do
      remove_link_if_ours "$target/$skill"
    done
  done
  rm -rf "$INSTALL_ROOT/versions" "$INSTALL_ROOT/current"
  rmdir "$INSTALL_ROOT" 2>/dev/null || true
  echo "    已刪除: $INSTALL_ROOT（versions / current）"
  echo "    狀態與登入態保留於 ${PLAYPILOT_HOME:-$HOME/.playpilot}，不需要可自行刪除"
}

check_arch() {
  local pkg_arch host_arch
  pkg_arch="$(read_info arch)"
  host_arch="$(uname -m)"
  # Rosetta 下的 shell 會回報 x86_64，以 sysctl 判斷實體 CPU
  if [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
    host_arch="arm64"
  fi
  if [ "$pkg_arch" = "arm64" ] && [ "$host_arch" != "arm64" ]; then
    echo "錯誤: 這是 Apple Silicon (arm64) 版，此電腦為 Intel，請改用 darwin-x64 版" >&2
    exit 1
  fi
  if [ "$pkg_arch" = "x64" ] && [ "$host_arch" = "arm64" ]; then
    echo "    注意: 這是 Intel (x64) 版，將透過 Rosetta 2 執行；建議改用 darwin-arm64 版"
  fi
}

install() {
  validate_install_root
  if [ ! -f "$PKG_DIR/BUILD_INFO" ] || [ ! -x "$PKG_DIR/runtime/node" ]; then
    echo "錯誤: 找不到 BUILD_INFO 或 runtime/node，請在解壓後的 PlayPilot 目錄中執行本腳本" >&2
    exit 1
  fi

  local name version variant
  name="$(basename "$PKG_DIR")"
  version="$(read_info version)"
  variant="$(read_info variant)"
  echo "==> 安裝 PlayPilot ${version}（${variant}）"
  check_arch

  if [ "$(read_info notarized)" != "true" ]; then
    if [ "${PLAYPILOT_ALLOW_UNNOTARIZED:-0}" = "1" ]; then
      echo "    此包未經 Apple 公證，依 --allow-unnotarized 移除隔離屬性（com.apple.quarantine）"
      xattr -dr com.apple.quarantine "$PKG_DIR" 2>/dev/null || true
    elif xattr -p com.apple.quarantine "$PKG_DIR/runtime/node" >/dev/null 2>&1; then
      echo "    提示: 此包未經 Apple 公證且帶有下載隔離屬性（為避免觸發公司 EDR 告警，預設不自動移除）。"
      echo "          公司環境請優先使用已簽章公證版；若確認來源可信，可加上 --allow-unnotarized 重新執行安裝。"
    fi
  fi

  local dest="$INSTALL_ROOT/versions/$name"
  stop_current_daemon
  if [ "$PKG_DIR" != "$dest" ]; then
    rm -rf "$dest"
    mkdir -p "$INSTALL_ROOT/versions"
    ditto "$PKG_DIR" "$dest"
  fi
  ln -sfn "versions/$name" "$INSTALL_ROOT/current"
  echo "    已安裝至: $dest"

  if [ "${PLAYPILOT_KEEP_OLD:-0}" != "1" ]; then
    for old in "$INSTALL_ROOT"/versions/*; do
      [ "$old" = "$dest" ] && continue
      rm -rf "$old"
      echo "    已清除舊版: $old"
    done
  fi

  mkdir -p "$BIN_DIR"
  for cmd in playpilot pp; do
    if [ -e "$BIN_DIR/$cmd" ] && [ ! -L "$BIN_DIR/$cmd" ]; then
      echo "    取代既有指令: $BIN_DIR/${cmd}（原為 scripts/setup.sh 產生的啟動腳本）"
    fi
    ln -sfn "$INSTALL_ROOT/current/bin/playpilot" "$BIN_DIR/$cmd"
  done
  echo "    已建立指令: $BIN_DIR/playpilot、$BIN_DIR/pp"

  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *)
      echo "    注意: $BIN_DIR 不在 PATH 中，請在 ~/.zshrc 加入："
      echo "      export PATH=\"$BIN_DIR:\$PATH\""
      ;;
  esac

  if [ "${PLAYPILOT_SKIP_SKILL_LINK:-0}" != "1" ]; then
    for target in "${SKILL_TARGETS[@]}"; do
      mkdir -p "$target"
      for skill in playpilot playpilot-test; do
        if [ -d "$INSTALL_ROOT/current/app/skills/$skill" ]; then
          ln -sfn "$INSTALL_ROOT/current/app/skills/$skill" "$target/$skill"
          echo "    已連結 Skill: $target/$skill"
        fi
      done
    done
  fi

  if [ "$variant" = "lite" ]; then
    echo "    lite 版不含 Chromium：預設使用系統 Google Chrome / Edge，"
    echo "    若都沒有請執行 playpilot install-browser 下載 Chromium"
  fi

  if [ -d "$HOME/.claude" ]; then
    if [ "${PLAYPILOT_CONFIGURE_CLAUDE:-0}" = "1" ]; then
      echo ""
      echo "==> 設定 Claude Code（~/.claude/settings.json）"
      "$BIN_DIR/playpilot" setup-claude || true
    elif [ -t 0 ] && [ -t 1 ]; then
      echo ""
      local reply=""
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
  "$BIN_DIR/playpilot" doctor || true
}

MODE="install"
while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall)
      MODE="uninstall"
      shift
      ;;
    --configure-claude)
      PLAYPILOT_CONFIGURE_CLAUDE=1
      shift
      ;;
    --allow-unnotarized)
      PLAYPILOT_ALLOW_UNNOTARIZED=1
      shift
      ;;
    *)
      echo "用法: $0 [--configure-claude] [--allow-unnotarized] [--uninstall]" >&2
      exit 1
      ;;
  esac
done

if [ "$MODE" = "uninstall" ]; then
  uninstall
else
  install
fi
