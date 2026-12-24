---
name: playpilot
description: 透過本機 playpilot CLI 操作常駐 Playwright 瀏覽器檢測網頁（開頁、snapshot @eN 互動、截圖、檢查 console/network 錯誤、管理登入態）。在無 MCP 或 claude-in-chrome 環境下需要檢視網頁、驗證前端修改或重現頁面問題時使用。
---

# PlayPilot 網頁檢測指引

當你需要實際打開網頁檢查畫面、驗證前端修改、操作表單互動，或排查 Console／Network 錯誤時，使用本機 `playpilot`（短別名 `pp`）CLI 工具。

## 標準檢測流程

1. **開啟頁面**（Daemon 未啟動時會自動啟動）：
   ```bash
   playpilot open <url>
   ```
   若目標站需要既有登入態，改用：
   ```bash
   playpilot start --auth <profile>
   playpilot start --mobile --locale zh-TW  # 完整手機裝置模擬（isMobile/hasTouch/直向）與語系（亦可用 PLAYPILOT_LOCALE）
   playpilot open <url>
   ```
   使用者想在視窗中看你操作時用 `playpilot start --headed`：每次 click／fill／hover 前會顯示假游標與點擊波紋（每個動作約多 0.35 秒；`--no-cursor` 可關閉）。假游標不會出現在 snapshot 與截圖中，也不增加輸出。
2. **先做健康檢查**：
   ```bash
   playpilot check
   playpilot check --first-party --ignore sentry.io --ignore "/429/"  # 排除第三方雜訊或指定 pattern
   ```
   若有錯誤，用 `playpilot console --level error` 或 `playpilot network --failed` 查看明細（預設已合併重複項、只留第一行並截短 URL；真的需要 stack 或 query string 時才加 `--full`）。
   只想看特定請求時用 `playpilot network --filter /api/cart`（比對完整 URL 的子字串或 `"/regex/"`；可重複指定，符合任一即列出；可搭配 `--api`、`--failed`、`--ignore` 等縮小範圍）。頭尾都是 `/` 會被當成正則：`/api/` 等同比對 `api`，要比對路徑片段請寫 `/api/cart` 或 `"/\/api\//"`。
3. **觀測頁面並互動（省 Token 原則）**：
   - 先取得精簡元素清單與 `@eN` 編號，**優先縮小範圍**：
     ```bash
     playpilot snapshot -i --viewport           # 只列視窗內可見元素
     playpilot snapshot -i --scope "#main"      # 只看指定區塊（CSS selector 或上一輪的 @eN）
     ```
     預設最多列 100 個元素，超過時結尾會提示未列出數量；改用 `--scope` 縮小範圍，不要直接 `--limit 0`。
   - 依編號操作元素，不要猜測冗長的 CSS selector：
     ```bash
     playpilot fill @e2 "search keyword"
     playpilot fill @e2 --from-env PLAYPILOT_INPUT_TOKEN  # 敏感值限讀 PLAYPILOT_INPUT_* 或 --stdin，防洩漏主機密鑰
     playpilot select @e3 "option-value"   # 下拉選單（可加 --by-label 依顯示文字選）
     playpilot checkbox @e4                # 勾選核取方塊／單選（加 --uncheck 取消勾選）
     playpilot hover @e5                   # 懸停顯示選單或 Tooltip
     playpilot upload @e6 ./sample.png     # 檔案上傳（支援多檔）
     playpilot click @e7
     playpilot click @e7 --screenshot-before ./before.png --mark  # 點擊前截圖並標記目標，避免版面位移讓紅圈過時
     playpilot wait --text "搜尋結果"
     playpilot viewport --mobile           # 切換完整手機模擬（390x844、touch、直向；亦支援 --tablet / --desktop / 390x844）
     ```
   - 頁面跳轉或 DOM 大幅更新後，重新執行 `playpilot snapshot -i` 取得最新編號；只有局部更新時用 `--scope` 只重抓該區塊。
