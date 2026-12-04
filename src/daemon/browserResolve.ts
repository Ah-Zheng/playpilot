/**
 * 瀏覽器來源解析：決定 daemon 要啟動哪一個 Chromium。
 *
 * - `bundled`：Playwright 管理的 Chromium（可攜包 full 版內附，或 `playpilot install-browser` 安裝）
 * - `chrome` / `msedge`：系統已安裝的 Google Chrome / Microsoft Edge（透過 Playwright channel）
 * - `auto`：依序嘗試 bundled → chrome → msedge，只在「找不到執行檔」時才往下一個退回
 */

export const BROWSER_PREFERENCES = ['auto', 'bundled', 'chrome', 'msedge'] as const;
export type BrowserPreference = (typeof BROWSER_PREFERENCES)[number];
export type BrowserSource = Exclude<BrowserPreference, 'auto'>;

export const BROWSER_ENV_VAR = 'PLAYPILOT_BROWSER';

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
