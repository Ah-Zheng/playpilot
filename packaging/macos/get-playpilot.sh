#!/usr/bin/env bash
# PlayPilot 一鍵安裝腳本：自動判斷架構、下載可攜包、驗證 SHA256 後執行 install.sh。
#
# 用法：
#   curl -fsSL <發佈網址>/get-playpilot.sh | bash                    # 從 HTTP(S) 安裝
#   curl -fsSL <發佈網址>/get-playpilot.sh | bash -s -- --full        # 安裝內附 Chromium 的 full 版
#   bash /path/to/shared/playpilot/get-playpilot.sh                   # 從共用資料夾安裝（自動以腳本所在目錄為來源）
#
# 參數：
#   --from <url|dir>        發佈來源（HTTP(S) 網址、本機或掛載的目錄）
#   --full | --lite         版本（預設 lite，使用系統 Chrome / Edge）
#   --version <x.y.z>       指定版本（預設讀取來源中的 LATEST）
#   --uninstall             移除已安裝的 PlayPilot
#
# 環境變數：PLAYPILOT_DIST_URL、PLAYPILOT_VARIANT、PLAYPILOT_VERSION 對應上述參數；
# install.sh 支援的 PLAYPILOT_INSTALL_DIR 等變數會直接傳遞下去。
set -euo pipefail

# 打包時可由 PLAYPILOT_DIST_URL 寫入預設來源，未寫入則需以 --from 或環境變數指定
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

# 依來源類型取得檔案：HTTP(S) 用 curl，其餘視為本機目錄
fetch() {
  local src="$1" name="$2" dest="$3"
  case "$src" in
    http://*|https://*) curl -fSL --progress-bar "${src%/}/$name" -o "$dest" ;;
    *) cp "${src%/}/$name" "$dest" ;;
  esac
}

main() {
  [ "$(uname -s)" = "Darwin" ] || fail "目前只提供 macOS 可攜包"

  local src="${PLAYPILOT_DIST_URL:-$DEFAULT_DIST_URL}"
  local variant="${PLAYPILOT_VARIANT:-lite}"
  local version="${PLAYPILOT_VERSION:-}"
  local uninstall=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --from) src="${2:-}"; shift 2 ;;
      --full) variant=full; shift ;;
      --lite) variant=lite; shift ;;
      --version) version="${2:-}"; shift 2 ;;
      --uninstall) uninstall=1; shift ;;
      -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" 2>/dev/null || echo "請參考 README 的「一鍵安裝」"; exit 0 ;;
      *) fail "未知參數 $1" ;;
    esac
  done

  if [ "$uninstall" = "1" ]; then
    local installed="${PLAYPILOT_INSTALL_DIR:-$HOME/.local/share/playpilot}/current/install.sh"
    [ -f "$installed" ] || fail "找不到已安裝的 PlayPilot（${installed}）"
    exec bash "$installed" --uninstall
  fi

  # 以檔案執行（非 curl | bash）且未指定來源時，使用腳本所在目錄
  if [ -z "$src" ] && [ -f "${BASH_SOURCE[0]:-}" ]; then
    src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  fi
  [ -n "$src" ] || fail "未指定發佈來源，請加上 --from <網址或目錄> 或設定 PLAYPILOT_DIST_URL"
  src="${src#file://}"
  case "$variant" in full|lite) ;; *) fail "版本只支援 full | lite" ;; esac

  # 須為全域變數：EXIT trap 在 main 返回後才執行，屆時區域變數已失效
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/playpilot-get.XXXXXX")"
  trap 'rm -rf "${tmp:-}"' EXIT

  if [ -z "$version" ]; then
    fetch "$src" LATEST "$tmp/LATEST" || fail "無法從 $src 讀取 LATEST，請確認來源或以 --version 指定版本"
    version="$(tr -d '[:space:]' < "$tmp/LATEST")"
    [ -n "$version" ] || fail "LATEST 內容為空"
  fi

  local arch name
  arch="$(detect_arch)"
  name="playpilot-$version-darwin-$arch"
  [ "$variant" = "lite" ] && name="$name-lite"

  echo "==> 下載 ${name}（來源: ${src}）"
  fetch "$src" "$name.tar.gz.sha256" "$tmp/$name.tar.gz.sha256" || fail "找不到 $name.tar.gz.sha256"
  fetch "$src" "$name.tar.gz" "$tmp/$name.tar.gz" || fail "找不到 $name.tar.gz"

  echo "==> 驗證 SHA256"
  (cd "$tmp" && shasum -a 256 -c "$name.tar.gz.sha256" >/dev/null) || fail "$name.tar.gz SHA256 驗證失敗，檔案可能損毀或遭竄改"

  tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
  bash "$tmp/$name/install.sh"
}

# 包在函式中最後才呼叫，避免 curl | bash 下載中斷時執行到不完整的腳本
main "$@"
