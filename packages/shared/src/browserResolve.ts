/**
 * 瀏覽器來源解析：決定要啟動哪一個瀏覽器。
 *
 * - `bundled`：Playwright 管理的 Chromium（可攜包 full 版內附，或 `playpilot install-browser` 安裝）
 * - `chrome` / `msedge`：系統已安裝的 Google Chrome / Microsoft Edge（透過 Playwright channel）
 * - `firefox`：Playwright 管理的 Firefox（需 `playpilot install-browser firefox`）
 * - `webkit`：Playwright 管理的 WebKit（Safari 的渲染引擎，需 `playpilot install-browser webkit`）
 * - `auto`：依序嘗試 bundled → chrome → msedge，只在「找不到執行檔」時才往下一個退回；
 *   不會自動退回 firefox / webkit，避免在引擎行為不同的瀏覽器上默默執行
 */

export const BROWSER_PREFERENCES = ['auto', 'bundled', 'chrome', 'msedge', 'firefox', 'webkit'] as const;
export type BrowserPreference = (typeof BROWSER_PREFERENCES)[number];
export type BrowserSource = Exclude<BrowserPreference, 'auto'>;

export const BROWSER_ENV_VAR = 'PLAYPILOT_BROWSER';

export type BrowserEngine = 'chromium' | 'firefox' | 'webkit';

/** 瀏覽器來源所屬的 Playwright 引擎 */
export function getBrowserEngine(source: BrowserSource): BrowserEngine {
  if (source === 'firefox') return 'firefox';
  if (source === 'webkit') return 'webkit';
  return 'chromium';
}

/** CDP、NetLog、Tracing 等功能僅 Chromium 系列支援；其他引擎直接以可行動訊息拒絕。 */
export function assertChromiumSource(source: BrowserSource, feature: string): void {
  if (getBrowserEngine(source) !== 'chromium') {
    throw new Error(
      `${feature} 僅支援 Chromium 系列瀏覽器（目前為 ${source}），請改用 --browser bundled | chrome | msedge`,
    );
  }
}

export function parseBrowserPreference(raw: string | undefined): BrowserPreference {
  if (raw === undefined || raw.trim().length === 0) {
    return 'auto';
  }
  const value = raw.trim().toLowerCase();
  if ((BROWSER_PREFERENCES as readonly string[]).includes(value)) {
    return value as BrowserPreference;
  }
  throw new Error(`不支援的瀏覽器來源 "${raw}"，可用值：${BROWSER_PREFERENCES.join(' | ')}`);
}

export function getLaunchCandidates(preference: BrowserPreference): BrowserSource[] {
  return preference === 'auto' ? ['bundled', 'chrome', 'msedge'] : [preference];
}

/** 判斷 Playwright 啟動錯誤是否為「瀏覽器執行檔不存在」，其餘錯誤（崩潰、權限）不應被吞掉。 */
export function isMissingExecutableError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Executable doesn't exist|distribution '[^']+' is not found/i.test(message);
}

export function buildNoBrowserMessage(preference: BrowserPreference): string {
  if (preference === 'firefox' || preference === 'webkit') {
    return `找不到 ${preference} 瀏覽器。請執行 \`playpilot install-browser ${preference}\` 安裝；可用 \`playpilot doctor\` 檢查環境。`;
  }
  const hints = [
    '執行 `playpilot install-browser` 安裝內建 Chromium',
    '或安裝 Google Chrome 後以 `--browser chrome` 啟動',
  ];
  return `找不到可用的瀏覽器（來源：${preference}）。請${hints.join('，')}；可用 \`playpilot doctor\` 檢查環境。`;
}

export interface ResolvedLaunch<T> {
  browser: T;
  source: BrowserSource;
}

/**
 * 依偏好依序嘗試啟動瀏覽器。`launcher` 由呼叫端注入（正式環境包裝 Playwright，測試可替換）。
 */
export async function launchWithFallback<T>(
  preference: BrowserPreference,
  launcher: (source: BrowserSource) => Promise<T>,
): Promise<ResolvedLaunch<T>> {
  for (const source of getLaunchCandidates(preference)) {
    try {
      return { browser: await launcher(source), source };
    } catch (err: unknown) {
      if (!isMissingExecutableError(err)) {
        throw err;
      }
    }
  }
  throw new Error(buildNoBrowserMessage(preference));
}
