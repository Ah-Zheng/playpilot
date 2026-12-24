# 指令參考

## 生命週期與導覽
```bash
playpilot start                  # 啟動背景瀏覽器（headless）
playpilot start --headed         # 有視窗模式（適合手動登入或除錯），會顯示假游標與點擊波紋
playpilot start --headed --no-cursor  # 有視窗但不顯示假游標
playpilot start --mobile --locale zh-TW  # 完整手機裝置模擬（isMobile/hasTouch/直向）與語系（亦可用 PLAYPILOT_LOCALE）
playpilot start --auth work      # 啟動時載入已儲存的登入態
playpilot open https://example.com
playpilot status
playpilot stop
playpilot start --browser chrome # 改用系統 Google Chrome（auto | bundled | chrome | msedge | firefox | webkit）
playpilot start --browser webkit  # 改用 WebKit（Safari 引擎；Firefox 同理用 --browser firefox，需先 install-browser）
playpilot doctor                 # 檢查 Node、瀏覽器來源、狀態目錄、daemon 與 Claude Code 設定
playpilot setup-claude           # 自動整理 ~/.claude/settings.json 沙箱排除與權限：預設放行，敏感子指令需確認（支援 --dry-run / --scope project）
playpilot install-browser        # 下載 Playwright Chromium（lite 版或缺少瀏覽器時，加 --force 強制重裝）
playpilot install-browser webkit # 下載 WebKit（Safari 引擎）；也可指定 firefox 或 all
playpilot update [--check]       # 更新 macOS 可攜包至最新版（--check 只檢查）
playpilot uninstall              # 移除 macOS 可攜包（保留 ~/.playpilot 登入態）
```

## 頁面快照與互動（`@eN` 元素編號）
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

## 觀測與檢測
```bash
playpilot check                  # 一鍵健康檢查（Console + Network 錯誤）
playpilot check --first-party --ignore sentry.io --ignore "/429/"  # 排除第三方或指定 pattern 雜訊
playpilot screenshot             # 截圖並輸出檔案路徑（可用 PLAYPILOT_SCREENSHOT_DIR 覆寫預設目錄）
playpilot screenshot ./out.png --full
playpilot screenshot --mark      # 以紅圈標記最後一次互動位置（換頁後不標記）
playpilot screenshot --mark-target @e7  # 即時量測指定元素並以紅圈標記
playpilot console --level error  # 查看 Console 錯誤與 JS 例外
playpilot network --failed       # 查看失敗或 HTTP >= 400 的網路請求
playpilot network --filter /api/cart --filter "/orders\/\d+/"  # 只列出 URL 符合子字串或 /regex/ 的請求（可重複指定，符合任一即列出；可搭配 --ignore 等條件）
playpilot network --api --first-party --timeline  # 依發起順序與操作步驟分段列出 fetch/xhr API 呼叫時間軸（支援 --filter / --ignore / --json）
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

## 獨立測試執行器（Playwright Test + `{ pilot }` Fixture）
```bash
playpilot test ~/test-vault/checkout.spec.ts --base-url http://localhost:3000
playpilot test ~/test-vault/project-a/ --auth work --mobile --locale zh-TW --headed --json
playpilot test ~/test-vault/collect.spec.ts --netlog --json  # 每個 worker 寫一個 NetLog，目錄印在 stderr，用 netlog --file 解析
playpilot test init ~/test-vault  # 產生極簡 tsconfig.json 提供型別補全（零 node_modules）
```
外部測試知識庫無需安裝 `package.json` 或 `node_modules`，測試檔直接 `import { test, expect } from '@playpilot/test'` 即可使用原生 Playwright Test 斷言與 `{ pilot }` fixture（`watch`、`events`、`ga4`、`waitForGa4`、`intercept`、`interceptedUrls`、`errors`、`clear`、`highlight`、`screenshot`、`click`）。`--headed` 模式預設啟用假游標（`--no-cursor` 可關閉），失敗時自動留存截圖於 `~/.playpilot/test-results/`。

## 登入態管理（`storageState`）
```bash
playpilot auth save work         # 儲存目前瀏覽器登入態至 ~/.playpilot/auth/work.json
playpilot auth load work         # 載入登入態
playpilot auth list              # 列出已儲存的登入態名稱
playpilot auth delete work       # 刪除指定登入態
```

## 安全護欄（企業／沙箱環境建議）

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
