# PlayPilot

以 Playwright 為核心的輕量本機瀏覽器控制與網頁檢測 CLI，專為無 MCP / `claude-in-chrome` 環境下的開發者與 AI Agent 設計。

## 環境需求

- Node.js 26+（LTS，專案內附 `.nvmrc`）
- `pnpm`

## 快速開始

clone 專案後直接執行一鍵安裝腳本（會自動切換 `.nvmrc` 的 Node 26、安裝套件與 Chromium、編譯、在 `~/.local/bin` 建立 `playpilot` / `pp` 啟動腳本，並軟連結 Skill 到 `~/.claude/skills/playpilot`）：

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

## 常用指令

### 生命週期與導覽
```bash
playpilot start                  # 啟動背景瀏覽器（headless）
playpilot start --headed         # 有視窗模式（適合手動登入或除錯）
playpilot start --auth work      # 啟動時載入已儲存的登入態
playpilot open https://example.com
playpilot status
playpilot stop
```

### 頁面快照與互動（`@eN` 元素編號）
```bash
playpilot snapshot               # 萃取頁面結構與 @eN 編號
playpilot snapshot -i            # 僅列出可互動元素（最省 Token）
playpilot fill @e2 "hello"       # 填寫表單
playpilot select @e3 "tw"        # 選擇下拉選單（加 --by-label 可依顯示文字選擇）
playpilot checkbox @e4           # 勾選核取方塊（加 --uncheck 取消勾選）
playpilot hover @e5              # 滑鼠懸停於元素
playpilot upload @e6 ./demo.png  # 上傳一或多個檔案
playpilot click @e7              # 點擊元素（也支援一般 CSS selector）
playpilot press Enter            # 送出按鍵
playpilot viewport --mobile      # 切換視窗尺寸（--mobile / --tablet / --desktop / 390x844）
playpilot wait 500               # 等待毫秒數
playpilot wait @e4               # 等待元素可見
playpilot wait --text "完成"      # 等待文字出現
playpilot eval "document.title"  # 執行 JavaScript 並回傳結果
```

### 觀測與檢測
```bash
playpilot check                  # 一鍵健康檢查（Console + Network 錯誤）
playpilot screenshot             # 截圖並輸出檔案路徑
playpilot screenshot ./out.png --full
playpilot console --level error  # 查看 Console 錯誤與 JS 例外
playpilot network --failed       # 查看失敗或 HTTP >= 400 的網路請求
playpilot events watch <name>    # 監聽指定 window.<name> 全域事件陣列（跳轉亦保留）
playpilot events --event <ev>    # 查詢已收集的全域事件（支援 --queue / --clear）
playpilot ga4 --event <ev>       # 查看並解析 GA4 /g/collect 請求事件
playpilot intercept set --navigation all --popup block  # 攔截跳轉與新分頁
playpilot intercept list         # 查看被攔截的目標 URL 清單
playpilot intercept off          # 關閉所有攔截
playpilot assert url "/home"     # 斷言驗證（支援 url/text/visible/hidden/value/no-errors/events/ga4/intercepted-url/popup-url）
```

### 測試腳本執行（YAML）
```bash
playpilot run ./checkout.yaml --var BASE_URL=http://localhost:3000
playpilot run ./checkout.yaml --headed --json
```
支援步驟：`open`、`click`、`fill`、`select`、`check`、`uncheck`、`hover`、`upload`、`press`、`viewport`、`wait`、`watchQueues`、`intercept`、`clear`、`screenshot`、`assert`。任一步驟失敗時會自動截圖並附帶現場錯誤與事件摘要。

### 登入態管理（`storageState`）
```bash
playpilot auth save work         # 儲存目前瀏覽器登入態至 ~/.playpilot/auth/work.json
playpilot auth load work         # 載入登入態
playpilot auth list              # 列出已儲存的登入態名稱
playpilot auth delete work       # 刪除指定登入態
```

所有指令皆支援 `--json` 輸出結構化 JSON。

## 搭配 AI Agent（Claude Code / Antigravity）

專案內附配套薄 Skill：[skills/playpilot/SKILL.md](skills/playpilot/SKILL.md)，可軟連結至你的 skills 目錄（例如 `~/.claude/skills/playpilot`）讓 AI 自動按標準流程呼叫 `playpilot`。

## 開發指令

```bash
pnpm typecheck
pnpm build
pnpm test
```
