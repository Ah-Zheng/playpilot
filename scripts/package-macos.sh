#!/usr/bin/env bash
# 產生 macOS 可攜包（內附 Node runtime，可選內附 Chromium），可簽章並送 Apple 公證。
#
# 用法：
#   bash scripts/package-macos.sh [-i|--interactive] [--all] [--arch arm64|x64]... [--variant full|lite]... [--skip-build]
#   在互動終端機未指定 --arch / --variant / --all 時，會自動開啟 TUI 多選介面；
#   加上 --all 或在非互動環境（如 CI）執行時，預設產出全部組合（arm64、x64 × full、lite）。
#
# 環境變數：
#   PLAYPILOT_NODE_VERSION     內附的 Node 版本（預設為目前 node 的版本，須 >= 26）
#   PLAYPILOT_SIGN_IDENTITY    codesign 身分，例如 "Developer ID Application: Name (TEAMID)"；未設定則不簽章
#   PLAYPILOT_NOTARY_PROFILE   notarytool keychain profile 名稱（xcrun notarytool store-credentials 建立）；
#                              未設定則不送公證，須搭配 PLAYPILOT_SIGN_IDENTITY
#   PLAYPILOT_DIST_URL         寫入 get-playpilot.sh 的預設下載來源，預設為本專案的 GitHub Releases
#                              （改用內部網址時勿提交至版控）
#
# 產出：release/playpilot-<version>-darwin-<arch>[-lite].tar.gz 與對應 .sha256，
#       以及一鍵安裝用的 release/get-playpilot.sh、release/LATEST
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build"
CACHE_DIR="$BUILD_DIR/cache"
OUT_DIR="$ROOT_DIR/release"
APP_STAGE="$BUILD_DIR/app"
DIST_URL="${PLAYPILOT_DIST_URL:-https://github.com/Ah-Zheng/playpilot/releases/latest/download}"

ARCHES=()
VARIANTS=()
SKIP_BUILD=0
FORCE_INTERACTIVE=0
FORCE_ALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --arch)
      [ $# -ge 2 ] || { echo "錯誤: --arch 需要指定值（arm64 | x64）" >&2; exit 1; }
      ARCHES+=("$2"); shift 2 ;;
    --variant)
      [ $# -ge 2 ] || { echo "錯誤: --variant 需要指定值（full | lite）" >&2; exit 1; }
      VARIANTS+=("$2"); shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    -i|--interactive) FORCE_INTERACTIVE=1; shift ;;
    --all) FORCE_ALL=1; shift ;;
    --) shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "錯誤: 未知參數 $1" >&2; exit 1 ;;
  esac
done

for a in "${ARCHES[@]+"${ARCHES[@]}"}"; do
  case "$a" in arm64|x64) ;; *) echo "錯誤: --arch 只支援 arm64 | x64" >&2; exit 1 ;; esac
done
for v in "${VARIANTS[@]+"${VARIANTS[@]}"}"; do
  case "$v" in full|lite) ;; *) echo "錯誤: --variant 只支援 full | lite" >&2; exit 1 ;; esac
done

SIGN_ID="${PLAYPILOT_SIGN_IDENTITY:-}"
NOTARY_PROFILE="${PLAYPILOT_NOTARY_PROFILE:-}"
if [ -n "$NOTARY_PROFILE" ] && [ -z "$SIGN_ID" ]; then
  echo "錯誤: 公證需要先簽章，請同時設定 PLAYPILOT_SIGN_IDENTITY" >&2
  exit 1
fi

NODE_VERSION="${PLAYPILOT_NODE_VERSION:-$(node -p process.version)}"
[[ "$NODE_VERSION" != v* ]] && NODE_VERSION="v$NODE_VERSION"
if [ "$(echo "$NODE_VERSION" | sed -E 's/^v([0-9]+).*/\1/')" -lt 26 ]; then
  echo "錯誤: 內附 Node 版本須 >= 26，目前為 ${NODE_VERSION}（可用 PLAYPILOT_NODE_VERSION 指定）" >&2
  exit 1
