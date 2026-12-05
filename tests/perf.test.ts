import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  aggregatePerfRuns,
  computeCoverageSummary,
  computeLcpAttribution,
  getRegistrableDomain,
  isFirstPartyUrl,
  median,
  normalizeResourceType,
  parsePerfPreset,
  processPerfCapture,
  rateVitals,
  sampleFilmstripFrames,
  type RawPerfCapture,
} from '../packages/shared/src/perf.js';
import { formatPerfText } from '../packages/cli/src/perf/format.js';
import { runPerfAudit } from '../packages/cli/src/perf/runner.js';

function makeRawCapture(overrides: Partial<RawPerfCapture> = {}): RawPerfCapture {
  return {
    finalUrl: 'https://shop.example.com/product',
    status: 200,
    navigation: {
      redirectStart: 0,
      redirectEnd: 10,
      domainLookupStart: 10,
      domainLookupEnd: 35,
      connectStart: 35,
      connectEnd: 95,
      secureConnectionStart: 55,
      requestStart: 95,
      responseStart: 300,
      responseEnd: 360,
      domInteractive: 900,
      domContentLoadedEventEnd: 1100,
      loadEventEnd: 1800,
    },
    fcpMs: 650,
    lcp: {
      startTime: 1600,
      size: 120000,
      url: 'https://cdn.example.com/hero.webp',
      tag: 'img',
      selector: 'img#hero-banner',
    },
    cls: 0.042,
    longTasks: [
      { startTime: 700, duration: 130, sourceUrl: 'https://shop.example.com/app.js' },
      { startTime: 950, duration: 75, sourceUrl: 'https://third.analytics.test/sdk.js' },
      { startTime: 1100, duration: 40, sourceUrl: null },
    ],
    resources: [
      {
        name: 'https://shop.example.com/styles.css',
        initiatorType: 'link',
        startTime: 310,
        responseEnd: 460,
        duration: 150,
        transferSize: 25000,
        decodedBodySize: 90000,
        responseStatus: 200,
        renderBlockingStatus: 'blocking',
      },
      {
        name: 'https://cdn.example.com/hero.webp',
        initiatorType: 'img',
        startTime: 500,
        responseEnd: 1250,
        duration: 750,
        transferSize: 180000,
        decodedBodySize: 180000,
        responseStatus: 200,
        renderBlockingStatus: 'non-blocking',
      },
      {
        name: 'https://third.analytics.test/sdk.js?id=1234567890&token=abcdef1234567890&extra=very-long-query-param-for-testing-truncation',
        initiatorType: 'script',
        startTime: 400,
        responseEnd: 920,
        duration: 520,
        transferSize: 95000,
        decodedBodySize: 310000,
        responseStatus: 200,
        renderBlockingStatus: 'non-blocking',
      },
    ],
    ...overrides,
  };
}

