#!/usr/bin/env bash
# PlayPilot 一鍵安裝腳本：自動判斷架構、下載可攜包、驗證 SHA256 後執行 install.sh。
#
# 用法：
#   curl -fsSL <發佈網址>/get-playpilot.sh | bash                    # 從 HTTP(S) 安裝（會互動詢問，Enter 採建議值）
#   curl -fsSL <發佈網址>/get-playpilot.sh | bash -s -- --yes         # 不詢問，全部採用建議值
#   curl -fsSL <發佈網址>/get-playpilot.sh | bash -s -- --full        # 安裝內附 Chromium 的 full 版
#   bash /path/to/shared/playpilot/get-playpilot.sh                   # 從共用資料夾安裝（自動以腳本所在目錄為來源）
#
# 參數：
#   --from <url|dir>        發佈來源（HTTPS 網址、本機或掛載的目錄）
#   --full | --lite         版本（預設 lite，使用系統 Chrome / Edge）
#   --version <x.y.z>       指定版本（預設讀取來源中的 LATEST）
#                           GitHub 的 releases/latest/download 來源會改抓 releases/download/v<x.y.z>
#   --allow-insecure-http   明確允許明文 http:// 來源（不建議，僅供受控內網使用）
#   --allow-unnotarized     允許對未經 Apple 公證的可攜包移除隔離屬性（公司環境請優先使用公證版）
#   -y, --yes               不詢問，全部採用建議值（加入 PATH、缺瀏覽器時下載、設定 Claude Code）
#   --configure-claude      安裝後自動執行 playpilot setup-claude 設定 ~/.claude/settings.json
#   --no-modify-path        不修改 shell 設定檔（~/.zshrc 等）
#   --no-browser            找不到 Chrome / Edge 時也不下載 Chromium
#   --uninstall             移除已安裝的 PlayPilot
#
# 環境變數：PLAYPILOT_DIST_URL、PLAYPILOT_VARIANT、PLAYPILOT_VERSION、
# PLAYPILOT_ALLOW_INSECURE_HTTP、PLAYPILOT_ALLOW_UNNOTARIZED、PLAYPILOT_ASSUME_YES、
# PLAYPILOT_MODIFY_PATH、PLAYPILOT_INSTALL_BROWSER 對應上述參數；
# install.sh 支援的 PLAYPILOT_INSTALL_DIR 等變數會直接傳遞下去。
set -euo pipefail

# 打包時寫入預設來源（PLAYPILOT_DIST_URL，未設定則為本專案的 GitHub Releases）
DEFAULT_DIST_URL="" # @@DIST_URL@@

fail() {
  echo "錯誤: $*" >&2
  exit 1
}

detect_arch() {
  local arch
  arch="$(uname -m)"
  # Rosetta 下的 shell 會回報 x86_64，以 sysctl 判斷實體 CPU
  if [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
    arch="arm64"
  fi
  case "$arch" in
    arm64) echo arm64 ;;
    x86_64) echo x64 ;;
    *) fail "不支援的 CPU 架構: $arch" ;;
  esac
}

# GitHub 的「最新版」下載網址；其 releases 根路徑會放在 BASH_REMATCH[1]
GITHUB_LATEST_PATTERN='^(https://github\.com/[^/]+/[^/]+/releases)/latest/download/?$'

# 依來源類型取得檔案：預設僅允許 HTTPS，明文 HTTP 需顯式 opt-in；其餘視為本機目錄
fetch() {
  local src="$1" name="$2" dest="$3" allow_http="${4:-0}"
  case "$src" in
    https://*)
      curl -fSL --proto '=https' --proto-redir '=https' --progress-bar "${src%/}/$name" -o "$dest"
      ;;
    http://*)
      if [ "$allow_http" != "1" ]; then
        fail "基於安全考量預設拒絕明文 HTTP 來源（${src}）；請改用 https://，或加上 --allow-insecure-http 明確承擔風險"
      fi
      curl -fSL --proto '=http,https' --proto-redir '=http,https' --progress-bar "${src%/}/$name" -o "$dest"
      ;;
    *)
      cp "${src%/}/$name" "$dest"
      ;;
  esac
}

validate_version() {
  local v="$1"
  if [[ ! "$v" =~ ^[A-Za-z0-9._-]+$ ]] || [[ "$v" == *".."* ]]; then
    fail "版本號格式不合法: $v"
  fi
}

verify_sha256() {
  local sha_file="$1" tar_file="$2" expected_name="$3"
  local line expected_hash file_field actual_hash
  line="$(head -n 1 "$sha_file" | tr -d '\r')"
  [ -n "$line" ] || fail "校驗檔為空: $sha_file"
  expected_hash="$(printf '%s\n' "$line" | awk '{print $1}')"
  file_field="$(printf '%s\n' "$line" | awk '{print $2}')"
  file_field="${file_field#\*}"
  file_field="${file_field#./}"
  if [[ ! "$expected_hash" =~ ^[0-9a-fA-F]{64}$ ]] || [ "$file_field" != "$expected_name" ]; then
    fail "校驗檔格式異常或檔名不符（預期 ${expected_name}，收到 ${file_field:-<空>}）"
  fi
  actual_hash="$(shasum -a 256 "$tar_file" | awk '{print $1}')"
  if [ "$(printf '%s' "$actual_hash" | tr 'A-F' 'a-f')" != "$(printf '%s' "$expected_hash" | tr 'A-F' 'a-f')" ]; then
    fail "$expected_name SHA256 驗證失敗，檔案可能損毀或遭竄改"
  fi
}

cleanup_tmp() {
  [ -n "${tmp:-}" ] && rm -rf "$tmp"
}

