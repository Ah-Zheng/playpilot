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
2. **先做健康檢查**：
   ```bash
   playpilot check
   ```
   若有錯誤，用 `playpilot console --level error` 或 `playpilot network --failed` 查看完整明細。
3. **觀測頁面並互動（省 Token 原則）**：
   - 先取得精簡元素清單與 `@eN` 編號：
     ```bash
     playpilot snapshot -i
     ```
   - 依編號操作元素，不要猜測冗長的 CSS selector：
     ```bash
     playpilot fill @e2 "search keyword"
     playpilot click @e3
     playpilot wait --text "搜尋結果"
     ```
   - 頁面跳轉或 DOM 大幅更新後，重新執行 `playpilot snapshot -i` 取得最新編號。
4. **視覺確認**：
   ```bash
   playpilot screenshot
   ```
   取得輸出的檔案路徑後，直接用讀檔工具檢視截圖確認版面與視覺狀態。
5. **收尾**：
   任務完成後若不需保留瀏覽器，執行 `playpilot stop` 釋放資源（未手動關閉時，Daemon 預設閒置 15 分鐘也會自動回收）。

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

## 安全與輸出原則

- 優先使用 `snapshot -i` 與 `check`，避免用 `eval` 傾倒整份 `document.documentElement.outerHTML`。
- 需要程式解析時為指令加上 `--json`。
- 嚴禁讀取、印出或提交 `~/.playpilot/auth/*.json` 的內容（內含敏感 Cookie／Token）。
