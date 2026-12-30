#!/usr/bin/env bash
# PlayPilot 可攜包安裝腳本（隨包附帶）。
#   ./install.sh                       安裝或升級（互動詢問 PATH、瀏覽器、Claude Code 設定，Enter 採預設值）
#   ./install.sh --yes                 不詢問，全部採用建議值（加入 PATH、缺瀏覽器時下載、設定 Claude Code）
#   ./install.sh --configure-claude    安裝並自動設定 ~/.claude/settings.json
#   ./install.sh --no-modify-path      不修改 shell 設定檔（~/.zshrc 等）
#   ./install.sh --no-browser          lite 版找不到瀏覽器時也不下載 Chromium
#   ./install.sh --allow-unnotarized   允許對未公證可攜包移除隔離屬性（com.apple.quarantine）
#   ./install.sh --uninstall           移除程式與連結（保留 ~/.playpilot 狀態與登入態）
#
# 互動詢問一律從 /dev/tty 讀取，因此 curl | bash 時也能回答；沒有終端機時不詢問，只採用明確指定的選項。
#
# 環境變數：
#   PLAYPILOT_INSTALL_DIR        安裝目錄（預設 ~/.local/share/playpilot）
#   PLAYPILOT_BIN_DIR            指令連結目錄（預設 ~/.local/bin）
#   PLAYPILOT_SKIP_SKILL_LINK    設為 1 時不連結 Claude / Gemini Skill
#   PLAYPILOT_ASSUME_YES         設為 1 時等同 --yes
#   PLAYPILOT_NONINTERACTIVE     設為 1 時不詢問（即使有終端機）
#   PLAYPILOT_CONFIGURE_CLAUDE   設為 1 時自動執行 playpilot setup-claude
#   PLAYPILOT_MODIFY_PATH        設為 0 時等同 --no-modify-path，設為 1 時不詢問直接加入
#   PLAYPILOT_INSTALL_BROWSER    設為 0 時等同 --no-browser，設為 1 時不詢問直接下載
#   PLAYPILOT_ALLOW_UNNOTARIZED  設為 1 時對未公證包移除 com.apple.quarantine（公司電腦請優先用已公證包）
#   PLAYPILOT_KEEP_OLD           設為 1 時保留舊版本目錄
#   PLAYPILOT_INSTALL_SOURCE     發佈來源（由 get-playpilot.sh 傳入），記錄於 install-info 供 playpilot update 沿用
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_ROOT="${PLAYPILOT_INSTALL_DIR:-$HOME/.local/share/playpilot}"
BIN_DIR="${PLAYPILOT_BIN_DIR:-$HOME/.local/bin}"
while [ "$INSTALL_ROOT" != "/" ] && [[ "$INSTALL_ROOT" == */ ]]; do INSTALL_ROOT="${INSTALL_ROOT%/}"; done
while [ "$BIN_DIR" != "/" ] && [[ "$BIN_DIR" == */ ]]; do BIN_DIR="${BIN_DIR%/}"; done
# 安裝資訊（來源、版本型態、指令目錄），供 playpilot update / uninstall 沿用
INSTALL_INFO_FILE="install-info"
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

ASSUME_YES="${PLAYPILOT_ASSUME_YES:-0}"
# 安裝結果摘要，最後統一輸出
SUMMARY=()
summary() {
  local tilde='~'
  SUMMARY+=("$1|${2//"$HOME"/$tilde}")
}

# 能否互動：curl | bash 時 stdin 是管線，改從 /dev/tty 讀取
can_prompt() {
  [ "$ASSUME_YES" != "1" ] && [ "${PLAYPILOT_NONINTERACTIVE:-0}" != "1" ] && (: </dev/tty) 2>/dev/null
}

# ask <提示> <預設 y|n>：回傳 0 表示同意。--yes 一律同意；
# 無法互動時一律不同意，避免在 CI 等環境未經同意修改使用者設定檔
ask() {
  local question="$1" default="$2" hint reply=""
  [ "$ASSUME_YES" = "1" ] && return 0
  can_prompt || return 1
  if [ "$default" = "y" ]; then hint="[Y/n]"; else hint="[y/N]"; fi
  read -r -p "    ? $question $hint " reply </dev/tty || true
  reply="${reply:-$default}"
  case "$reply" in
    [yY]|[yY][eE][sS]) return 0 ;;
    *) return 1 ;;
  esac
}