main() {
  [ "$(uname -s)" = "Darwin" ] || fail "目前只提供 macOS 可攜包"

  local src="${PLAYPILOT_DIST_URL:-}"
  local variant="${PLAYPILOT_VARIANT:-lite}"
  local version="${PLAYPILOT_VERSION:-}"
  local allow_http="${PLAYPILOT_ALLOW_INSECURE_HTTP:-0}"
  local allow_unnotarized="${PLAYPILOT_ALLOW_UNNOTARIZED:-0}"
  local configure_claude="${PLAYPILOT_CONFIGURE_CLAUDE:-0}"
  local install_args=()
  local uninstall=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --from)
        [ $# -ge 2 ] && [ -n "${2:-}" ] || fail "--from 需要指定發佈來源"
        src="$2"
        shift 2
        ;;
      --full) variant=full; shift ;;
      --lite) variant=lite; shift ;;
      --version)
        [ $# -ge 2 ] && [ -n "${2:-}" ] || fail "--version 需要指定版本號"
        version="$2"
        shift 2
        ;;
      --allow-insecure-http) allow_http=1; shift ;;
      --allow-unnotarized) allow_unnotarized=1; shift ;;
      --configure-claude) configure_claude=1; shift ;;
      -y|--yes|--no-modify-path|--no-browser) install_args+=("$1"); shift ;;
      --uninstall) uninstall=1; shift ;;
      -h|--help)
        if [ -f "${BASH_SOURCE[0]:-}" ]; then
          sed -n '2,24p' "${BASH_SOURCE[0]}"
        else
          echo "請參考 docs/installation.md 的「一鍵安裝」"
        fi
        exit 0
        ;;
      *) fail "未知參數 $1" ;;
    esac
  done

  if [ "$uninstall" = "1" ]; then
    local installed="${PLAYPILOT_INSTALL_DIR:-$HOME/.local/share/playpilot}/current/install.sh"
    [ -f "$installed" ] || fail "找不到已安裝的 PlayPilot（${installed}）"
    exec bash "$installed" --uninstall
  fi

  # 未指定來源時：以檔案執行（非 curl | bash）且沒有預設來源，使用腳本所在目錄；
  # 預設來源是 GitHub、但腳本旁有 LATEST（整包複製到共用資料夾）時，同樣使用所在目錄
  if [ -z "$src" ]; then
    local script_dir=""
    if [ -f "${BASH_SOURCE[0]:-}" ]; then
      script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    fi
    src="$DEFAULT_DIST_URL"
    if [ -n "$script_dir" ]; then
      if [ -z "$src" ] || { [[ "$src" =~ $GITHUB_LATEST_PATTERN ]] && [ -f "$script_dir/LATEST" ]; }; then
        src="$script_dir"
      fi
    fi
  fi
  [ -n "$src" ] || fail "未指定發佈來源，請加上 --from <網址或目錄> 或設定 PLAYPILOT_DIST_URL"
  src="${src#file://}"
  case "$src" in
    *$'\n'*|*$'\r'*) fail "發佈來源不可包含換行字元" ;;
    http://*|https://*) ;;
    *)
      [ -d "$src" ] || fail "發佈來源目錄不存在: $src"
      src="$(cd "$src" && pwd)"
      ;;
  esac
  case "$variant" in full|lite) ;; *) fail "版本只支援 full | lite" ;; esac
  if [[ "$src" == http://* ]] && [ "$allow_http" = "1" ]; then
    echo "警告: 正使用明文 HTTP 來源（${src}），傳輸過程無法防止中間人竄改" >&2
  fi

  # 須為全域變數：EXIT/INT/TERM trap 在 main 返回或中斷時仍能清理
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/playpilot-get.XXXXXX")"
  trap cleanup_tmp EXIT
  trap 'cleanup_tmp; exit 130' INT
  trap 'cleanup_tmp; exit 143' TERM

  if [ -z "$version" ]; then
    fetch "$src" LATEST "$tmp/LATEST" "$allow_http" || fail "無法從 $src 讀取 LATEST，請確認來源或以 --version 指定版本"
    version="$(tr -d '[:space:]' < "$tmp/LATEST")"
    [ -n "$version" ] || fail "LATEST 內容為空"
  fi
  # latest/download 只有最新版的檔案，版本確定後改抓該版 Release；
  # src 維持原值，記錄到 install-info 後 playpilot update 仍能找到最新版
  local base="$src"
  if [[ "$src" =~ $GITHUB_LATEST_PATTERN ]]; then
    version="${version#v}"
    base="${BASH_REMATCH[1]}/download/v$version"
  fi
  validate_version "$version"

  local arch name
  arch="$(detect_arch)"
  name="playpilot-$version-darwin-$arch"
  [ "$variant" = "lite" ] && name="$name-lite"

  echo "==> 下載 ${name}（來源: ${base}）"
  fetch "$base" "$name.tar.gz.sha256" "$tmp/$name.tar.gz.sha256" "$allow_http" || fail "找不到 $name.tar.gz.sha256"
  fetch "$base" "$name.tar.gz" "$tmp/$name.tar.gz" "$allow_http" || fail "找不到 $name.tar.gz"

  echo "==> 驗證 SHA256"
  verify_sha256 "$tmp/$name.tar.gz.sha256" "$tmp/$name.tar.gz" "$name.tar.gz"

  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  # 記錄來源，供 playpilot update 沿用
  PLAYPILOT_INSTALL_SOURCE="$src" \
    PLAYPILOT_CONFIGURE_CLAUDE="$configure_claude" \
    PLAYPILOT_ALLOW_UNNOTARIZED="$allow_unnotarized" \
    bash "$tmp/$name/install.sh" ${install_args[@]+"${install_args[@]}"}
}

# 包在函式中最後才呼叫，避免 curl | bash 下載中斷時執行到不完整的腳本
main "$@"