describe('shared perf 計算核心', () => {
  it('parsePerfPreset 支援 desktop / mobile 並拒絕未知值', () => {
    expect(parsePerfPreset(undefined)).toBe('desktop');
    expect(parsePerfPreset('MOBILE')).toBe('mobile');
    expect(() => parsePerfPreset('tablet')).toThrow(/不支援的效能預設檔/);
  });

  it('rateVitals 依 Google Core Web Vitals 門檻評級', () => {
    const good = rateVitals({ ttfbMs: 500, fcpMs: 1200, lcpMs: 2500, cls: 0.1 });
    expect(good.ttfbMs.rating).toBe('good');
    expect(good.fcpMs.rating).toBe('good');
    expect(good.lcpMs.rating).toBe('good');
    expect(good.cls.rating).toBe('good');

    const warn = rateVitals({ ttfbMs: 1200, fcpMs: 2400, lcpMs: 3200, cls: 0.2 });
    expect(warn.ttfbMs.rating).toBe('needs-improvement');
    expect(warn.fcpMs.rating).toBe('needs-improvement');
    expect(warn.lcpMs.rating).toBe('needs-improvement');
    expect(warn.cls.rating).toBe('needs-improvement');

    const poor = rateVitals({ ttfbMs: 2100, fcpMs: 3500, lcpMs: 4500, cls: 0.35 });
    expect(poor.ttfbMs.rating).toBe('poor');
    expect(poor.fcpMs.rating).toBe('poor');
    expect(poor.lcpMs.rating).toBe('poor');
    expect(poor.cls.rating).toBe('poor');

    const missing = rateVitals({ ttfbMs: null, fcpMs: null, lcpMs: null, cls: null });
    expect(missing.lcpMs).toEqual({ value: null, rating: null });
  });

  it('getRegistrableDomain 與 isFirstPartyUrl 正確區分同源子網域與第三方', () => {
    expect(getRegistrableDomain('cdn.example.com')).toBe('example.com');
    expect(getRegistrableDomain('shop.example.com.tw')).toBe('example.com.tw');
    expect(getRegistrableDomain('127.0.0.1')).toBe('127.0.0.1');
    expect(getRegistrableDomain('localhost')).toBe('localhost');

    expect(isFirstPartyUrl('https://www.example.com/a', 'https://cdn.example.com/b.js')).toBe(true);
    expect(isFirstPartyUrl('https://www.example.com.tw/', 'https://api.example.com.tw/v1')).toBe(true);
    expect(isFirstPartyUrl('https://www.example.com/', 'https://cdn.other.net/sdk.js')).toBe(false);
  });

  it('normalizeResourceType 正確分類常見資源', () => {
    expect(normalizeResourceType('script', 'https://a.test/x')).toBe('script');
    expect(normalizeResourceType('link', 'https://a.test/font.woff2')).toBe('font');
    expect(normalizeResourceType('link', 'https://a.test/app.css')).toBe('stylesheet');
    expect(normalizeResourceType('img', 'https://a.test/p.webp')).toBe('img');
    expect(normalizeResourceType('fetch', 'https://a.test/api')).toBe('fetch-xhr');
    expect(normalizeResourceType('other', 'https://a.test/clip.mp4')).toBe('media');
  });

  it('computeLcpAttribution 正確拆解圖片 LCP 與純文字 LCP', () => {
    const raw = makeRawCapture();
    const imgAttr = computeLcpAttribution(raw.lcp, 300, raw.resources);
    expect(imgAttr).not.toBeNull();
    expect(imgAttr!.subparts).toEqual({
      ttfbMs: 300,
      resourceLoadDelayMs: 200,
      resourceLoadDurationMs: 750,
      elementRenderDelayMs: 350,
    });

    const textAttr = computeLcpAttribution(
      { startTime: 900, size: 5000, url: null, tag: 'h1', selector: 'h1.title' },
      250,
      [],
    );
    expect(textAttr!.subparts).toEqual({
      ttfbMs: 250,
      resourceLoadDelayMs: 0,
      resourceLoadDurationMs: 0,
      elementRenderDelayMs: 650,
    });
  });

  it('processPerfCapture 統計 Long Tasks、First/Third-party、Render-Blocking 與 Top 清單', () => {
    const processed = processPerfCapture(makeRawCapture(), 5);
    expect(processed.navigation.tlsMs).toBe(40);
    expect(processed.navigation.ttfbMs).toBe(300);

    // 130ms -> 80ms blocking, 75ms -> 25ms blocking, 40ms 不計入
    expect(processed.mainThread.longTaskCount).toBe(2);
    expect(processed.mainThread.totalBlockingTimeMs).toBe(105);
    expect(processed.mainThread.maxTaskMs).toBe(130);

    expect(processed.resources.summary.totalRequests).toBe(3);
    expect(processed.resources.byParty.firstParty.count).toBe(2);
    expect(processed.resources.byParty.thirdParty.count).toBe(1);
    expect(processed.resources.byParty.topThirdPartyDomains[0]?.domain).toBe('third.analytics.test');
    expect(processed.resources.renderBlocking).toHaveLength(1);
    expect(processed.resources.slowest[0]?.url).toContain('hero.webp');
    expect(processed.resources.largest[0]?.url).toContain('hero.webp');
  });

  it('aggregatePerfRuns 在多次量測時計算中位數並保留各次明細', () => {
    expect(median([10, 50, 20])).toBe(20);
    expect(median([10, 20, 30, 40])).toBe(25);

    const r1 = processPerfCapture(makeRawCapture({ lcp: { startTime: 1200, size: 100, url: null, tag: 'h1', selector: 'h1' } }));
    const r2 = processPerfCapture(makeRawCapture({ lcp: { startTime: 2400, size: 100, url: null, tag: 'h1', selector: 'h1' } }));
    const r3 = processPerfCapture(makeRawCapture({ lcp: { startTime: 1600, size: 100, url: null, tag: 'h1', selector: 'h1' } }));

    const report = aggregatePerfRuns([r1, r2, r3], {
      url: 'https://shop.example.com/product',
      timestamp: '2026-12-05T00:00:00.000Z',
      browser: 'bundled',
      preset: 'desktop',
      viewport: { width: 1440, height: 900 },
      cpuThrottlingRate: 1,
      networkThrottling: null,
      waitUntil: 'load',
      settleMs: 1500,
      coldCache: true,
      diagnosticsEnabled: [],
    });

    expect(report.meta.runs).toBe(3);
    expect(report.vitals.lcpMs.value).toBe(1600);
    expect(report.runs).toHaveLength(3);
    expect(report.runs?.map((r) => r.lcpMs)).toEqual([1200, 2400, 1600]);

    const text = formatPerfText(report);
    expect(text).toContain('median of 3 runs');
    expect(text).toContain('[Core Web Vitals]');
    expect(text).toContain('[LCP 歸因]');
    expect(text).toContain('[Render-Blocking 資源 (1)]');
    expect(text).toContain('[第三方網域 Top 1]');
    expect(text).toContain('[各次量測明細]');
    // 預設截短過長 query string
    expect(text).toContain('https://third.analytics.test/sdk.js?...');

    const fullText = formatPerfText(report, { full: true });
    expect(fullText).toContain('very-long-query-param-for-testing-truncation');
  });

  it('computeCoverageSummary 正確處理 V8 巢狀區間與 CSS 未使用規則，sampleFilmstripFrames 保留首尾影格', () => {
    const jsSource = 'const a = 1; function unused() { return 1234567890; } a;';
    const unusedStart = jsSource.indexOf('function unused');
    const unusedEnd = jsSource.indexOf('} ') + 1;

    const cssText = 'body { margin: 0; } .never-used { display: none; color: red; }';
    const bodyEnd = cssText.indexOf('} ') + 1;

    const cov = computeCoverageSummary(
      [
        {
          url: 'https://shop.example.com/bundle.js',
          source: jsSource,
          functions: [
            {
              ranges: [
                { startOffset: 0, endOffset: jsSource.length, count: 1 },
                { startOffset: unusedStart, endOffset: unusedEnd, count: 0 },
              ],
            },
          ],
        },
      ],
      [
        {
          url: 'https://shop.example.com/main.css',
          text: cssText,
          ranges: [{ start: 0, end: bodyEnd }],
        },
      ],
      5,
    );

    expect(cov.js.files).toBe(1);
    expect(cov.js.unusedBytes).toBe(unusedEnd - unusedStart);
    expect(cov.css.files).toBe(1);
    expect(cov.css.unusedBytes).toBe(cssText.length - bodyEnd);
    expect(cov.topUnused).toHaveLength(2);

    const frames = Array.from({ length: 20 }, (_, i) => ({ timestampMs: i * 100 }));
    const sampled = sampleFilmstripFrames(frames, 6);
    expect(sampled).toHaveLength(6);
    expect(sampled[0]?.timestampMs).toBe(0);
    expect(sampled[sampled.length - 1]?.timestampMs).toBe(1900);
  });
});

