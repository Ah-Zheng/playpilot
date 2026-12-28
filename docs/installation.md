# 安裝與更新

> 一般使用者只需要 [README](../README.md#安裝) 的一行安裝指令，本文件給需要自訂安裝參數、手動安裝或從原始碼安裝的人。

## macOS 可攜包

每個版本提供 Apple Silicon（`darwin-arm64`）與 Intel（`darwin-x64`）兩種架構，各有兩種版本：

| 版本 | 內容 | 瀏覽器 |
|---|---|---|
| full | Node runtime + PlayPilot + Chromium | 內附 Chromium，離線可用 |
| lite（檔名帶 `-lite`） | Node runtime + PlayPilot | 使用系統 Google Chrome / Edge；沒有時安裝程式會詢問是否下載 Chromium（之後也可執行 `playpilot install-browser`） |

### 一鍵安裝

`get-playpilot.sh` 會自動判斷 CPU 架構、下載對應的包、驗證 SHA256 後執行 `install.sh`。預設來源是本專案的 [GitHub Releases](https://github.com/Ah-Zheng/playpilot/releases)，不需要 clone 專案。也可以改用任何 HTTPS 靜態檔案伺服器或共用資料夾，把 `release/` 內的檔案整包放上去即可。

```bash
# 從 GitHub Releases 安裝
curl -fsSL https://github.com/Ah-Zheng/playpilot/releases/latest/download/get-playpilot.sh | bash
curl -fsSL https://github.com/Ah-Zheng/playpilot/releases/latest/download/get-playpilot.sh | bash -s -- --full
curl -fsSL https://github.com/Ah-Zheng/playpilot/releases/latest/download/get-playpilot.sh | bash -s -- --version <x.y.z>   # 指定版本

# 從其他 HTTPS 伺服器安裝
curl -fsSL <發佈網址>/get-playpilot.sh | bash -s -- --from <發佈網址>

# 從共用資料夾安裝（自動以腳本所在目錄為來源）
bash /Volumes/<共用資料夾>/playpilot/get-playpilot.sh

# 移除
bash get-playpilot.sh --uninstall
```

參數：

| 參數 | 說明 |
|---|---|
| `--from <網址\|目錄>` | 發佈來源，預設為 GitHub Releases |
| `--full` / `--lite` | 版本，預設 lite（使用系統 Chrome / Edge，沒有時詢問是否下載 Chromium） |
| `--version <x.y.z>` | 指定版本，預設讀取來源的 `LATEST`。GitHub 來源會改抓 `releases/download/v<x.y.z>/`，之後 `playpilot update` 仍會升到最新版 |
| `-y`, `--yes` | 不詢問，全部採用建議值 |
| `--no-modify-path` | 不修改 `~/.zshrc` 等 shell 設定檔 |
| `--no-browser` | 找不到 Chrome / Edge 時也不下載 Chromium |
| `--configure-claude` | 不詢問，直接設定 Claude Code |
| `--allow-unnotarized` | 對未公證的包移除隔離屬性（見 [packaging.md](packaging.md)） |

互動詢問從 `/dev/tty` 讀取，所以 `curl | bash` 也能回答；沒有終端機（例如 CI）時不會詢問，也不會修改任何設定檔，只套用明確指定的參數。對應的環境變數：`PLAYPILOT_DIST_URL`、`PLAYPILOT_VARIANT`、`PLAYPILOT_VERSION`、`PLAYPILOT_ASSUME_YES`、`PLAYPILOT_NONINTERACTIVE`、`PLAYPILOT_MODIFY_PATH`、`PLAYPILOT_INSTALL_BROWSER`。

### 手動安裝

M 系列晶片選 `arm64`，Intel 選 `x64`（左上角  →「關於這台 Mac」可查）：

```bash
tar xzf playpilot-<version>-darwin-arm64.tar.gz
./playpilot-<version>-darwin-arm64/install.sh
playpilot doctor
```

`install.sh` 會把程式放到 `~/.local/share/playpilot/versions/<名稱>`、以 `current` 連結指向目前版本，在 `~/.local/bin` 建立 `playpilot` / `pp` 連結，並連結 Skill 到 `~/.claude/skills/playpilot`（有 `~/.gemini` 時也會連結）。接著會依序詢問是否加入 `PATH`、下載 Chromium（找不到 Chrome / Edge 時）與設定 Claude Code，最後列出安裝結果；`install.sh` 支援與一鍵安裝相同的 `--yes`、`--no-modify-path`、`--no-browser`、`--configure-claude`、`--allow-unnotarized`。升級時解壓新版再執行一次 `install.sh` 即可，舊版會自動清除。可用的環境變數：`PLAYPILOT_INSTALL_DIR`、`PLAYPILOT_BIN_DIR`、`PLAYPILOT_SKIP_SKILL_LINK=1`、`PLAYPILOT_KEEP_OLD=1`。

安裝時會在 `~/.local/share/playpilot/install-info` 記錄發佈來源、lite／full 與指令目錄，供 `playpilot update` 沿用；手動解壓安裝沒有來源記錄，第一次更新請加 `--from <發佈網址或共用資料夾>`。

更新與移除：

```bash
playpilot update --check          # 只檢查是否有新版（可加 --json）
playpilot update                  # 下載、驗證並安裝最新版（--yes 不詢問、--force 強制重裝、--from 指定來源）
playpilot uninstall               # 移除程式、連結與 PATH 設定（--yes 不詢問），保留 ~/.playpilot 狀態與登入態
```

`update` 只接受 HTTPS 網址或本機／共用資料夾作為來源，實際下載與 SHA256 驗證由包內的 `get-playpilot.sh` 執行；0.8.1（含）以前的包未內附該腳本，請重跑一次一鍵安裝指令後即可使用。原始碼安裝請改用 `git pull && ./scripts/setup.sh`。

### 瀏覽器來源

`playpilot start --browser <source>` 或環境變數 `PLAYPILOT_BROWSER` 可指定 `auto`（預設，依序嘗試 bundled → chrome → msedge）、`bundled`、`chrome`、`msedge`、`firefox`、`webkit`。`playpilot status` 會顯示實際使用的來源。

#### Firefox 與 Safari（WebKit）

`firefox`、`webkit` 使用 Playwright 管理的引擎，需先下載：`playpilot install-browser firefox`、`playpilot install-browser webkit`（或 `all`）。`webkit` 是 Safari 使用的渲染引擎，**不是**系統的 Safari.app。`auto` 不會自動退回這兩個引擎，必須明確指定 `--browser`（`start`、`test`、`perf` 皆適用）。

限制：`--netlog`、`perf`、`viewport --mobile／--desktop` 的裝置模擬切換依賴 Chromium 的 CDP／NetLog，在 Firefox／WebKit 上會以錯誤訊息拒絕；Firefox 不支援 `isMobile`，`--mobile` 時只套用 viewport、touch 與 User-Agent。

## 從原始碼安裝（開發者）

需要 Node.js 26+（專案內附 `.nvmrc`）與 `pnpm`。clone 專案後直接執行一鍵安裝腳本（會自動切換 `.nvmrc` 的 Node 26、安裝套件與 Chromium、編譯、在 `~/.local/bin` 建立 `playpilot` / `pp` 啟動腳本，並軟連結 Skill 到 `~/.claude/skills/playpilot`）：

```bash
./scripts/setup.sh
```

啟動腳本寫死安裝當下 Node 26 的絕對路徑，之後用 nvm 切到其他 Node 版本，`playpilot` 仍可使用且固定以 Node 26 執行。請確認 `~/.local/bin` 在 `PATH` 中；可用 `PLAYPILOT_BIN_DIR=<目錄>` 改放其他位置。

若想略過自動連結 Skill，可執行 `PLAYPILOT_SKIP_SKILL_LINK=1 ./scripts/setup.sh`。

也可以手動逐步安裝：

```bash
nvm use
pnpm install
pnpm --filter playpilot exec playwright install chromium
pnpm build
npm link   # 只在目前的 Node 版本下可用；要跨版本使用請改跑 setup.sh
```
