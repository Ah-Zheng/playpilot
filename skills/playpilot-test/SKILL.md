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

| 方法 | 回傳結構 / 說明 |
|---|---|
| `await pilot.watch(name \| names[])` | 監聽指定 `window.<name>` 全域陣列的 `push` 呼叫（建議於 `page.goto` 前呼叫） |
| `pilot.events(eventName \| { queue?, event? })` | 回傳 `QueueEventEntry[]`：`{ timestamp, queue, url, eventName?, payload }`（`payload` 為該次 `push` 的原始物件或陣列） |
| `pilot.ga4(eventName?)` | 回傳 `Ga4EventEntry[]`：`{ timestamp, url, measurementId?, eventName, pageLocation?, params, source?, transport? }`（`params` 為解析後的 `ep.*` / `epn.*` 鍵值對；`source` 為 `both`／`network`／`inpage`，同一筆請求不會重複計數；同網域整頁跳轉時於 `pagehide` 送出的事件會在下一頁載入後補回；**跨網域整頁跳轉前送出的事件 `pilot.ga4()` 收不到，不代表遺失，改用 `pp test --netlog` 確認**） |
| `await pilot.waitForGa4(eventName?, { count?, timeout? })` | 等待指定 GA4 事件達到目標筆數（預設 `count=1`、`timeout=10000`ms），避免為批次送出寫死 `waitForTimeout` |
| `await pilot.intercept({ navigation?, popup? })` | 攔截頁面跳轉（`off` / `all` / `external` / 子字串 / `/regex/`）與新分頁（`off` / `block` / `allow`） |
| `pilot.intercepted(kind?)` / `pilot.interceptedUrls(kind?)` | 回傳 `InterceptedNavEntry[]`（`{ timestamp, kind, fromUrl, targetUrl, blocked }`）或 `targetUrl` 字串陣列 |
| `pilot.errors()` | 回傳 `{ console: ConsoleEntry[], network: NetworkEntry[] }`（僅含 `error`/`pageerror` 與 `failed: true` 請求） |
| `pilot.console(level?)` | 回傳 `ConsoleEntry[]`：`{ timestamp, level, text, location? }` |
| `pilot.network({ failedOnly?, apiOnly?, firstParty?, filter?, ignore?, timeline? })` | 回傳 `NetworkEntry[]`：`{ timestamp, startedAt?, durationMs?, method, url, status?, statusText?, resourceType, failed, failureText?, pageUrl?, action? }`（`apiOnly` 僅留 `fetch`/`xhr` 並排除 `OPTIONS`；`filter: string[]` 只留 URL 符合任一子字串或 `/regex/` 字串者，`ignore: string[]` 則排除） |
| `pilot.mark(label?)` | 設定手動操作步驟標記，讓後續觸發的 API 紀錄帶上該 `action` 分段；省略參數可清除手動標記 |
| `pilot.clear(targets?)` | 清空指定（`events`/`ga4`/`intercepted`/`console`/`network`）或全部紀錄 |
| `await pilot.highlight(target, { kind?, animate? })` | 移動假游標至元素並記錄座標（支援 Playwright `Locator` 或 CSS selector） |
| `await pilot.screenshot(path, { mark?, fullPage?, includeCursor? })` | 截圖並支援即時紅圈標記（`mark` 可傳 `Locator` / selector / `true`）與選擇是否拍進假游標（預設隱藏） |
| `await pilot.click(target, { cursor?, screenshotBefore?, screenshotAfter?, mark?, includeCursor? })` | 整合假游標動畫與點擊前／後截圖的點擊 helper（原生支援 `Locator`，`screenshotBefore` 預設標記紅圈） |

> 注意：`pilot.events()` 每筆外層為 `QueueEventEntry`，推送內容位於 `entry.payload`（例如 `expect(pilot.events('click_cta')[0]?.payload).toMatchObject({ event: 'click_cta' })`）。

## 執行指令

```bash
# 執行單一腳本或整個資料夾
pp test ~/test-vault/checkout.spec.ts --base-url http://localhost:3000
pp test ~/test-vault/project-a/ --auth work --base-url https://staging.example.com
pp test ~/test-vault/collect.spec.ts --netlog --json   # stderr 會印出 NetLog: <目錄>
playpilot netlog --file <目錄> --filter g/collect       # 解析該次所有 worker 的 NetLog

# 常用選項
pp test <targets...> \
  --auth <profile>        # 載入 ~/.playpilot/auth/<profile>.json
  --base-url <url>        # 設定 baseURL（亦可由 BASE_URL 環境變數提供）
  --headed                # 顯示瀏覽器視窗（預設啟用假游標與點擊波紋；加 --no-cursor 可關閉）
  --no-cursor             # headed 模式不顯示假游標與點擊波紋
  --viewport 390x844      # 指定裝置尺寸
  --mobile                # 完整手機裝置模擬（390x844、isMobile、hasTouch、直向）
  --locale zh-TW          # 指定瀏覽器語系（亦可由 PLAYPILOT_LOCALE 環境變數提供）
  --browser auto|bundled|chrome|msedge|firefox|webkit   # firefox／webkit 需先 playpilot install-browser <引擎>；不支援 --netlog
  --grep <pattern>        # 篩選測試名稱
  --timeout <ms>          # 單一測試逾時毫秒
  --trace                 # 失敗時保留 Playwright trace
  --netlog                # 啟用 Chromium NetLog（每個 worker 一個檔，路徑印在 stderr）；跨網域整頁跳轉前送出的 GA4 只有 NetLog 看得到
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
