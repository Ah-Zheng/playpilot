import { describe, expect, it } from 'vitest';
import {
  getLaunchCandidates,
  isMissingExecutableError,
  launchWithFallback,
  parseBrowserPreference,
  type BrowserSource,
} from '../packages/shared/src/browserResolve.js';
import { pickAvailableBrowser } from '../packages/cli/src/doctor.js';
import {
  assertChromiumSource,
  buildNoBrowserMessage,
  getBrowserEngine,
} from '../packages/shared/src/browserResolve.js';
import { resolveBrowserTarget } from '../packages/test-runner/src/run.js';

const allAvailable = { bundled: true, chrome: true, msedge: true, firefox: true, webkit: true };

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
    expect(() => parseBrowserPreference('safari')).toThrow(/auto \| bundled \| chrome \| msedge \| firefox \| webkit/);
  });

  it('接受 firefox 與 webkit', () => {
    expect(parseBrowserPreference('Firefox')).toBe('firefox');
    expect(parseBrowserPreference('webkit')).toBe('webkit');
  });
});

describe('getLaunchCandidates', () => {
  it('auto 依序為 bundled → chrome → msedge', () => {
    expect(getLaunchCandidates('auto')).toEqual(['bundled', 'chrome', 'msedge']);
  });

  it('指定來源時只嘗試該來源', () => {
    expect(getLaunchCandidates('chrome')).toEqual(['chrome']);
    expect(getLaunchCandidates('firefox')).toEqual(['firefox']);
    expect(getLaunchCandidates('webkit')).toEqual(['webkit']);
  });

  it('auto 不會退回 firefox 或 webkit', () => {
    expect(getLaunchCandidates('auto')).not.toContain('firefox');
    expect(getLaunchCandidates('auto')).not.toContain('webkit');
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

describe('getBrowserEngine / assertChromiumSource', () => {
  it('對應各來源的引擎', () => {
    expect(getBrowserEngine('bundled')).toBe('chromium');
    expect(getBrowserEngine('chrome')).toBe('chromium');
    expect(getBrowserEngine('msedge')).toBe('chromium');
    expect(getBrowserEngine('firefox')).toBe('firefox');
    expect(getBrowserEngine('webkit')).toBe('webkit');
  });

  it('非 Chromium 來源以可行動訊息拒絕', () => {
    expect(() => assertChromiumSource('chrome', 'perf')).not.toThrow();
    expect(() => assertChromiumSource('webkit', 'perf')).toThrow(/僅支援 Chromium.*webkit.*--browser/);
    expect(() => assertChromiumSource('firefox', 'perf')).toThrow(/firefox/);
  });
});

describe('Firefox / WebKit 啟動', () => {
  const missingFirefox = new Error(
    "browserType.launch: Executable doesn't exist at /pkg/browsers/firefox-1495/firefox/Nightly.app/Contents/MacOS/firefox",
  );

  it('缺少執行檔時只嘗試指定來源並提示安裝指令', async () => {
    const tried: BrowserSource[] = [];
    await expect(
      launchWithFallback('firefox', async (source) => {
        tried.push(source);
        throw missingFirefox;
      }),
    ).rejects.toThrow(/playpilot install-browser firefox/);
    expect(tried).toEqual(['firefox']);
  });

  it('webkit 缺少時提示 install-browser webkit', () => {
    expect(buildNoBrowserMessage('webkit')).toMatch(/install-browser webkit/);
  });

  it('辨識 Firefox 執行檔不存在的錯誤', () => {
    expect(isMissingExecutableError(missingFirefox)).toBe(true);
  });
});

describe('resolveBrowserTarget（pp test）', () => {
  it('firefox / webkit 使用 browserName，不帶 channel', () => {
    expect(resolveBrowserTarget('firefox')).toEqual({ browserName: 'firefox' });
    expect(resolveBrowserTarget('webkit')).toEqual({ browserName: 'webkit' });
  });

  it('chrome / msedge 使用 channel', () => {
    expect(resolveBrowserTarget('chrome')).toEqual({ channel: 'chrome' });
    expect(resolveBrowserTarget('msedge')).toEqual({ channel: 'msedge' });
  });

  it('bundled 為預設 Chromium', () => {
    expect(resolveBrowserTarget('bundled')).toEqual({});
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
    expect(pickAvailableBrowser('auto', { ...allAvailable, msedge: false })).toBe('bundled');
  });

  it('lite 版（無內建）使用系統 Chrome', () => {
    expect(pickAvailableBrowser('auto', { ...allAvailable, bundled: false })).toBe('chrome');
  });

  it('指定來源不存在時回傳 null', () => {
    expect(pickAvailableBrowser('msedge', { ...allAvailable, msedge: false })).toBeNull();
  });

  it('指定 webkit / firefox 時依各自可用性決定', () => {
    expect(pickAvailableBrowser('webkit', allAvailable)).toBe('webkit');
    expect(pickAvailableBrowser('firefox', { ...allAvailable, firefox: false })).toBeNull();
  });

  it('auto 在只有 firefox / webkit 時不使用它們', () => {
    expect(
      pickAvailableBrowser('auto', { bundled: false, chrome: false, msedge: false, firefox: true, webkit: true }),
    ).toBeNull();
  });
});
