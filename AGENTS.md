# PlayPilot — AI 協作指引（AGENTS.md）

> 本檔為實體檔，`CLAUDE.md` 與 `GEMINI.md` 皆為指向本檔的軟連結。所有修改請直接編輯 `AGENTS.md`。

## 專案定位

**PlayPilot** 是一個以 Playwright 為核心的輕量本機 CLI 工具（預計指令名 `playpilot` / `pp`），專為**無法使用 MCP 或 `claude-in-chrome` 的開發環境**打造，讓開發者與 AI Agent（如 Claude Code、Antigravity）能透過簡短 CLI 指令操作常駐瀏覽器、觀測頁面狀態並驗證網頁行為。

## 技術棧與環境

- **Runtime**：Node.js 26+（LTS，ESM）
- **語言**：TypeScript（`strict: true`）
- **套件管理**：`pnpm`
- **瀏覽器引擎**：`playwright`（預設 Chromium）
- **CLI 框架**：`commander`
- **測試框架**：`vitest`
- **IPC 機制**：本機 Unix Domain Socket（存放於 `~/.playpilot/` 或專案 `.playpilot/`，不開啟 TCP Port）

## 預計目錄結構

```text
playpilot/
├── AGENTS.md                 # 本檔（唯一真相來源）
├── CLAUDE.md -> AGENTS.md    # 軟連結
├── GEMINI.md -> AGENTS.md    # 軟連結
├── package.json
├── tsconfig.json
├── src/
│   ├── cli.ts                # CLI 入口與子指令註冊
│   ├── client.ts             # Unix Socket Client（發送指令、自動喚起 Daemon）
│   ├── protocol.ts           # Client ↔ Daemon 共用請求／回應型別
│   ├── daemon/
│   │   ├── server.ts         # Unix Socket Server 與 Idle Timeout 管理
│   │   ├── browser.ts        # Playwright Browser / Context / Page 生命週期
│   │   ├── collector.ts      # console / pageerror / network 失敗事件收集
│   │   └── snapshot.ts       # Accessibility Tree 萃取與 @eN 元素映射
│   └── commands/             # 各子指令實作
├── skills/
│   └── playpilot/
│       └── SKILL.md          # 配套薄 Skill，指引 AI 何時與如何呼叫 playpilot
└── tests/                    # Vitest 單元與整合測試
```

## 核心設計原則

1. **AI 友善的低 Token 輸出**
   - 預設輸出精簡、易讀的純文字摘要；提供 `--json` 供程式解析。
   - `snapshot` 只輸出精簡 Accessibility Tree 與可互動元素編號（`@e1`, `@e2`...），不傾倒整份原始 HTML。
   - `screenshot` 存檔至暫存或指定路徑並回傳檔案路徑，讓 AI 直接讀圖檢查。
2. **常駐 Session 與安全回收**
   - 透過背景 Daemon 維持瀏覽器開啟，避免每次指令重啟瀏覽器與重複登入。
   - Daemon 必須具備 Idle Timeout（預設 15 分鐘無指令自動關閉），避免殘留殭屍進程。
   - 異常退出時必須清理 socket 檔與 PID 檔。
3. **登入態與資料安全**
   - 透過 Playwright `storageState` 儲存登入態（`auth save` / `auth load`），檔案統一放於不進版控的本機目錄（如 `~/.playpilot/auth/`），權限設為 `0600`。
   - 嚴禁將公司內部 URL、Token、Cookie、帳密寫進專案程式碼、測試或範例檔。
   - IPC 僅使用本機 Unix Domain Socket（權限 `0600`），不對外監聽網路埠。
4. **CLI 與 Skill 同步**
   - 新增、修改或移除 CLI 子指令與參數時，同步更新 `skills/playpilot/SKILL.md`。

## 開發約定

- **語言**：文件、註解、溝通一律使用繁體中文；程式碼識別字、CLI 指令、技術名詞維持英文。
- **程式碼品質**：
  - 所有 Client ↔ Daemon 訊息必須定義於 `src/protocol.ts` 並有明確型別。
  - 指令錯誤時以非 0 exit code 結束，並輸出清楚、可採取行動的錯誤訊息到 `stderr`。
  - 核心邏輯（protocol、collector、snapshot 解析、client/daemon 通訊）應具備對應的 Vitest 測試。
- **版本控管**：
  - 使用 Conventional Commits（`feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`）。
  - 提交前確認沒有暫存截圖、`.sock`、或 `storageState` 檔案被納入追蹤。

## 開發指令（初始化 `package.json` 後啟用）

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
```
