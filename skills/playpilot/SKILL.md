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
   playpilot open <url>
   ```
   使用者想在視窗中看你操作時用 `playpilot start --headed`：每次 click／fill／hover 前會顯示假游標與點擊波紋（每個動作約多 0.35 秒；`--no-cursor` 可關閉）。假游標不會出現在 snapshot 與截圖中，也不增加輸出。
2. **先做健康檢查**：
   ```bash
   playpilot check
   ```
   若有錯誤，用 `playpilot console --level error` 或 `playpilot network --failed` 查看明細（預設已合併重複項、只留第一行並截短 URL；真的需要 stack 或 query string 時才加 `--full`）。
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
     playpilot select @e3 "option-value"   # 下拉選單（可加 --by-label 依顯示文字選）
     playpilot checkbox @e4                # 勾選核取方塊／單選（加 --uncheck 取消勾選）
     playpilot hover @e5                   # 懸停顯示選單或 Tooltip
     playpilot upload @e6 ./sample.png     # 檔案上傳（支援多檔）
     playpilot click @e7
     playpilot wait --text "搜尋結果"
     playpilot viewport --mobile           # 切換 RWD 尺寸（亦支援 --tablet / --desktop / 390x844）
     ```
   - 頁面跳轉或 DOM 大幅更新後，重新執行 `playpilot snapshot -i` 取得最新編號；只有局部更新時用 `--scope` 只重抓該區塊。
4. **埋點與事件驗證（可選）**：
   - 監聽指定的全域事件陣列（由專案程式碼或環境變數取得目標名稱，切勿寫死敏感名稱）：
     ```bash
     playpilot events watch <queue-name>
     playpilot open <url>
     playpilot events --event <event-name> --json
     ```
   - 驗證實際送出的 GA4 `/g/collect` 請求：
     ```bash
     playpilot ga4 --event <event-name> --json
     ```
   - 點擊會觸發頁面跳轉或開新分頁時，先啟用攔截以避免離開當前頁：
     ```bash
     playpilot intercept set --navigation all --popup block
     playpilot click @e3
     playpilot intercept list --json
     ```
   - 直接用內建斷言指令做驗收檢查（失敗會以非 0 exit code 結束）：
     ```bash
     playpilot assert url "/checkout"
     playpilot assert text "結帳成功"
     playpilot assert visible "[data-testid=submit]"
     playpilot assert events --event <event-name> --count 1 --match '{"currency":"TWD"}'
     playpilot assert ga4 <event-name> --match '{"currency":"TWD"}'
     playpilot assert intercepted-url "/checkout"
     playpilot assert no-errors
     ```
5. **視覺確認**：
   ```bash
   playpilot screenshot
   ```
   取得輸出的檔案路徑後，直接用讀檔工具檢視截圖確認版面與視覺狀態。要確認剛才點到哪裡時加 `--mark`，會以紅圈標出最後一次 click／fill／hover 等互動位置（換頁或 URL 變更後不標記，輸出會註明）。截圖很耗 Token，能用 `assert` 或 `snapshot` 確認的就不要截圖，也避免使用 `--full`。
6. **收尾**：
   任務完成後若不需保留瀏覽器，執行 `playpilot stop` 釋放資源（未手動關閉時，Daemon 預設閒置 15 分鐘也會自動回收）。

## 撰寫與執行 YAML 測試腳本（`playpilot run`）

當你需要**讀完前端程式碼後，撰寫可重複執行的功能或埋點測試腳本**時，使用 YAML 宣告式腳本並透過 `playpilot run` 執行：

1. **挑選穩定 Selector**：腳本中避免依賴單次會變動的 `@eN`，改用程式碼中穩定的 `data-testid`、`id`、語意 CSS selector 或 `aria-label`。
2. **敏感設定參數化**：網址、帳號或追蹤佇列名稱一律使用 `${ENV_VAR}`（或 `${VAR:-default}`），執行時以 `--var KEY=VALUE` 或環境變數注入，**切勿寫死內部網址或敏感變數名稱**。
3. **YAML 腳本結構範例**：
   ```yaml
   name: 商品頁結帳互動與埋點驗證
   auth: work                         # 選填：自動載入已儲存的登入態
   viewport: desktop                  # 選填：mobile | tablet | desktop | { width, height }
   watchQueues: ["${TRACKING_QUEUE}"] # 選填：動態指定要監聽的 window 全域事件陣列
   intercept:
     navigation: external             # off | all | external | <子字串或 /regex/>
     popup: block                     # off | block | allow

   steps:
     - open: "${BASE_URL}/product/123"
     - clear: [events, ga4, navigations]
     - select: { target: "[data-testid=spec]", value: "large" }
     - check: "#agree"
     - click: "[data-testid=buy-now]"
     - assert:
         noErrors: true
         interceptedUrl: "/checkout"
         events:
           event: "begin_checkout"
           count: 1
           match: { currency: "TWD" }
         ga4:
           event: "begin_checkout"
           match: { currency: "TWD" }
   ```
4. **執行與除錯**：
   ```bash
   playpilot run ./e2e/checkout.yaml --var BASE_URL=http://localhost:3000 --var TRACKING_QUEUE=<queue>
   ```
   - 支援 `--json` 輸出結構化報告；`screenshot` 步驟可用 `{ path, fullPage, mark: true }` 標記最後互動位置。失敗時會以非 0 exit code 結束，並**自動截圖（附帶最後互動位置標記）與現場摘要**（URL、Console／Network 錯誤、最近事件與跳轉攔截紀錄），直接檢視截圖與摘要即可定位問題。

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
3. 瀏覽器來源可用 `--browser auto|bundled|chrome|msedge` 或環境變數 `PLAYPILOT_BROWSER` 指定；預設 `auto` 會依序嘗試 bundled → chrome → msedge。

## 在 Claude Code 沙箱中使用

macOS 上 Claude Code 的 Bash 沙箱（Seatbelt）會讓 Chromium 直接崩潰，這時在沙箱內一定跑不起來：
- 系統 Chrome：讀取 `hw.model` sysctl 被擋，回報 `FATAL:base/mac/mac_util.mm ... Operation not permitted`
- 內附 headless shell：無法註冊 mach port，回報 `MachPortRendezvousServer: Permission denied`

調整沙箱的檔案或網路權限都解決不了，必須把 playpilot 排除在沙箱外。

1. **請使用者設定**：在 Claude Code 的 `settings.json` 加入下列設定。設定檔受保護，Agent 不可自行修改：
   ```json
   "sandbox": {
     "excludedCommands": ["playpilot *", "pp *"]
   }
   ```
   被排除的指令會在沙箱外執行，Daemon 與瀏覽器也不受沙箱保護；要不要這樣做，由使用者決定。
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

- 驗收優先用 `assert` 與 `check`（只回 PASS／FAIL 摘要），其次 `snapshot -i --scope/--viewport`，最後才截圖。
- 避免用 `eval` 傾倒整份 `document.documentElement.outerHTML`。
- `--limit 0` 與 `--full` 會輸出完整內容，只在預設摘要不足以定位問題時使用。
- 需要程式解析時為指令加上 `--json`（單行 JSON；`console`、`network`、`check` 同樣受 `--limit` 限制）。
- 嚴禁讀取、印出或提交 `~/.playpilot/auth/*.json` 的內容（內含敏感 Cookie／Token）。