fi
VERSION="$(node -p "require('$ROOT_DIR/packages/cli/package.json').version")"

SHOULD_TUI=0
if [ "$FORCE_INTERACTIVE" = "1" ]; then
  SHOULD_TUI=1
elif [ "$FORCE_ALL" = "0" ] && [ ${#ARCHES[@]} -eq 0 ] && [ ${#VARIANTS[@]} -eq 0 ] && [ -t 0 ] && [ -t 2 ]; then
  SHOULD_TUI=1
fi

if [ "$SHOULD_TUI" = "1" ]; then
  TUI_ARGS=(
    --version "$VERSION"
    --node-version "$NODE_VERSION"
    --sign-label "${SIGN_ID:-（不簽章）}"
    --notary-label "${NOTARY_PROFILE:-（不公證）}"
  )
  if [ ${#ARCHES[@]} -gt 0 ]; then
    TUI_ARGS+=(--default-arches "$(IFS=,; echo "${ARCHES[*]}")")
  fi
  if [ ${#VARIANTS[@]} -gt 0 ]; then
    TUI_ARGS+=(--default-variants "$(IFS=,; echo "${VARIANTS[*]}")")
  fi
  if [ "$SKIP_BUILD" = "1" ]; then
    TUI_ARGS+=(--skip-build)
  fi

  TUI_STATUS=0
  TUI_OUTPUT="$(node "$SCRIPT_DIR/package-macos-tui.mjs" "${TUI_ARGS[@]}")" || TUI_STATUS=$?
  if [ "$TUI_STATUS" -eq 130 ]; then
    echo "已取消打包。"
    exit 0
  elif [ "$TUI_STATUS" -ne 0 ]; then
    exit "$TUI_STATUS"
  fi
  eval "$TUI_OUTPUT"
  ARCHES=("${TUI_ARCHES[@]}")
  VARIANTS=("${TUI_VARIANTS[@]}")
  SKIP_BUILD="$TUI_SKIP_BUILD"
fi

[ ${#ARCHES[@]} -eq 0 ] && ARCHES=(arm64 x64)
[ ${#VARIANTS[@]} -eq 0 ] && VARIANTS=(full lite)

echo "==> PlayPilot ${VERSION}，Node ${NODE_VERSION}，架構: ${ARCHES[*]}，版本: ${VARIANTS[*]}"
echo "    簽章: ${SIGN_ID:-（不簽章）}；公證: ${NOTARY_PROFILE:-（不公證）}"
mkdir -p "$CACHE_DIR" "$OUT_DIR"

# ---------- 1. 編譯並準備共用的 app 目錄（dist + 正式相依） ----------
stage_app() {
  echo "==> [1] 準備 app 目錄"
  if [ "$SKIP_BUILD" != "1" ]; then
    (cd "$ROOT_DIR" && pnpm build)
  fi
  rm -rf "$APP_STAGE"
  # pnpm deploy 會展開 workspace:* 相依並產生獨立目錄；搭配 hoisted 避免軟連結以利搬移與簽章
  (cd "$ROOT_DIR" && pnpm --filter playpilot deploy --prod --legacy \
    --config.node-linker=hoisted --config.confirmModulesPurge=false "$APP_STAGE")
  rsync -a "$ROOT_DIR/skills/" "$APP_STAGE/skills/"
  find "$APP_STAGE/dist" -name '*.map' -delete 2>/dev/null || true
  rm -f "$APP_STAGE/node_modules/.modules.yaml"
}

# ---------- 2. 下載並驗證 Node runtime ----------
fetch_node() {
  local arch="$1"
  local name="node-$NODE_VERSION-darwin-$arch"
  local dest="$CACHE_DIR/$name"
  if [ -x "$dest/bin/node" ]; then
    return
  fi
  echo "    下載 $name"
  local base="https://nodejs.org/dist/$NODE_VERSION"
  local tmp="$CACHE_DIR/$name.tar.gz"
  curl -fsSL "$base/SHASUMS256.txt" -o "$CACHE_DIR/SHASUMS256-$NODE_VERSION.txt"
  curl -fsSL "$base/$name.tar.gz" -o "$tmp"
  local expected actual
  expected="$(grep " $name.tar.gz\$" "$CACHE_DIR/SHASUMS256-$NODE_VERSION.txt" | awk '{print $1}')"
  actual="$(shasum -a 256 "$tmp" | awk '{print $1}')"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo "錯誤: $name.tar.gz SHA256 驗證失敗" >&2
    rm -f "$tmp"
    exit 1
  fi
  rm -rf "$dest"
  tar -xzf "$tmp" -C "$CACHE_DIR" "$name/bin/node" "$name/LICENSE"
  rm -f "$tmp"
}

# ---------- 3. 下載指定架構的 Chromium（full 版用） ----------
fetch_browsers() {
  local arch="$1"
  local dest="$CACHE_DIR/browsers-$arch"
  local marker="$dest/.playwright-$(node -p "require('$APP_STAGE/node_modules/playwright/package.json').version")"
  if [ -f "$marker" ]; then
    return
  fi
  local platform="mac15"
  [ "$arch" = "arm64" ] && platform="mac15-arm64"
  echo "    下載 Chromium（${platform}）"
  rm -rf "$dest"
  PLAYWRIGHT_BROWSERS_PATH="$dest" PLAYWRIGHT_HOST_PLATFORM_OVERRIDE="$platform" \
    node "$APP_STAGE/node_modules/playwright/cli.js" install chromium
  touch "$marker"
}

# ---------- 4. 簽章（由內而外：先個別 Mach-O，再 .framework / .app bundle） ----------
codesign_one() {
  codesign --force --timestamp --options runtime --preserve-metadata=entitlements \
    --sign "$SIGN_ID" "$1"
}

sign_package() {
  local pkg="$1"
  echo "    簽章 Mach-O 檔案"
  local f
  while IFS= read -r f; do
    codesign_one "$f"
  # universal binary 會多出 "(for architecture ...)" 子行，需排除
  done < <(find "$pkg" -type f -print0 | xargs -0 file -h |
    awk -F': ' '/Mach-O/ && !/\(for architecture / {print $1}' |
    awk -F/ '{print NF "\t" $0}' | sort -rn | cut -f2-)

  echo "    簽章 bundle"
  while IFS= read -r f; do
    codesign_one "$f"
  done < <(find "$pkg" -type d \( -name '*.app' -o -name '*.framework' \) |
    awk -F/ '{print NF "\t" $0}' | sort -rn | cut -f2-)

  codesign --verify --strict "$pkg/runtime/node"
  while IFS= read -r f; do
    codesign --verify --deep --strict "$f"
  done < <(find "$pkg" -type d -name '*.app' -not -path '*.app/*')
  echo "    簽章驗證通過"
}

notarize_package() {
  local pkg="$1"
  local zip="$BUILD_DIR/$(basename "$pkg")-notarize.zip"
  echo "    送出公證（可能需要數分鐘）"
  rm -f "$zip"
  ditto -c -k --keepParent "$pkg" "$zip"
  local output
  output="$(xcrun notarytool submit "$zip" --keychain-profile "$NOTARY_PROFILE" --wait 2>&1)" || true
  echo "$output" | sed 's/^/      /'
  rm -f "$zip"
  if ! echo "$output" | grep -q "status: Accepted"; then
    echo "錯誤: 公證未通過，可用 xcrun notarytool log <submission-id> --keychain-profile $NOTARY_PROFILE 查看原因" >&2
    exit 1
  fi
}

# ---------- 5. 組裝單一可攜包 ----------
assemble() {
  local arch="$1" variant="$2"
  local name="playpilot-$VERSION-darwin-$arch"
  [ "$variant" = "lite" ] && name="$name-lite"
  local pkg="$BUILD_DIR/out/$name"
  echo "==> 組裝 $name"

  rm -rf "$pkg"
  mkdir -p "$pkg/bin" "$pkg/runtime"
  local node_dir="$CACHE_DIR/node-$NODE_VERSION-darwin-$arch"
  cp "$node_dir/bin/node" "$pkg/runtime/node"
  cp "$node_dir/LICENSE" "$pkg/runtime/NODE_LICENSE"
  ditto "$APP_STAGE" "$pkg/app"
  cp "$ROOT_DIR/packaging/macos/launcher.sh" "$pkg/bin/playpilot"
  ln -s playpilot "$pkg/bin/pp"
  cp "$ROOT_DIR/packaging/macos/install.sh" "$pkg/install.sh"
  cp "$OUT_DIR/get-playpilot.sh" "$pkg/get-playpilot.sh"
  chmod +x "$pkg/bin/playpilot" "$pkg/install.sh" "$pkg/get-playpilot.sh" "$pkg/runtime/node"
  if [ "$variant" = "full" ]; then
    ditto "$CACHE_DIR/browsers-$arch" "$pkg/browsers"
    rm -f "$pkg"/browsers/.playwright-*
  fi

  local signed=false notarized=false
  if [ -n "$SIGN_ID" ]; then
    sign_package "$pkg"
    signed=true
    if [ -n "$NOTARY_PROFILE" ]; then
      notarize_package "$pkg"
      notarized=true
    fi
  fi

  # BUILD_INFO 為純文字、非 Mach-O，在簽章與公證之後寫入不影響簽章
  cat > "$pkg/BUILD_INFO" <<EOF
version=$VERSION
arch=$arch
variant=$variant
node=$NODE_VERSION
signed=$signed
notarized=$notarized
EOF

  COPYFILE_DISABLE=1 tar -czf "$OUT_DIR/$name.tar.gz" -C "$BUILD_DIR/out" "$name"
  (cd "$OUT_DIR" && shasum -a 256 "$name.tar.gz" > "$name.tar.gz.sha256")
  echo "    產出: $OUT_DIR/$name.tar.gz（$(du -h "$OUT_DIR/$name.tar.gz" | cut -f1)）"
}

stage_app
echo "==> [2] 準備 runtime 與瀏覽器"
for arch in "${ARCHES[@]}"; do
  fetch_node "$arch"
  for variant in "${VARIANTS[@]}"; do
    if [ "$variant" = "full" ]; then
      fetch_browsers "$arch"
      break
    fi
  done
done

echo "==> [3] 組裝可攜包"
# 一鍵安裝腳本須先產生：除了放在 release/，也會放進每個包供 playpilot update 使用
mkdir -p "$OUT_DIR"
# 以 ENVIRON 傳值避免 awk -v 解讀跳脫字元；%q 確保網址寫入後仍是合法的 shell 字串
DIST_URL_LINE="DEFAULT_DIST_URL=$(printf '%q' "$DIST_URL")" \
  awk '/# @@DIST_URL@@$/ { print ENVIRON["DIST_URL_LINE"]; next } { print }' \
  "$ROOT_DIR/packaging/macos/get-playpilot.sh" > "$OUT_DIR/get-playpilot.sh"
chmod +x "$OUT_DIR/get-playpilot.sh"
for arch in "${ARCHES[@]}"; do
  for variant in "${VARIANTS[@]}"; do
    assemble "$arch" "$variant"
  done
done

echo "==> [4] 產生 LATEST"
printf '%s\n' "$VERSION" > "$OUT_DIR/LATEST"
echo "    產出: $OUT_DIR/get-playpilot.sh、$OUT_DIR/LATEST（預設來源: ${DIST_URL}）"

echo ""
echo "完成，產出位於 $OUT_DIR"