4. **埋點與事件驗證（可選）**：
   - 監聽指定的全域事件陣列（由專案程式碼或環境變數取得目標名稱，切勿寫死敏感名稱）：
     ```bash
     playpilot events watch <queue-name>
     playpilot open <url>
     playpilot events --event <event-name> --json
     ```
   - 驗證實際送出的 GA4 `/g/collect` 請求（`--json` 預設省略冗長的原始 `url`，需要時才加 `--full`；批次延遲送出可用 `--wait-for <n>` 等待）：
     ```bash
     playpilot ga4 --event <event-name> --json
     playpilot ga4 --event <event-name> --wait-for 1 --timeout 10000 --json
     ```
     每筆事件帶 `source`（`both`／`network`／`inpage`）與 `transport`（`beacon`／`fetch`／`xhr`／`image`）。頁面卸載（整頁跳轉、`pagehide`）時發出的 `sendBeacon`／`fetch(keepalive)`，Playwright 網路層完全看不到：同網域跳轉會由頁面內暫存於下一頁補回；**跨網域跳轉前送出的事件 `ga4`／`network` 收不到，不代表事件遺失**，改用 NetLog 確認：
     ```bash
     playpilot stop && playpilot start --netlog        # 啟用 Chromium NetLog（寫入 ~/.playpilot/netlog/，權限 0600）
     playpilot netlog --filter g/collect               # 列出時間、狀態碼、方法、上傳大小與 [GA4 tid en=…]
     playpilot netlog --filter g/collect --full --json # 完整 URL；net_error 欄位代表送出失敗
     ```
     NetLog 只記錄 URL、狀態碼與上傳大小，不含 request body：批次送出時只在 body 的事件名稱看不到，只能確認「該筆請求已送出並回 204」。顯示 `pending` 不代表請求沒完成：Chromium 會累積一批事件才寫檔，頁面閒置時最後幾筆可能還沒寫出，在頁面上再操作幾下（產生新的網路請求）後重查即可。NetLog 不含 Cookie 與憑證標頭，但 URL 可能帶敏感參數，不要貼到外部。
   - 只清空已收集紀錄不輸出（對應 `pilot.clear()`，可指定 `events`、`ga4`、`console`、`network`、`intercepted` 或省略清空全部）：
     ```bash
     playpilot clear events ga4
     playpilot clear
     ```
   - 追蹤功能操作期間呼叫的 API 時間軸（供檢視呼叫順序或繪製 API Flow 流程圖）：
     ```bash
     playpilot clear network
     playpilot mark "套用優惠券"                                    # 選填：手動分段（覆蓋自動動作標記，--clear 恢復自動標記）
     # ... 執行 open / fill / click 等操作 ...
     playpilot network --api --first-party --timeline              # 只列 fetch/xhr（排除 OPTIONS），依發起順序與步驟分段、不合併重複項
     playpilot network --api --first-party --ignore sentry.io --timeline --json  # 結構化 JSON（含 startedAt/durationMs/pageUrl/action）
     ```
   - 點擊會觸發頁面跳轉或開新分頁時，先啟用攔截以避免離開當前頁：
     ```bash
     playpilot intercept set --navigation all --popup block
     playpilot click @e3
     playpilot intercept list --json
     ```
   - 若要將驗證流程沉澱成可重複執行的自動化測試，請改用 `playpilot test <spec.ts>`（詳見 `playpilot-test` Skill）。
5. **視覺確認**：
   ```bash
   playpilot screenshot
   ```
   取得輸出的檔案路徑後，直接用讀檔工具檢視截圖確認版面與視覺狀態（未指定路徑時預設存於 `~/.playpilot/screenshots/`，亦可設定環境變數 `PLAYPILOT_SCREENSHOT_DIR` 指定預設輸出目錄）。要確認點到哪裡時可加 `--mark`（標記最後一次互動位置）或 `--mark-target <@eN|selector>`（即時標記指定元素，避免點擊後位移造成紅圈過時）。截圖很耗 Token，能用 `check` 或 `snapshot` 確認的就不要截圖，也避免使用 `--full`。
6. **收尾**：
   任務完成後若不需保留瀏覽器，執行 `playpilot stop` 釋放資源（未手動關閉時，Daemon 預設閒置 15 分鐘也會自動回收）。

## 網頁載入效能分析（`perf`）

需要分析網頁載入速度、Core Web Vitals 或找出載入緩慢的根因時，使用 `playpilot perf <url>`（獨立啟動乾淨無快取瀏覽器，不影響背景 Daemon）：

```bash
playpilot perf <url>                                  # 預設 desktop、1 次冷啟動量測
playpilot perf <url> --preset mobile --runs 3 --json  # 手機 Slow 4G + 4x CPU，跑 3 次取中位數並輸出 JSON
playpilot perf <url> --auth <profile> --wait-until networkidle
playpilot perf <url> --coverage --filmstrip --trace   # 進階診斷：未使用 JS/CSS、載入關鍵影格、Chrome Trace
```