# 依使用者的登入 shell 決定要寫入的設定檔
shell_rc_file() {
  case "$(basename "${SHELL:-/bin/zsh}")" in
    bash) echo "$HOME/.bash_profile" ;;
    fish) echo "" ;;
    *) echo "${ZDOTDIR:-$HOME}/.zshrc" ;;
  esac
}

PATH_MARKER="# PlayPilot"
# 以 $HOME 表示家目錄（不用 ~：雙引號內的 ~ 不會展開，照抄會失效）
path_export_line() {
  local home_var='$HOME'
  echo "export PATH=\"${BIN_DIR/#"$HOME"/$home_var}:\$PATH\""
}

# 移除安裝時寫入的「# PlayPilot」與緊接的 export 行，其他內容不動
remove_path_line() {
  local rc line tmp
  rc="$(shell_rc_file)"
  [ -n "$rc" ] && [ -f "$rc" ] || return 0
  line="$(path_export_line)"
  grep -qxF "$line" "$rc" || return 0
  tmp="$(mktemp "${rc}.playpilot.XXXXXX")"
  MARKER="$PATH_MARKER" LINE="$line" awk '
    pending { pending = 0; if ($0 == ENVIRON["LINE"]) next; print held }
    $0 == ENVIRON["MARKER"] { pending = 1; held = $0; next }
    { print }
    END { if (pending) print held }
  ' "$rc" > "$tmp"
  cat "$tmp" > "$rc"
  rm -f "$tmp"
  echo "    已從 $rc 移除 PATH 設定"
}

ensure_path() {
  case ":$PATH:" in
    *":$BIN_DIR:"*)
      summary ok "PATH 已包含 $BIN_DIR"
      return
      ;;
  esac
  local rc line marker="$PATH_MARKER"
  rc="$(shell_rc_file)"
  line="$(path_export_line)"
  if [ -z "$rc" ]; then
    summary warn "$BIN_DIR 不在 PATH 中，請自行加入 shell 設定（fish: fish_add_path ${BIN_DIR}）"
    return
  fi
  if [ -f "$rc" ] && grep -qF "$line" "$rc"; then
    summary todo "$rc 已設定 PATH，開新終端機視窗後生效（或執行 source ${rc}）"
    return
  fi
  local mode="${PLAYPILOT_MODIFY_PATH:-ask}"
  if [ "$mode" = "1" ] || { [ "$mode" != "0" ] && ask "$BIN_DIR 不在 PATH 中，是否自動加入 ${rc}？" y; }; then
    printf '\n%s\n%s\n' "$marker" "$line" >> "$rc"
    summary todo "已將 $BIN_DIR 加入 ${rc}，開新終端機視窗後生效（或執行 source ${rc}）"
  else
    summary warn "$BIN_DIR 不在 PATH 中，請在 $rc 加入：$line"
  fi
}

# lite 版：沒有可用瀏覽器時詢問是否下載 Chromium（以 doctor --json 的 resolvedBrowser 判斷）
ensure_browser() {
  local report resolved
  report="$("$BIN_DIR/playpilot" doctor --json </dev/null 2>/dev/null || true)"
  if ! printf '%s' "$report" | grep -q '"resolvedBrowser"'; then
    summary warn "無法執行 playpilot 檢查瀏覽器，請執行 playpilot doctor 查看原因"
    return
  fi
  resolved="$(printf '%s' "$report" | sed -n 's/.*"resolvedBrowser": *"\([a-z]*\)".*/\1/p' | head -1)"
  if [ -n "$resolved" ]; then
    summary ok "瀏覽器：$resolved"
    return
  fi
  local mode="${PLAYPILOT_INSTALL_BROWSER:-ask}"
  if [ "$mode" = "1" ] || { [ "$mode" != "0" ] && ask "找不到 Google Chrome / Edge，是否下載 Chromium（約 150 MB）？" y; }; then
    echo "==> 下載 Chromium"
    if "$BIN_DIR/playpilot" install-browser </dev/null; then
      summary ok "瀏覽器：已下載 Chromium"
    else
      summary warn "Chromium 下載失敗，稍後可執行 playpilot install-browser 重試"
    fi
  else
    summary warn "沒有可用瀏覽器，請安裝 Google Chrome 或執行 playpilot install-browser"
  fi
}

