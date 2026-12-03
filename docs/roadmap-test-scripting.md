# PlayPilot 測試腳本與前端驗證擴充規劃（討論紀錄）

> 紀錄日期：2026-12-03
> 狀態：Phase 1（M1–M5）已全部實作完成並通過驗證；Backlog 保留供後續團隊化與 `.spec.ts` 匯出使用。

## 一、核心使用情境

面向前端工程師搭配 AI Agent 的開發流程：

> **AI Agent 閱讀前端程式碼 → 依功能邏輯與埋點規則撰寫可重複執行的測試腳本 → 透過 PlayPilot 執行並回傳精簡 PASS/FAIL 報告與失敗線索**

典型驗證場景：
- **功能操作驗證**：模擬表單填寫、選單操作、狀態切換、RWD 版面等前端互動流程。
- **埋點與分析事件驗證**：監聽指定的全域事件佇列（由使用者／腳本動態設定目標全域變數名，不寫死於工具內），驗證推入的事件名稱、欄位與觸發次數，以及實際送出的 GA4 `/g/collect` 請求；並解決點擊後發生頁面跳轉或開新分頁導致無法檢視埋點的問題。

---

## 二、已確認的設計決策

### 1. 腳本格式：以 YAML 為主線，保留 1 對 1 轉 `.spec.ts` 後路（選 C）
- **主線**：採用 **YAML 宣告式腳本**，透過 `playpilot run <script.yaml>` 執行。
  - 優點：零目標專案依賴、結構精簡、AI Agent 撰寫穩定度高、省 Token，且非 Playwright 專家或 QA 亦容易閱讀與維護。
  - **設計紀律**：YAML 步驟動詞與斷言語意保持貼近 Playwright（`click`、`fill`、`select`、`wait`、`assert visible/text/url` 等），確保未來可 1 對 1 轉譯。
- **未來保留（待評估）**：**Playwright `.spec.ts` 支援／匯出**
  - 後續若團隊需要與現有 `@playwright/test` 生態整合、寫複雜條件邏輯或交由既有的 E2E Pipeline 執行，可擴充：
    - `playpilot export <script.yaml> --format playwright`：將 YAML 腳本轉譯為標準 `.spec.ts`。
    - 或於錄製／執行時直接輸出對應的 Playwright 程式碼。

### 2. 腳本生命週期：初期本機快速驗證，後期朝團隊共用演進
- **初期定位**：開發當下的快速驗證（單一功能或改完 code 後隨改隨跑）。
- **後期演進考量（提供給團隊／CI 使用）**：
  為避免初期設計卡死後期演進，YAML Schema 與執行器設計預留以下原則：
  - **環境參數化**：支援 `baseUrl` 與環境變數（例如 `${BASE_URL}`），不把本機 port 或公司內部網址寫死在腳本中。
  - **穩定 Selector 優先**：腳本預設使用 `data-testid`、`role`、`text` 或語意 CSS selector，避免依賴單次會變動的 `@eN`。
  - **登入態解耦**：腳本僅引用 `auth: <profile>` 名稱，敏感的 `storageState` 維持存於個人 `~/.playpilot/auth/`，絕不進版控。
  - **標準化結束碼與輸出**：支援 `--json` 結構化報告與非 0 exit code，未來易於串接團隊 CI 或產出彙整報告（如多檔批次執行、JUnit / Markdown 摘要）。

---

## 三、第一階段（Phase 1）納入範圍

### 核心項目
1. **測試腳本執行器（`playpilot run`）**
   - 解析並執行 YAML 測試腳本（steps + assertions + 變數 + `auth`）。
   - 輸出逐步驟 PASS/FAIL 摘要（純文字與 `--json`），失敗時以非 0 exit code 結束。
2. **全域事件佇列即時監聽與驗證（`events`）**
   - 支援由使用者透過參數或腳本設定欲監聽的 `window.<target>` 全域陣列名稱（不將特定變數名稱寫死在程式碼或文件中）。
   - 透過 Playwright `addInitScript` + `exposeBinding` 在頁面載入前掛載 Hook，攔截該全域陣列的 `push` 呼叫並即時回傳 Daemon Collector 保存（避免頁面跳轉或 reload 造成事件遺失）。
   - 提供 CLI 查詢指令（例如 `playpilot events [--target <name>] [--event <name>] [--clear] [--json]`）與腳本驗證規則（事件名稱、payload 欄位比對、觸發次數）。
3. **跳轉與新分頁攔截（Navigation / Popup Interception）**
   - 可開啟導覽攔截模式（全部或特定網域／外部連結），阻止頁面實際離開，同時記錄「原本嘗試跳轉的目標 URL」供後續驗證。
   - 攔截 `target="_blank"` 與 `window.open`，記錄目標 URL（可設定擋掉或切換分頁）。

### 延伸納入項目
4. **GA4 `/g/collect` 請求解析**
   - 從 Network Collector 篩選並解析 GA4 collect 請求參數（如 `en`、`ep.*`、`epn.*` 等），與前端事件佇列做雙重驗證。
