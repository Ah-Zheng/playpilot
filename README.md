# PlayPilot

以 Playwright 為核心的輕量本機瀏覽器控制與網頁檢測 CLI，專為無 MCP / `claude-in-chrome` 環境下的開發者與 AI Agent 設計。

## 安裝（一般使用者）

只支援 macOS，不需要原始碼，也不需要自己裝 Node。在終端機貼上一行指令（實際網址請向維護者取得，或直接從共用資料夾執行）：

```bash
curl -fsSL <發佈網址>/get-playpilot.sh | bash
# 或從共用資料夾安裝
bash /Volumes/<共用資料夾>/playpilot/get-playpilot.sh
```

安裝程式會自動完成以下步驟，需要你同意的地方會詢問，直接按 Enter 就是採用建議值：

1. 判斷 CPU 架構、下載並驗證 SHA256，安裝 `playpilot` / `pp` 指令與 AI Skill
2. `~/.local/bin` 不在 `PATH` 時，詢問要不要加入 `~/.zshrc`
3. 電腦上沒有 Chrome 或 Edge 時，詢問要不要下載 Chromium
4. 偵測到 Claude Code 時，詢問要不要自動設定 `~/.claude/settings.json`（會先備份，且不開放 `~/.playpilot/auth/**`）

裝完會列出結果與還要做的事，通常只剩：**開新的終端機視窗**、**重開 Claude Code**。不想被詢問就加上 `--yes`（`curl ... | bash -s -- --yes`），全部採用建議值。

- 檢查環境：`playpilot doctor`
- 升級：`playpilot update`（`--check` 只檢查是否有新版），會沿用安裝時的來源與 lite／full 版本
- 移除：`playpilot uninstall`，會一併移除安裝時加入 `~/.zshrc` 的 PATH 設定，並保留 `~/.playpilot` 內的登入態
- 使用其他 AI 工具時，把 `~/.local/share/playpilot/current/app/skills/playpilot/SKILL.md` 放到該工具讀取 Skill 的位置

> Skill 只是給 AI 看的使用說明，實際操作瀏覽器的是 `playpilot` CLI，安裝程式會兩個一起裝好。

