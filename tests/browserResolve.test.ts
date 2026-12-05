import { describe, expect, it } from 'vitest';
import {
  getLaunchCandidates,
  isMissingExecutableError,
  launchWithFallback,
  parseBrowserPreference,
  type BrowserSource,
} from '../packages/shared/src/browserResolve.js';
import { pickAvailableBrowser } from '../packages/cli/src/doctor.js';

const missingBundled = new Error(
  "browserType.launch: Executable doesn't exist at /pkg/browsers/chromium_headless_shell-1255/chrome-headless-shell",
);
const missingChrome = new Error(
  "browserType.launch: Chromium distribution 'chrome' is not found at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
);

describe('parseBrowserPreference', () => {
  it('未指定時預設為 auto', () => {
    expect(parseBrowserPreference(undefined)).toBe('auto');
    expect(parseBrowserPreference('  ')).toBe('auto');
  });

  it('忽略大小寫與空白', () => {
    expect(parseBrowserPreference(' Chrome ')).toBe('chrome');
  });

  it('不支援的值拋出列出可用值的錯誤', () => {
    expect(() => parseBrowserPreference('firefox')).toThrow(/auto \| bundled \| chrome \| msedge/);
  });
});

describe('getLaunchCandidates', () => {
  it('auto 依序為 bundled → chrome → msedge', () => {
    expect(getLaunchCandidates('auto')).toEqual(['bundled', 'chrome', 'msedge']);
  });

  it('指定來源時只嘗試該來源', () => {
    expect(getLaunchCandidates('chrome')).toEqual(['chrome']);
  });
});

describe('isMissingExecutableError', () => {
  it('辨識內建與系統瀏覽器不存在的錯誤', () => {
    expect(isMissingExecutableError(missingBundled)).toBe(true);
    expect(isMissingExecutableError(missingChrome)).toBe(true);
  });

  it('其他錯誤不視為缺少執行檔', () => {
    expect(isMissingExecutableError(new Error('Target page, context or browser has been closed'))).toBe(false);
  });
});

describe('launchWithFallback', () => {
  it('內建 Chromium 不存在時退回系統 Chrome', async () => {
    const tried: BrowserSource[] = [];
    const result = await launchWithFallback('auto', async (source) => {
      tried.push(source);
      if (source === 'bundled') throw missingBundled;
      return `browser:${source}`;
    });
    expect(result).toEqual({ browser: 'browser:chrome', source: 'chrome' });
    expect(tried).toEqual(['bundled', 'chrome']);
  });

  it('非「缺少執行檔」錯誤直接拋出，不往下退回', async () => {
    const tried: BrowserSource[] = [];
    await expect(
      launchWithFallback('auto', async (source) => {
        tried.push(source);
        throw new Error('crashed');
      }),
    ).rejects.toThrow('crashed');
    expect(tried).toEqual(['bundled']);
  });

  it('全部來源都不存在時回傳可行動的錯誤訊息', async () => {
    await expect(
      launchWithFallback('auto', async (source) => {
        throw source === 'bundled' ? missingBundled : missingChrome;
      }),
    ).rejects.toThrow(/playpilot install-browser/);
  });
});

describe('pickAvailableBrowser', () => {
  it('auto 優先使用內建 Chromium', () => {
    expect(pickAvailableBrowser('auto', { bundled: true, chrome: true, msedge: false })).toBe('bundled');
  });

  it('lite 版（無內建）使用系統 Chrome', () => {
    expect(pickAvailableBrowser('auto', { bundled: false, chrome: true, msedge: true })).toBe('chrome');
  });

  it('指定來源不存在時回傳 null', () => {
    expect(pickAvailableBrowser('msedge', { bundled: true, chrome: true, msedge: false })).toBeNull();
  });
});
