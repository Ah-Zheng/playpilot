import os from 'node:os';
import path from 'node:path';
import type { ViewportData } from './types.js';

const SAFE_AUTH_NAME = /^[a-zA-Z0-9_-]+$/;
const SAFE_QUEUE_NAME = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

export function validateAuthName(name: string): string {
  if (!SAFE_AUTH_NAME.test(name)) {
    throw new Error('登入態名稱只允許英文字母、數字、底線 (_) 與連字號 (-)');
  }
  return name;
}

export function validateQueueName(name: string): string {
  if (!SAFE_QUEUE_NAME.test(name)) {
    throw new Error(`無效的全域事件佇列名稱 "${name}"：必須為合法的 JavaScript 識別字`);
  }
  return name;
}

export function matchesUrlPattern(targetUrl: string, pattern: string): boolean {
  if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    const body = pattern.slice(1, -1);
    try {
      const regex = new RegExp(body);
      return regex.test(targetUrl);
    } catch {
      return false;
    }
  }
  return targetUrl.includes(pattern);
}

export function shouldInterceptNavigation(
  mode: string,
  fromUrl: string,
  targetUrl: string,
): boolean {
  if (!mode || mode === 'off') return false;
  if (mode === 'all') return true;
  if (mode === 'external') {
    try {
      const fromOrigin = new URL(fromUrl).origin;
      const targetOrigin = new URL(targetUrl).origin;
      return fromOrigin !== targetOrigin;
    } catch {
      return false;
    }
  }
  return matchesUrlPattern(targetUrl, mode);
}

export const VIEWPORT_PRESETS: Record<'mobile' | 'tablet' | 'desktop', ViewportData> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

/** 手機裝置完整模擬參數（直向 390x844、touch、isMobile、iOS Safari UA） */
export const MOBILE_DEVICE_PROFILE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
} as const;

export const LOCALE_ENV_VAR = 'PLAYPILOT_LOCALE';

export function resolveLocale(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidate = explicit?.trim() || env[LOCALE_ENV_VAR]?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
}

export function parseViewportArgs(
  first?: string,
  second?: string,
  presets?: { mobile?: boolean; tablet?: boolean; desktop?: boolean },
): ViewportData {
  const activePresets = (['mobile', 'tablet', 'desktop'] as const).filter((k) => presets?.[k]);
  if (activePresets.length > 1) {
    throw new Error('一次只能指定一個裝置預設尺寸（--mobile / --tablet / --desktop）');
  }
  if (activePresets.length === 1) {
    return VIEWPORT_PRESETS[activePresets[0]!];
  }

  let rawWidth: string | undefined = first;
  let rawHeight: string | undefined = second;

  if (first && !second && /^\d+x\d+$/i.test(first)) {
    const [w, h] = first.toLowerCase().split('x');
    rawWidth = w;
    rawHeight = h;
  }

  if (!rawWidth || !rawHeight) {
    throw new Error('請指定寬與高（例如 390 844 或 390x844），或使用 --mobile / --tablet / --desktop');
  }

  const width = Number(rawWidth);
  const height = Number(rawHeight);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('viewport 寬與高必須為正整數');
  }
  return { width, height };
}

export function getStateDir(): string {
  const override = process.env['PLAYPILOT_HOME'];
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.playpilot');
}

export function getSocketPath(): string {
  return path.join(getStateDir(), 'daemon.sock');
}

/** daemon 啟動失敗時寫入的錯誤訊息檔，供 client 讀出可行動的錯誤 */
export function getDaemonErrorPath(): string {
  return path.join(getStateDir(), 'daemon-error.log');
}

export function getPidPath(): string {
  return path.join(getStateDir(), 'daemon.pid');
}

export const SCREENSHOT_DIR_ENV_VAR = 'PLAYPILOT_SCREENSHOT_DIR';

export function getScreenshotsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[SCREENSHOT_DIR_ENV_VAR]?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getStateDir(), 'screenshots');
}

export function buildDefaultScreenshotPath(dir: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(dir, `shot-${stamp}.png`);
}

export function getPerfDir(): string {
  return path.join(getStateDir(), 'perf');
}

export function getAuthDir(): string {
  return path.join(getStateDir(), 'auth');
}

export function getAuthFilePath(name: string): string {
  const safeName = validateAuthName(name);
  return path.join(getAuthDir(), `${safeName}.json`);
}
