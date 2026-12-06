---
name: playpilot-test
description: 透過本機 playpilot test（pp test）以獨立 Playwright Test 執行外部知識庫的 .spec.ts 測試腳本，使用 { pilot } fixture 驗證前端互動、全域事件佇列、GA4 埋點與跳轉攔截。在目標專案不適合安裝 Playwright、需要撰寫或執行可重複測試腳本時使用。
---

# PlayPilot 獨立測試腳本指引（`pp test`）

當你需要將前端功能流程、表單互動、RWD 版面或埋點驗證沉澱成**可重複執行的 `.spec.ts` 測試腳本**（存放於外部測試知識庫，目標專案無需安裝任何依賴），使用 `playpilot test`（短別名 `pp test`）。

## 撰寫 `.spec.ts` 規範

1. **從 `@playpilot/test` 引入 `test` 與 `expect`**：
   - `test` 內建 `{ pilot }` fixture，可直接搭配 Playwright 原生 `page` 與 `expect()` 使用。
   - 知識庫目錄不需要 `package.json` 或 `node_modules`；若想在編輯器獲得型別補全，可執行一次 `pp test init <vault-dir>` 產生極簡 `tsconfig.json`。
2. **挑選穩定 Selector**：優先使用 `getByTestId`、`getByRole`、`getByLabel` 或語意 CSS selector，避免脆性 DOM 路徑。
3. **敏感設定參數化**：內部網址與佇列名稱透過 `--base-url` 或環境變數注入，登入態透過 `--auth <profile>` 載入 `~/.playpilot/auth/<profile>.json`，**切勿將內部 URL、Token、Cookie 或敏感變數名稱寫死於腳本**。

### 測試腳本範例

```ts
import { test, expect } from '@playpilot/test';

test('商品頁點擊結帳驗證埋點與跳轉', async ({ page, pilot }) => {
  // 在 page.goto 前啟用監聽與攔截
  await pilot.watch(process.env.TRACKING_QUEUE ?? 'dataLayer');
  await pilot.intercept({ navigation: 'external', popup: 'block' });

  await page.goto('/product/123');
  pilot.clear(); // 清空進頁前的雜訊紀錄

  await page.getByTestId('spec-select').selectOption('large');
  await page.getByTestId('buy-now').click();

  expect(pilot.interceptedUrls('navigation')).toContainEqual(
    expect.stringContaining('/checkout'),
  );
  expect(pilot.events('begin_checkout')).toHaveLength(1);
  expect(pilot.ga4('begin_checkout')[0]?.params).toMatchObject({
    currency: 'TWD',
  });
  expect(pilot.errors()).toEqual({ console: [], network: [] });
});
```

## `{ pilot }` Fixture API 速查

| 方法 | 說明 |
|---|---|
| `await pilot.watch(name \| names[])` | 監聽指定 `window.<name>` 全域陣列的 `push` 呼叫（建議於 `page.goto` 前呼叫） |
| `pilot.events(eventName \| { queue?, event? })` | 取得已收集的全域佇列事件 |
| `pilot.ga4(eventName?)` | 取得已解析的 GA4 `/g/collect` 事件與 `params` |
| `await pilot.intercept({ navigation?, popup? })` | 攔截頁面跳轉（`off` / `all` / `external` / 子字串 / `/regex/`）與新分頁（`off` / `block` / `allow`） |
| `pilot.intercepted(kind?)` / `pilot.interceptedUrls(kind?)` | 取得被攔截的導覽／popup 紀錄或目標 URL 陣列 |
| `pilot.errors()` | 回傳 `{ console, network }`（僅含 console error / pageerror 與失敗網路請求） |
| `pilot.console(level?)` / `pilot.network({ failedOnly? })` | 取得 console 與 network 紀錄 |
| `pilot.clear(targets?)` | 清空指定（`events`/`ga4`/`intercepted`/`console`/`network`）或全部紀錄 |

## 執行指令

```bash
# 執行單一腳本或整個資料夾
pp test ~/test-vault/checkout.spec.ts --base-url http://localhost:3000
pp test ~/test-vault/project-a/ --auth work --base-url https://staging.example.com

# 常用選項
pp test <targets...> \
  --auth <profile>        # 載入 ~/.playpilot/auth/<profile>.json
  --base-url <url>        # 設定 baseURL（亦可由 BASE_URL 環境變數提供）
  --headed                # 顯示瀏覽器視窗
  --viewport 390x844      # 指定裝置尺寸
  --browser auto|bundled|chrome|msedge
  --grep <pattern>        # 篩選測試名稱
  --timeout <ms>          # 單一測試逾時毫秒
  --trace                 # 失敗時保留 Playwright trace
  --json                  # 輸出精簡 JSON 報告（AI 解析建議加上）
```

## 與 `playpilot` 互動模式的分工

- **探索頁面、確認 selector、手動登入存檔（`pp auth save`）、臨時查埋點**：用 `playpilot` 互動指令。
- **可重複執行的回歸測試與自動化驗收**：寫成 `.spec.ts` 存入知識庫，用 `pp test --json` 執行。
- 失敗時會自動保留失敗截圖於 `~/.playpilot/test-results/` 並在報告中列出路徑，可直接用讀檔工具檢視截圖定位問題。

## 在 Claude Code 沙箱中使用

`pp test` 會直接啟動瀏覽器進程，在 macOS Claude Code 沙箱內會因 Seatbelt 限制失敗。請使用者在終端機執行 `playpilot setup-claude`（自動寫入 `sandbox.excludedCommands`、`permissions.ask` 確認門檻與 `Read(~/.playpilot/test-results/**)` 等權限，並阻擋讀取 `*.zip` Trace）後重開 Claude Code；執行 `pp test` 時避免與 `|`、`cd &&` 等不在排除清單的指令串接，否則整串命令會落回沙箱而失敗。

若環境設定了系統受管政策、`~/.playpilot/policy.json` 或環境變數：
- **網域白名單（`allowedOrigins` / `PLAYPILOT_ALLOWED_ORIGINS`）**：`@playpilot/test` 會透過自動掛載的安全路由強制封鎖白名單以外的請求與 `file:` 協定（即使測試未解構 `{ pilot }` 亦同樣生效）。
- **測試目錄白名單（`allowedTestRoots` / `PLAYPILOT_ALLOWED_TEST_ROOTS`）**：`pp test` 啟動前會驗證目標路徑位於允許的測試知識庫目錄內，拒絕執行目錄外的腳本。