describe('runPerfAudit 整合測試', () => {
  let server: http.Server | null = null;
  let tmpHome: string | null = null;
  const originalHome = process.env['PLAYPILOT_HOME'];

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (originalHome === undefined) {
      delete process.env['PLAYPILOT_HOME'];
    } else {
      process.env['PLAYPILOT_HOME'] = originalHome;
    }
    if (tmpHome) {
      await fs.rm(tmpHome, { recursive: true, force: true });
      tmpHome = null;
    }
  });

  it('非法 URL 或無效 --runs 立即拋出可行動錯誤', async () => {
    await expect(runPerfAudit({ url: 'not-a-url' })).rejects.toThrow(/無效的網址/);
    await expect(runPerfAudit({ url: 'file:///etc/passwd' })).rejects.toThrow(/不支援的協定/);
    await expect(runPerfAudit({ url: 'http://127.0.0.1/', runs: 0 })).rejects.toThrow(/--runs/);
  });

  it('實際透過隔離 Chromium 採集本機頁面效能並計算多次中位數', async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/style.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('body { font-family: sans-serif; margin: 0; } #hero { font-size: 48px; }');
        return;
      }
      if (req.url === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('window.__loaded = true;');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head>
            <link rel="stylesheet" href="/style.css" />
            <script src="/app.js" defer></script>
          </head>
          <body>
            <h1 id="hero">PlayPilot Perf Integration Test</h1>
          </body>
        </html>`);
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/`;

    const report = await runPerfAudit({
      url,
      preset: 'desktop',
      runs: 2,
      waitUntil: 'load',
      settleMs: 200,
    });

    expect(report.meta.status).toBe(200);
    expect(report.meta.runs).toBe(2);
    expect(report.meta.coldCache).toBe(true);
    expect(report.vitals.ttfbMs.value).not.toBeNull();
    expect(report.vitals.fcpMs.value).not.toBeNull();
    expect(report.vitals.lcpMs.value).not.toBeNull();
    expect(report.lcpAttribution?.element.selector).toBe('h1#hero');
    expect(report.resources.summary.totalRequests).toBeGreaterThanOrEqual(2);
    expect(report.runs).toHaveLength(2);
  }, 30000);

  it('開啟 --coverage / --filmstrip / --trace 時產出覆蓋率、影格圖片與合法 Trace 檔', async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-perf-diag-'));
    process.env['PLAYPILOT_HOME'] = tmpHome;

    server = http.createServer((req, res) => {
      if (req.url === '/style.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('#hero { font-size: 48px; } .unused-rule-1 { color: red; } .unused-rule-2 { padding: 20px; }');
        return;
      }
      if (req.url === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('window.__ok = true; function deadCode() { return "never called ".repeat(20); }');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head>
            <link rel="stylesheet" href="/style.css" />
            <script src="/app.js"></script>
          </head>
          <body>
            <h1 id="hero">Diagnostics Test</h1>
          </body>
        </html>`);
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const url = `http://127.0.0.1:${port}/`;

    const report = await runPerfAudit({
      url,
      preset: 'desktop',
      runs: 1,
      settleMs: 150,
      coverage: true,
      filmstrip: true,
      trace: true,
    });

    expect(report.meta.diagnosticsEnabled).toEqual(['coverage', 'filmstrip', 'trace']);
    expect(report.diagnostics?.coverage?.js.files).toBeGreaterThanOrEqual(1);
    expect(report.diagnostics?.coverage?.js.unusedBytes).toBeGreaterThan(0);
    expect(report.diagnostics?.coverage?.css.files).toBeGreaterThanOrEqual(1);
    expect(report.diagnostics?.coverage?.css.unusedBytes).toBeGreaterThan(0);

    const frames = report.diagnostics?.filmstrip ?? [];
    expect(frames.length).toBeGreaterThanOrEqual(1);
    await expect(fs.access(frames[0]!.path)).resolves.toBeUndefined();

    const tracePath = report.diagnostics?.tracePath;
    expect(tracePath).toBeTruthy();
    const traceRaw = await fs.readFile(tracePath!, 'utf8');
    const traceJson = JSON.parse(traceRaw) as { traceEvents?: unknown[] };
    expect(Array.isArray(traceJson.traceEvents)).toBe(true);
    expect(traceJson.traceEvents!.length).toBeGreaterThan(0);

    const text = formatPerfText(report);
    expect(text).toContain('diagnostics=coverage+filmstrip+trace');
    expect(text).toContain('[Coverage 未使用程式碼]');
    expect(text).toContain('[Filmstrip 關鍵影格');
    expect(text).toContain('[Chrome Performance Trace]');
  }, 30000);
});
