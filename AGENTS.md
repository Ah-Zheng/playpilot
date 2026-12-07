# PlayPilot — AI 協作指引

> `CLAUDE.md` 與 `GEMINI.md` 皆軟連結至此檔，修改請直接編輯 `AGENTS.md`。

PlayPilot 是以 Playwright 為核心的輕量本機 CLI（`playpilot` / `pp`），採 pnpm workspace monorepo 架構（`packages/shared`、`packages/cli`、`packages/test-runner`），同時提供「背景 Daemon 互動式瀏覽器控制」與「零目標專案依賴的獨立 Playwright Test 執行器（`pp test`）」。

## 核心規範

- **低 Token 輸出**：預設輸出精簡純文字並支援 `--json`；`snapshot` 只輸出精簡 Accessibility Tree 與 `@eN` 編號，不傾倒原始 HTML；`screenshot` 存檔並回傳路徑。
- **Daemon 生命週期**：IPC 僅用本機 Unix Domain Socket（權限 `0600`，不開 TCP Port）；須有 Idle Timeout（預設 15 分鐘），異常退出時清理 socket 與 PID 檔。
- **登入態與機密安全**：`storageState` 存於 `~/.playpilot/auth/`（權限 `0600`，不進版控）；嚴禁將公司內部 URL、Token、Cookie、帳密寫入程式碼、測試或範例；提交前確認未追蹤截圖、`.sock` 或 `storageState`。
- **CLI 與 Skill 同步**：新增、修改或移除子指令與參數時，同步更新 `skills/playpilot/SKILL.md` 與 `skills/playpilot-test/SKILL.md`。

## 開發約定

- **型別與錯誤處理**：Client ↔ Daemon 訊息統一於 `packages/cli/src/protocol.ts` 定義明確型別，共用核心（collector、cursor、browserResolve、queueHook、navGuard）置於 `packages/shared`；指令失敗時以非 0 exit code 結束，並輸出可行動的錯誤訊息至 `stderr`。
- **測試**：核心邏輯（shared、protocol、collector、snapshot、client/daemon 通訊、test-runner）須有對應的 Vitest 測試。
- **語系與版控**：文件與註解使用繁體中文（程式碼識別字、CLI、技術名詞維持英文）；使用 Conventional Commits。

## 驗證指令

```bash
pnpm typecheck && pnpm build && pnpm test
```