ensure_claude() {
  [ -d "$HOME/.claude" ] || return 0
  if [ "${PLAYPILOT_CONFIGURE_CLAUDE:-0}" = "1" ] \
    || ask "偵測到 Claude Code，是否自動設定 ~/.claude/settings.json（沙箱排除與權限，會先備份）？" y; then
    echo "==> 設定 Claude Code（~/.claude/settings.json）"
    if "$BIN_DIR/playpilot" setup-claude </dev/null; then
      summary ok "Claude Code 設定已補齊"
    else
      summary warn "Claude Code 設定失敗，稍後可執行 playpilot setup-claude"
    fi
  else
    summary warn "略過 Claude Code 設定；在沙箱中使用前請執行 playpilot setup-claude"
  fi
  summary todo "重開 Claude Code，Skill 與設定才會載入"
}

print_summary() {
  local item level text icon todo=()
  echo ""
  echo "==> 安裝結果"
  for item in "${SUMMARY[@]}"; do
    level="${item%%|*}"
    text="${item#*|}"
    case "$level" in
      ok) icon="✅" ;;
      warn) icon="⚠️ " ;;
      todo) todo+=("$text"); continue ;;
    esac
    echo "    $icon $text"
  done
  if [ "${#todo[@]}" -gt 0 ]; then
    echo ""
    echo "==> 接下來"
    for text in "${todo[@]}"; do
      echo "    👉 $text"
    done
  fi
  echo ""
  local tilde='~'
  echo "    完整環境檢查：playpilot doctor"
  echo "    移除：${INSTALL_ROOT//"$HOME"/$tilde}/current/install.sh --uninstall"
}

# 來源由 get-playpilot.sh 以 PLAYPILOT_INSTALL_SOURCE 傳入；手動安裝時沿用上次記錄的來源
write_install_info() {
  local variant="$1" info="$INSTALL_ROOT/$INSTALL_INFO_FILE" source="${PLAYPILOT_INSTALL_SOURCE:-}"
  if [ -z "$source" ] && [ -f "$info" ]; then
    source="$(grep '^source=' "$info" | head -1 | cut -d= -f2-)"
  fi
  printf 'source=%s\nvariant=%s\nbin_dir=%s\n' "$source" "$variant" "$BIN_DIR" > "$info"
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
  remove_path_line
  rm -rf "$INSTALL_ROOT/versions" "$INSTALL_ROOT/current" "$INSTALL_ROOT/$INSTALL_INFO_FILE"
  rmdir "$INSTALL_ROOT" 2>/dev/null || true
  echo "    已刪除: ${INSTALL_ROOT}（versions / current）"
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
      echo "    此包未經 Apple 公證且帶有下載隔離屬性，macOS 可能會阻止執行（公司環境請優先使用已簽章公證版）。"
      # 預設 N：避免在公司電腦未經同意就繞過 Gatekeeper；--yes 也不會自動同意
      local reply=""
      if [ "${PLAYPILOT_NONINTERACTIVE:-0}" != "1" ] && (: </dev/tty) 2>/dev/null; then
        read -r -p "    ? 確認來源可信，要移除隔離屬性嗎？[y/N] " reply </dev/tty || true
      fi
      case "$reply" in
        [yY]|[yY][eE][sS])
          xattr -dr com.apple.quarantine "$PKG_DIR" 2>/dev/null || true
          echo "    已移除隔離屬性"
          ;;
        *)
          echo "    保留隔離屬性；若之後無法執行，可加上 --allow-unnotarized 重新安裝"
          ;;
      esac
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
  summary ok "指令：$BIN_DIR/playpilot、$BIN_DIR/pp（PlayPilot ${version}）"
  write_install_info "$variant"

  if [ "${PLAYPILOT_SKIP_SKILL_LINK:-0}" != "1" ]; then
    local linked=()
    for target in "${SKILL_TARGETS[@]}"; do
      mkdir -p "$target"
      for skill in playpilot playpilot-test; do
        if [ -d "$INSTALL_ROOT/current/app/skills/$skill" ]; then
          ln -sfn "$INSTALL_ROOT/current/app/skills/$skill" "$target/$skill"
          linked+=("$target/$skill")
        fi
      done
    done
    [ "${#linked[@]}" -gt 0 ] && summary ok "Skill：${linked[*]}"
  fi

  echo ""
  ensure_path
  ensure_browser
  ensure_claude
  print_summary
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
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    --no-modify-path)
      PLAYPILOT_MODIFY_PATH=0
      shift
      ;;
    --no-browser)
      PLAYPILOT_INSTALL_BROWSER=0
      shift
      ;;
    *)
      echo "用法: $0 [--yes] [--configure-claude] [--no-modify-path] [--no-browser] [--allow-unnotarized] [--uninstall]" >&2
      exit 1
      ;;
  esac
done

if [ "$MODE" = "uninstall" ]; then
  uninstall
else
  install
fi
