# PlayPilot

用指令操作瀏覽器的小工具（`playpilot`，簡寫 `pp`）：開網頁、點擊、填表、截圖、檢查 Console／Network 錯誤、跑 Playwright 測試。主要給 AI Agent（例如 Claude Code）使用，你自己在終端機也能直接用。

## 安裝

目前只支援 macOS，不需要自己裝 Node。在終端機貼上這一行：

```bash
curl -fsSL https://github.com/Ah-Zheng/playpilot/releases/latest/download/get-playpilot.sh | bash
```

過程中遇到詢問直接按 Enter 就好。裝完後**開新的終端機視窗**，如果有用 Claude Code 就**重開 Claude Code**。

```bash
playpilot doctor      # 檢查是否裝好
playpilot update      # 升級
playpilot uninstall   # 移除（保留登入態）
```

## 五分鐘上手

```bash
pp start --headed            # 開一個看得到的瀏覽器
pp open https://example.com  # 開網頁
pp snapshot -i               # 列出可以操作的元素，每個元素有編號，例如 @e3
pp click @e3                 # 點擊
pp fill @e2 "hello"          # 輸入文字
pp screenshot                # 截圖，會印出檔案路徑
pp check                     # 檢查頁面有沒有 Console／網路錯誤
pp stop                      # 關閉瀏覽器
```

需要登入的網站：用 `pp start --headed` 手動登入一次，執行 `pp auth save work` 存下登入態，之後 `pp start --auth work` 就會自動帶入登入態。

所有指令都可以加 `--json` 輸出結構化資料（少數例外見指令參考）。

## 搭配 AI 使用

安裝程式會一併安裝給 AI 看的使用說明（Skill），所以裝好後直接用一般的話請 Claude Code 操作就好，例如：「用 playpilot 打開 localhost:3000，幫我檢查結帳流程有沒有錯誤」。

使用其他 AI 工具時，把 `~/.local/share/playpilot/current/app/skills/playpilot/SKILL.md` 放到該工具讀取 Skill 的位置。

## 更多文件

- [指令參考](docs/commands.md)：所有指令與參數、GA4／事件檢測、`pp test` 測試執行器、安全政策
- [安裝與更新](docs/installation.md)：安裝參數、full／lite 版本、手動安裝、從原始碼安裝
- [打包與簽章](docs/packaging.md)：給維護者
- Skill：[skills/playpilot](skills/playpilot/SKILL.md)、[skills/playpilot-test](skills/playpilot-test/SKILL.md)

## 開發

```bash
./scripts/setup.sh                          # 從原始碼安裝（需要 Node.js 26+ 與 pnpm）
pnpm typecheck && pnpm build && pnpm test   # 驗證
```