- 輸出包含：Core Web Vitals（TTFB / FCP / LCP / CLS 與評級）、LCP 元素與四階段拆解（TTFB / 載入延遲 / 下載 / 渲染延遲）、Navigation 階段、Main Thread Long Tasks（近似 TBT）、Resources 類型與 First-party／Third-party 統計、Render-blocking 資源、最慢請求與最大資源 Top N。
- 進階診斷旗標（預設關閉以避免觀測開銷干擾純量測）：`--coverage`（JS/CSS 未使用比例）、`--filmstrip`（關鍵影格存於 `~/.playpilot/perf/`）、`--trace`（Chrome Performance Trace `.json` 存於 `~/.playpilot/perf/`，可拖入 DevTools Performance 面板分析火焰圖）。
- 做正式分析或改善前後比對時，優先加 `--runs 3`（或 `5`）取中位數並用 `--json` 取得完整結構化數據，再依受眾需求產出分析報告。

## 登入態處理

需要登入才能檢測的網站，**切勿要求使用者在對話中貼帳密**，改走手動登入保存流程：

1. 啟動有視窗模式讓使用者親自登入：
   ```bash
   playpilot start --headed
   playpilot open <login-url>
   ```
2. 請使用者在開啟的瀏覽器視窗完成登入後回覆。
3. 儲存登入態供後續無頭模式重複使用：
   ```bash
   playpilot auth save <profile>
   playpilot stop
   ```
4. 之後即可直接無頭載入：`playpilot start --auth <profile>` 或 `playpilot auth load <profile>`。

## 環境問題排查

`start` 或 `open` 回報找不到瀏覽器、daemon 啟動失敗時：

1. 執行 `playpilot doctor`（或加 `--json`）檢查 Node、瀏覽器來源、狀態目錄與 daemon；有 `[FAIL]` 時 exit code 非 0。
2. 沒有可用瀏覽器時，請使用者執行 `playpilot install-browser` 下載 Chromium（已安裝但需強制重裝時加 `--force`），或在已安裝 Google Chrome 的環境改用 `playpilot start --browser chrome`。
3. 瀏覽器來源可用 `--browser auto|bundled|chrome|msedge|firefox|webkit` 或環境變數 `PLAYPILOT_BROWSER` 指定；預設 `auto` 會依序嘗試 bundled → chrome → msedge（不會自動退回 firefox／webkit）。
4. 要驗證 Firefox 或 Safari（WebKit 引擎）相容性：先 `playpilot install-browser firefox`／`webkit`，再 `playpilot start --browser firefox|webkit`（`pp test`、`pp perf` 同樣有 `--browser`）。`--netlog`、`pp perf`、`viewport --mobile／--desktop` 僅 Chromium 支援，其他引擎會回報錯誤；Firefox 的 `--mobile` 不含 isMobile。
5. 懷疑是舊版問題時，可執行 `playpilot update --check`（或加 `--json`）確認是否有新版；實際更新（`playpilot update`）與移除（`playpilot uninstall`）會替換或刪除使用者的安裝，請告知使用者自行在終端機執行，不要代為執行。

## 在 Claude Code 沙箱中使用

macOS 上 Claude Code 的 Bash 沙箱（Seatbelt）會讓 Chromium 直接崩潰，這時在沙箱內一定跑不起來：
- 系統 Chrome：讀取 `hw.model` sysctl 被擋，回報 `FATAL:base/mac/mac_util.mm ... Operation not permitted`
- 內附 headless shell：無法註冊 mach port，回報 `MachPortRendezvousServer: Permission denied`

調整沙箱的檔案或網路權限都解決不了，必須把 playpilot 排除在沙箱外。