手動安裝、內附瀏覽器的 full 版與其他參數見「[macOS 可攜包](#macos-可攜包)」。

## 快速開始（開發者，從原始碼安裝）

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
pnpm exec playwright install chromium
pnpm build
npm link   # 只在目前的 Node 版本下可用；要跨版本使用請改跑 setup.sh
```

## macOS 可攜包

每個版本提供 Apple Silicon（`darwin-arm64`）與 Intel（`darwin-x64`）兩種架構，各有兩種版本：

| 版本 | 內容 | 瀏覽器 |
|---|---|---|
| full | Node runtime + PlayPilot + Chromium | 內附 Chromium，離線可用 |
| lite（檔名帶 `-lite`） | Node runtime + PlayPilot | 使用系統 Google Chrome / Edge；沒有時安裝程式會詢問是否下載 Chromium（之後也可執行 `playpilot install-browser`） |

### 一鍵安裝

`get-playpilot.sh` 會自動判斷 CPU 架構、下載對應的包、驗證 SHA256 後執行 `install.sh`。來源可以是任何 HTTP(S) 靜態檔案伺服器，也可以是共用資料夾，只要把 `release/` 內的檔案整包放上去即可。

```bash
# 從 HTTP(S) 安裝（打包時有設定 PLAYPILOT_DIST_URL 就不用帶 --from）
curl -fsSL <發佈網址>/get-playpilot.sh | bash
curl -fsSL <發佈網址>/get-playpilot.sh | bash -s -- --from <發佈網址> --full

# 從共用資料夾安裝（自動以腳本所在目錄為來源）
bash /Volumes/<共用資料夾>/playpilot/get-playpilot.sh

# 移除
bash get-playpilot.sh --uninstall
```

參數：

| 參數 | 說明 |
|---|---|
| `--from <網址\|目錄>` | 發佈來源（打包時有寫入預設來源就不用帶） |
| `--full` / `--lite` | 版本，預設 lite（使用系統 Chrome / Edge，沒有時詢問是否下載 Chromium） |
| `--version <x.y.z>` | 指定版本，預設讀取來源的 `LATEST` |
| `-y`, `--yes` | 不詢問，全部採用建議值 |
| `--no-modify-path` | 不修改 `~/.zshrc` 等 shell 設定檔 |
| `--no-browser` | 找不到 Chrome / Edge 時也不下載 Chromium |
| `--configure-claude` | 不詢問，直接設定 Claude Code |
| `--allow-unnotarized` | 對未公證的包移除隔離屬性（見下方「打包」說明） |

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

`playpilot start --browser <source>` 或環境變數 `PLAYPILOT_BROWSER` 可指定 `auto`（預設，依序嘗試 bundled → chrome → msedge）、`bundled`、`chrome`、`msedge`。`playpilot status` 會顯示實際使用的來源。

### 打包（維護者）

```bash
pnpm package:macos                                  # 互動式 TUI 多選架構、版本與 --skip-build
pnpm package:macos -- --all                         # 非互動產出 arm64 / x64 × full / lite 共 4 個包
pnpm package:macos -- --arch arm64 --variant lite   # 只產出指定組合
```

產出位於 `release/`（含 `.sha256`、一鍵安裝用的 `get-playpilot.sh` 與 `LATEST`）。打包時設定 `PLAYPILOT_DIST_URL=<發佈網址>`，就會把網址寫入 `get-playpilot.sh` 作為預設來源；網址只會寫進產出檔，不要提交到版控。需要 Node 26+、pnpm，以及可連線至 `nodejs.org` 與 Playwright CDN 的網路。內附的 Node 預設為目前 `node` 的版本，可用 `PLAYPILOT_NODE_VERSION` 指定。

簽章與公證需加入 Apple Developer Program，並在鑰匙圈安裝 **Developer ID Application** 憑證：

```bash
# 只需設定一次：把公證帳號存進鑰匙圈（使用 App 專用密碼）
xcrun notarytool store-credentials playpilot-notary \
  --apple-id <Apple ID> --team-id <TEAMID> --password <App 專用密碼>

PLAYPILOT_SIGN_IDENTITY="Developer ID Application: <名稱> (<TEAMID>)" \
PLAYPILOT_NOTARY_PROFILE=playpilot-notary \
pnpm package:macos
```

腳本會由內而外簽署包內所有 Mach-O 檔案與 `.app` / `.framework`（hardened runtime、timestamp，保留原本的 entitlements），驗證後送 Apple 公證，並在 `BUILD_INFO` 記錄 `signed` / `notarized`。tar.gz 無法 staple 公證票證，Gatekeeper 首次執行時會連線向 Apple 確認。為避免在公司電腦觸發 EDR 告警，未公證的包預設不自動清除 `com.apple.quarantine`；若確認來源可信，安裝時可明確加上 `--allow-unnotarized`。

## 常用指令

### 生命週期與導覽
```bash
playpilot start                  # 啟動背景瀏覽器（headless）
playpilot start --headed         # 有視窗模式（適合手動登入或除錯），會顯示假游標與點擊波紋
playpilot start --headed --no-cursor  # 有視窗但不顯示假游標
playpilot start --mobile --locale zh-TW  # 完整手機裝置模擬（isMobile/hasTouch/直向）與語系（亦可用 PLAYPILOT_LOCALE）
playpilot start --auth work      # 啟動時載入已儲存的登入態
playpilot open https://example.com
playpilot status
playpilot stop
playpilot start --browser chrome # 改用系統 Google Chrome（auto | bundled | chrome | msedge）
playpilot doctor                 # 檢查 Node、瀏覽器來源、狀態目錄、daemon 與 Claude Code 設定
playpilot setup-claude           # 自動補齊 ~/.claude/settings.json 沙箱排除與權限（支援 --dry-run / --scope project）
playpilot install-browser        # 下載 Playwright Chromium（lite 版或缺少瀏覽器時，加 --force 強制重裝）
playpilot update [--check]       # 更新 macOS 可攜包至最新版（--check 只檢查）
playpilot uninstall              # 移除 macOS 可攜包（保留 ~/.playpilot 登入態）
```

### 頁面快照與互動（`@eN` 元素編號）
```bash
playpilot snapshot               # 萃取頁面結構與 @eN 編號
playpilot snapshot -i            # 僅列出可互動元素（最省 Token）
playpilot snapshot -i --scope "#main" --viewport  # 只看指定區塊、視窗內的元素（預設最多 100 個，--limit 0 取消上限，--full 輸出完整屬性）
playpilot fill @e2 "hello"       # 填寫表單（敏感值可改用 --from-env PLAYPILOT_INPUT_* 或 --stdin）
playpilot select @e3 "tw"        # 選擇下拉選單（加 --by-label 可依顯示文字選擇）
playpilot checkbox @e4           # 勾選核取方塊（加 --uncheck 取消勾選）
playpilot hover @e5              # 滑鼠懸停於元素
playpilot upload @e6 ./demo.png  # 上傳一或多個檔案
playpilot click @e7              # 點擊元素（也支援一般 CSS selector）
playpilot click @e7 --screenshot-before ./before.png --mark  # 點擊前截圖並標記目標（避免點擊後版面位移讓紅圈過時）
playpilot press Enter            # 送出按鍵
playpilot viewport --mobile      # 切換完整手機模擬（390x844、touch、直向；亦支援 --tablet / --desktop / 390x844）
playpilot wait 500               # 等待毫秒數
playpilot wait @e4               # 等待元素可見
playpilot wait --text "完成"      # 等待文字出現
playpilot eval "document.title"  # 執行 JavaScript 並回傳結果
```

### 觀測與檢測
```bash
playpilot check                  # 一鍵健康檢查（Console + Network 錯誤）
playpilot check --first-party --ignore sentry.io --ignore "/429/"  # 排除第三方或指定 pattern 雜訊
playpilot screenshot             # 截圖並輸出檔案路徑（可用 PLAYPILOT_SCREENSHOT_DIR 覆寫預設目錄）
playpilot screenshot ./out.png --full
playpilot screenshot --mark      # 以紅圈標記最後一次互動位置（換頁後不標記）
playpilot screenshot --mark-target @e7  # 即時量測指定元素並以紅圈標記
playpilot console --level error  # 查看 Console 錯誤與 JS 例外
playpilot network --failed       # 查看失敗或 HTTP >= 400 的網路請求
playpilot network --api --first-party --timeline  # 依發起順序與操作步驟分段列出 fetch/xhr API 呼叫時間軸（支援 --ignore / --json）
playpilot mark "套用優惠券"      # 手動標記操作步驟（用於為後續 API 請求分段；--clear 恢復自動標記）
# console / network / check 預設合併重複項、截短訊息與 URL、只列最近 20 組；--limit 0 取消上限，--full 看完整內容
playpilot events watch <name>    # 監聽指定 window.<name> 全域事件陣列（跳轉亦保留）
playpilot events --event <ev>    # 查詢已收集的全域事件（支援 --queue / --clear）
playpilot ga4 --event <ev>       # 查看並解析 GA4 /g/collect 事件（網路層＋頁面內攔截；整頁跳轉前於 pagehide 送出的事件，同網域跳轉可於下一頁補回，跨網域請改用 netlog；--json 預設省 url，加 --full 保留）
playpilot ga4 --event <ev> --wait-for 1 --timeout 10000  # 等待批次延遲送出的 GA4 事件達標
playpilot start --netlog         # 啟用 Chromium NetLog（~/.playpilot/netlog/，0600；不含 Cookie、憑證與 request body）
playpilot netlog --filter g/collect  # 解析 NetLog：可看到跨網域整頁跳轉前於 pagehide 送出的請求與狀態碼（支援 --file / --limit / --full / --json）
playpilot clear [events|ga4|console|network|intercepted] # 只清空已收集紀錄不輸出（省略清空全部）
playpilot intercept set --navigation all --popup block  # 攔截跳轉與新分頁
playpilot intercept list         # 查看被攔截的目標 URL 清單
playpilot intercept off          # 關閉所有攔截
```

### 獨立測試執行器（Playwright Test + `{ pilot }` Fixture）
```bash
playpilot test ~/test-vault/checkout.spec.ts --base-url http://localhost:3000
playpilot test ~/test-vault/project-a/ --auth work --mobile --locale zh-TW --headed --json
playpilot test ~/test-vault/collect.spec.ts --netlog --json  # 每個 worker 寫一個 NetLog，目錄印在 stderr，用 netlog --file 解析
playpilot test init ~/test-vault  # 產生極簡 tsconfig.json 提供型別補全（零 node_modules）
```
外部測試知識庫無需安裝 `package.json` 或 `node_modules`，測試檔直接 `import { test, expect } from '@playpilot/test'` 即可使用原生 Playwright Test 斷言與 `{ pilot }` fixture（`watch`、`events`、`ga4`、`waitForGa4`、`intercept`、`interceptedUrls`、`errors`、`clear`、`highlight`、`screenshot`、`click`）。`--headed` 模式預設啟用假游標（`--no-cursor` 可關閉），失敗時自動留存截圖於 `~/.playpilot/test-results/`。

### 登入態管理（`storageState`）
```bash
playpilot auth save work         # 儲存目前瀏覽器登入態至 ~/.playpilot/auth/work.json
playpilot auth load work         # 載入登入態
playpilot auth list              # 列出已儲存的登入態名稱
playpilot auth delete work       # 刪除指定登入態
```

### 安全護欄（企業／沙箱環境建議）

- **預設內建**：`playpilot upload` 與自訂 `screenshot [path]` 永遠阻擋存取敏感目錄（`~/.ssh`、`~/.aws`、`~/.config`、`~/.gnupg`、`~/.kube`、`~/.claude`、`~/.gemini`、系統瀏覽器設定檔、`~/.playpilot` 狀態區、`/etc` 等）與敏感檔名（`.env`、`*.pem`、`*.key`、`*.p12`、`*.tfstate`、`id_rsa*` 等），並會向上解析父目錄 symlink 真實路徑。
- **分層安全政策（`/Library/Application Support/PlayPilot/policy.json`、`~/.playpilot/policy.json` 與環境變數）**（採單調收緊交集，環境變數 `PLAYPILOT_ALLOWED_ORIGINS`、`PLAYPILOT_UPLOAD_ROOTS`、`PLAYPILOT_ALLOWED_TEST_ROOTS`、`PLAYPILOT_DISABLE_EVAL=1` 只能進一步限縮而不可放寬上層設定）：
  ```json
  {
    "allowedOrigins": ["localhost", "127.0.0.1", "*.staging.example.com"],
    "uploadRoots": ["~/Documents/projects"],
    "allowedTestRoots": ["~/test-vault"],
    "disableEval": false
  }
  ```
  設定 `allowedOrigins` 後，`playpilot open`、`pp perf`、瀏覽器內的所有網路請求以及 `pp test` 都會只放行白名單內的網域；可用 `playpilot doctor` 確認目前生效的安全政策。

除 `install-browser`、`update`（僅 `--check` 支援）與 `uninstall` 外，所有指令皆支援 `--json` 輸出結構化 JSON。

## 搭配 AI Agent（Claude Code / Antigravity）

專案內附兩份配套 Skill，支援直接從 GitHub 安裝或透過 `setup.sh` 連結至 `~/.claude/skills/` 與 `~/.gemini/skills/`：
- [skills/playpilot/SKILL.md](skills/playpilot/SKILL.md)：互動式瀏覽器控制與即時除錯
- [skills/playpilot-test/SKILL.md](skills/playpilot-test/SKILL.md)：外部知識庫 `.spec.ts` 撰寫規範與 `pp test` 執行指引

## 開發指令

```bash
pnpm typecheck
pnpm build
pnpm test
```