5. **前端常用互動與裝置操作補齊**
   - 補齊 `select`（下拉選單）、`check` / `uncheck`（核取方塊／單選）、`hover`（懸停顯示選單或 Tooltip）、`upload`（檔案上傳）、`viewport`（切換桌機／手機 RWD 尺寸）。
6. **失敗現場自動留證**
   - 腳本執行失敗時，自動存下失敗瞬間截圖，並在報告中附帶當下 URL、Console 錯誤、Network 錯誤與最近事件紀錄，方便 AI Agent 直接定位問題。
7. **獨立斷言指令（`playpilot assert`）**
   - 與 YAML 腳本共用同一套斷言引擎，開放成獨立 CLI 指令供單步除錯與驗證。
8. **Skill 指引強化（`skills/playpilot/SKILL.md`）**
   - 同步更新所有新增指令與 YAML 腳本撰寫規範，指導 Agent 讀完前端程式碼後如何挑選穩定 selector、撰寫功能與 GA 測試腳本、解讀失敗報告。

---

## 四、暫緩／未來擴充項目（Backlog）

以下項目本次先不做，保留紀錄供後續視需求啟動：
- **API 請求 Payload 記錄與斷言**：記錄 POST/PUT/PATCH Request Body 並驗證前端送出的 API 欄位。
- **API Mock（Network Route Stub）**：攔截指定 API 回傳自訂狀態碼或假資料，測試邊界 UI 狀態（500、空資料、權限錯誤等）。
- **Playwright `.spec.ts` 匯出／整合**：見「二、1」。
- **團隊與 CI 進階能力**：多腳本目錄批次執行、平行執行、HTML／JUnit 測試報告。

---

## 五、YAML 測試腳本語法草案

設計原則：動詞貼近 Playwright、支援 `${ENV_VAR}` 變數展開、單一步驟一眼看懂。

```yaml
name: 商品頁點擊結帳按鈕 — 跳轉攔截與埋點驗證
auth: work                          # 選填：自動載入 ~/.playpilot/auth/work.json
viewport: { width: 1440, height: 900 }  # 選填：預設裝置尺寸
watchQueues: ["${TRACKING_QUEUE}"]  # 選填：指定要監聽的 window 全域事件陣列名稱（由環境變數或腳本注入）
intercept:
  navigation: external              # off | all | external | <url pattern>
  popup: block                      # off | block | allow

steps:
  - open: "${BASE_URL}/product/123"
  - clear: [events, ga4, navigations]

  - select:
      target: "[data-testid=spec-select]"
      value: "large"
  - click: "[data-testid=buy-now]"

  - assert:
      noErrors: true                # Console / Network 無錯誤
      interceptedUrl: "/checkout"   # 驗證原本要跳轉的目標 URL（支援子字串或 /regex/）
      events:
        event: "begin_checkout"
        count: 1                    # 選填：驗證觸發次數（避免重複送出）
        match:
          item_id: "123"
          currency: "TWD"
      ga4:
        event: "begin_checkout"
        match:
          currency: "TWD"
```

---

## 六、Phase 1 實作拆解順序

切分為 5 個可獨立開發、測試與交付的里程碑（每完成一個里程碑皆跑 `pnpm typecheck && pnpm build && pnpm test` 驗證）：

| 里程碑 | 交付項目 | 對應檔案／模組（預估） |
|---|---|---|
| **M1** | 前端常用互動補齊：`select`、`check`、`uncheck`、`hover`、`upload`、`viewport` | `src/protocol.ts`, `src/daemon/browser.ts`, `src/daemon/server.ts`, `src/cli.ts`, `tests/` |
| **M2** | 全域事件佇列即時監聽（可配置 `window.<target>`，`addInitScript` + `exposeBinding`）+ GA4 `/g/collect` 解析 + `playpilot events` / `ga4` 指令 | `src/daemon/collector.ts`, `src/daemon/browser.ts`, `src/protocol.ts`, `src/cli.ts`, `tests/` |
| **M3** | 跳轉與新分頁攔截（`page.route` + popup 監聽）+ `playpilot intercept` 指令 | `src/daemon/browser.ts`, `src/daemon/collector.ts`, `src/protocol.ts`, `src/cli.ts`, `tests/` |
| **M4** | 共用斷言引擎（`url`、`text`、`visible`、`hidden`、`value`、`noErrors`、`events`、`ga4`、`interceptedUrl`、`popupUrl`）+ `playpilot assert` 指令 | `src/daemon/assert.ts`, `src/protocol.ts`, `src/cli.ts`, `tests/` |
| **M5** | YAML 腳本執行器（`playpilot run <file.yaml>`）+ 失敗自動留證（截圖 + 錯誤／事件摘要）+ 更新 `SKILL.md` 與 `README.md` | `src/runner/`, `src/cli.ts`, `skills/playpilot/SKILL.md`, `README.md`, `tests/` |