1. **請使用者設定**：請使用者在終端機執行 `playpilot setup-claude`（可先加 `--dry-run` 預覽，或加 `--scope project` 寫入專案的 `.claude/settings.local.json`），會自動備份原檔並安全合併下列設定。設定檔受保護，Agent 不可自行修改：
   ```json
   {
     "sandbox": {
       "excludedCommands": ["playpilot *", "pp *"],
       "network": {
         "allowUnixSockets": ["~/.playpilot/daemon.sock"]
       }
     },
     "permissions": {
       "allow": [
         "Bash(playpilot *)",
         "Bash(pp *)",
         "Read(~/.playpilot/screenshots/**)",
         "Read(~/.playpilot/test-results/**)",
         "Read(~/.playpilot/perf/**)"
       ],
       "ask": [
         "Bash(playpilot test *)",
         "Bash(pp test *)",
         "Bash(playpilot eval *)",
         "Bash(pp eval *)",
         "Bash(playpilot setup-claude*)",
         "Bash(pp setup-claude*)",
         "Bash(playpilot install-browser*)",
         "Bash(pp install-browser*)",
         "Bash(playpilot update*)",
         "Bash(pp update*)",
         "Bash(playpilot uninstall*)",
         "Bash(pp uninstall*)",
         "Bash(playpilot auth save *)",
         "Bash(pp auth save *)",
         "Bash(playpilot auth delete *)",
         "Bash(pp auth delete *)"
       ],
       "deny": [
         "Read(~/.playpilot/auth/**)",
         "Read(~/.playpilot/policy.json)",
         "Edit(~/.playpilot/policy.json)",
         "Read(~/.playpilot/perf/**/trace.json)",
         "Read(~/.playpilot/test-results/**/*.zip)"
       ]
     }
   }
   ```
   依 Claude Code `deny -> ask -> allow` 評估順序，預設放行所有子指令，只有 `ask` 列出的任意腳本執行（`test` / `eval`）、登入態寫入／刪除、設定與安裝異動由使用者確認把關，並阻擋讀取登入態、`policy.json` 與含網路標頭的 Trace 檔。舊版逐條寫入的子指令規則會在執行 `setup-claude` 時自動清除。規則只比對指令文字，請一律以 `playpilot <子指令>` 的標準寫法呼叫，不要用引號包住子指令；若要完全禁用 `eval`，請在 `policy.json` 設定 `disableEval: true`。設定完成後需重開 Claude Code，可用 `playpilot doctor` 確認設定狀態與組織 `managed-settings.json` 是否衝突。
2. **串接時每一段都必須符合 `excludedCommands`**：沙箱套用在整個 Bash 呼叫上，用 `&&`、`;`、`|` 串接時，只要有任何一段不在清單內，整串都會留在沙箱內執行而失敗。常見的例子有 `head`、`tail`、`cd`、`> file`、`$(...)`。playpilot 本身的輸出已經很精簡，不需要再接 pipe 截斷：
   ```bash
   # ✅ 每一段都是 playpilot
   playpilot open <url> && playpilot snapshot -i

   # ❌ head／cd 不在清單內，整串會落回沙箱
   playpilot open <url> 2>&1 | head
   cd somewhere && playpilot snapshot -i
   ```
3. **怎麼判斷是不是被沙箱擋**：daemon 啟動失敗，而且錯誤訊息出現 `Operation not permitted`、`ProcessSingleton`、`Failed to bind()` 或 `Permission denied (1100)`，大多是指令仍在沙箱內執行。請先確認上面兩點，不要嘗試改程式或改瀏覽器參數繞過。

## 安全與輸出原則（省 Token）

- 驗收優先用 `check`（只回錯誤摘要），其次 `snapshot -i --scope/--viewport`，最後才截圖；可重複執行的回歸測試改用 `pp test`。
- 避免用 `eval` 傾倒整份 `document.documentElement.outerHTML`。
- `--limit 0` 與 `--full` 會輸出完整內容，只在預設摘要不足以定位問題時使用。
- 需要程式解析時為指令加上 `--json`（單行 JSON；`console`、`network`、`check` 同樣受 `--limit` 限制，惟 `network --timeline` 預設不限制筆數）。
- 嚴禁讀取、印出或提交 `~/.playpilot/auth/*.json` 的內容（內含敏感 Cookie／Token）。
- **安全護欄**：`upload` 與自訂 `screenshot [path]` 預設禁止存取敏感目錄（`~/.ssh`、`~/.aws`、`~/.config`、`~/.claude`、系統瀏覽器設定檔、`~/.playpilot` 狀態區、`/etc` 等）與敏感檔名（`.env`、`*.pem`、`*.key`、`*.p12`、`*.tfstate` 等），且 `screenshot` 自訂路徑只接受 `.png/.jpg/.jpeg`。企業環境可於 `/Library/Application Support/PlayPilot/policy.json`（系統受管）、`~/.playpilot/policy.json` 或環境變數設定網域白名單（`PLAYPILOT_ALLOWED_ORIGINS`）、上傳允許目錄（`PLAYPILOT_UPLOAD_ROOTS`）、測試允許目錄（`PLAYPILOT_ALLOWED_TEST_ROOTS`）與停用 `eval`（`PLAYPILOT_DISABLE_EVAL=1`）；多層政策採單調收緊（交集）不可放寬，若遇安全政策封鎖應回報使用者而非嘗試繞過。
