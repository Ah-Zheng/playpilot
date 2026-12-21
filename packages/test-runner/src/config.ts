import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type PlaywrightTestConfig } from '@playwright/test';
import { getStateDir, MOBILE_DEVICE_PROFILE } from '@playpilot/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reporterPath = path.join(__dirname, 'reporter.js');

const testDir = process.env['PLAYPILOT_TEST_DIR'] || process.cwd();
const outputDir = process.env['PLAYPILOT_TEST_OUTPUT_DIR'] || path.join(getStateDir(), 'test-results');
const headed = process.env['PLAYPILOT_TEST_HEADED'] === '1';
const traceEnabled = process.env['PLAYPILOT_TEST_TRACE'] === '1';
const jsonMode = process.env['PLAYPILOT_TEST_JSON'] === '1';
const envBase = process.env['BASE_URL'] && process.env['BASE_URL'] !== '/' ? process.env['BASE_URL'] : undefined;
const baseURL = process.env['PLAYPILOT_TEST_BASE_URL'] || envBase;
const storageState = process.env['PLAYPILOT_TEST_STORAGE_STATE'];
const browserChannel = process.env['PLAYPILOT_TEST_BROWSER_CHANNEL'];
const rawBrowserName = process.env['PLAYPILOT_TEST_BROWSER_NAME'];
const browserName = rawBrowserName === 'firefox' || rawBrowserName === 'webkit' ? rawBrowserName : undefined;
const blockServiceWorkers = process.env['PLAYPILOT_TEST_BLOCK_SW'] === '1';
const rawViewport = process.env['PLAYPILOT_TEST_VIEWPORT'];
const mobileMode = process.env['PLAYPILOT_TEST_MOBILE'] === '1';
const locale = process.env['PLAYPILOT_TEST_LOCALE'];
const rawTimeout = process.env['PLAYPILOT_TEST_TIMEOUT_MS'];

const useOptions: NonNullable<PlaywrightTestConfig['use']> = {
  headless: !headed,
  screenshot: 'only-on-failure',
  trace: traceEnabled ? 'retain-on-failure' : 'off',
};

if (baseURL && baseURL.trim().length > 0) {
  useOptions.baseURL = baseURL.trim();
}
if (storageState && storageState.trim().length > 0) {
  useOptions.storageState = storageState.trim();
}
if (browserName !== undefined) {
  useOptions.browserName = browserName;
} else if (browserChannel === 'chrome' || browserChannel === 'msedge') {
  useOptions.channel = browserChannel;
}
if (blockServiceWorkers) {
  useOptions.serviceWorkers = 'block';
}
if (mobileMode) {
  useOptions.viewport = { ...MOBILE_DEVICE_PROFILE.viewport };
  useOptions.deviceScaleFactor = MOBILE_DEVICE_PROFILE.deviceScaleFactor;
  // Firefox 不支援 isMobile（Playwright 會拋錯），其餘手機參數照常套用
  if (browserName !== 'firefox') {
    useOptions.isMobile = MOBILE_DEVICE_PROFILE.isMobile;
  }
  useOptions.hasTouch = MOBILE_DEVICE_PROFILE.hasTouch;
  useOptions.userAgent = MOBILE_DEVICE_PROFILE.userAgent;
}
if (rawViewport) {
  try {
    const parsed = JSON.parse(rawViewport) as { width?: number; height?: number };
    if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
      useOptions.viewport = { width: parsed.width, height: parsed.height };
    }
  } catch {
    // 忽略格式異常的 viewport 設定
  }
}
if (locale && locale.trim().length > 0) {
  useOptions.locale = locale.trim();
}

const config: PlaywrightTestConfig = {
  testDir,
  outputDir,
  fullyParallel: false,
  forbidOnly: false,
  retries: 0,
  reporter: [[reporterPath, { json: jsonMode }]],
  use: useOptions,
};

if (rawTimeout) {
  const ms = Number(rawTimeout);
  if (Number.isInteger(ms) && ms > 0) {
    config.timeout = ms;
  }
}

export default defineConfig(config);
