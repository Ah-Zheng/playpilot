import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContextOptions } from 'playwright';
import {
  aggregatePerfRuns,
  assertChromiumSource,
  assertNavigationUrlAllowed,
  BROWSER_ENV_VAR,
  computeCoverageSummary,
  getAuthFilePath,
  getPerfDir,
  hasActiveOriginPolicy,
  installContextSecurityGuards,
  launchWithFallback,
  loadSecurityPolicy,
  parseBrowserPreference,
  PERF_PRESET_CONFIGS,
  processPerfCapture,
  sampleFilmstripFrames,
  type BrowserPreference,
  type FilmstripFrame,
  type PerfDiagnosticKind,
  type PerfDiagnostics,
  type PerfPresetName,
  type PerfReport,
  type ProcessedPerfRun,
  type RawPerfCapture,
} from '@playpilot/shared';
import type { WaitUntilState } from '../protocol.js';
import { PERF_INIT_SCRIPT } from './initScript.js';

export interface PerfAuditOptions {
  url: string;
  preset?: PerfPresetName;
  runs?: number;
  waitUntil?: WaitUntilState;
  settleMs?: number;
  timeoutMs?: number;
  top?: number;
  authProfile?: string;
  browser?: BrowserPreference;
  coverage?: boolean;
  filmstrip?: boolean;
  trace?: boolean;
}

interface BrowserCollectedPayload {
  fcpMs: number | null;
  lcp: RawPerfCapture['lcp'];
  cls: number;
  longTasks: RawPerfCapture['longTasks'];
  navigation: RawPerfCapture['navigation'];
  resources: RawPerfCapture['resources'];
}

interface RawScreencastFrame {
  timestampMs: number;
  data: string;
}

function validateTargetUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`無效的網址 "${rawUrl}"，請提供完整的 http:// 或 https:// 網址`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支援的協定 "${parsed.protocol}"，pp perf 只支援 http:// 與 https://`);
  }
  return parsed.toString();
}

function createRunArtifactId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${stamp}-${process.pid}`;
}

export async function runPerfAudit(options: PerfAuditOptions): Promise<PerfReport> {
  const targetUrl = validateTargetUrl(options.url);
  const presetName: PerfPresetName = options.preset ?? 'desktop';
  const preset = PERF_PRESET_CONFIGS[presetName];
  const runs = options.runs ?? 1;
  const waitUntil: WaitUntilState = options.waitUntil ?? 'load';
  const settleMs = options.settleMs ?? 1500;
  const timeoutMs = options.timeoutMs ?? 30000;
  const top = options.top ?? 10;
  const enableCoverage = options.coverage ?? false;
  const enableFilmstrip = options.filmstrip ?? false;
  const enableTrace = options.trace ?? false;

  if (!Number.isInteger(runs) || runs < 1 || runs > 20) {
    throw new Error('--runs 必須為 1 到 20 之間的正整數');
  }
  if (!Number.isFinite(settleMs) || settleMs < 0) {
    throw new Error('--settle-ms 必須為大於等於 0 的數字');
  }
  if (!Number.isInteger(top) || top < 1) {
    throw new Error('--top 必須為大於等於 1 的正整數');
  }

  const securityPolicy = await loadSecurityPolicy();
  assertNavigationUrlAllowed(targetUrl, securityPolicy);

  let storageStatePath: string | undefined;
  if (options.authProfile) {
    const candidate = getAuthFilePath(options.authProfile);
    try {
      await fs.access(candidate);
    } catch {
      throw new Error(`找不到登入態 "${options.authProfile}"`);
    }
    storageStatePath = candidate;
  }

  const diagnosticsEnabled: PerfDiagnosticKind[] = [];
  if (enableCoverage) diagnosticsEnabled.push('coverage');
  if (enableFilmstrip) diagnosticsEnabled.push('filmstrip');
  if (enableTrace) diagnosticsEnabled.push('trace');

  const browserPref = options.browser ?? parseBrowserPreference(process.env[BROWSER_ENV_VAR]);
  // perf 依賴 CDP（Network／Emulation／screencast）與 Chromium tracing，Firefox／WebKit 無法使用
  if (browserPref === 'firefox' || browserPref === 'webkit') {
    assertChromiumSource(browserPref, 'perf 效能審計');
  }
  const resolved = await launchWithFallback(browserPref, (source) =>
    source === 'bundled'
      ? chromium.launch({ headless: true })
      : chromium.launch({ headless: true, channel: source }),
  );

  const browser = resolved.browser;
  const processedRuns: ProcessedPerfRun[] = [];
  let diagnostics: PerfDiagnostics | undefined;

  try {
    for (let i = 0; i < runs; i += 1) {
      const isDiagnosticRun = i === runs - 1 && diagnosticsEnabled.length > 0;
      const contextOptions: BrowserContextOptions = {
        viewport: preset.viewport,
        deviceScaleFactor: preset.deviceScaleFactor,
        isMobile: preset.isMobile,
        hasTouch: preset.hasTouch,
      };
      if (preset.userAgent) {
        contextOptions.userAgent = preset.userAgent;
      }
      if (storageStatePath) {
        contextOptions.storageState = storageStatePath;
      }
      if (hasActiveOriginPolicy(securityPolicy)) {
        contextOptions.serviceWorkers = 'block';
      }

      const context = await browser.newContext(contextOptions);
      let tracingActive = false;
      let screencastActive = false;
      const rawFrames: RawScreencastFrame[] = [];

      try {
        await installContextSecurityGuards(context, securityPolicy);

        await context.addInitScript(PERF_INIT_SCRIPT);
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);

        await cdp.send('Network.enable');
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

        if (preset.cpuThrottlingRate > 1) {
          await cdp.send('Emulation.setCPUThrottlingRate', {
            rate: preset.cpuThrottlingRate,
          });
        }

        if (preset.network) {
          await cdp.send('Network.emulateNetworkConditions', {
            offline: false,
            latency: preset.network.latencyMs,
            downloadThroughput: preset.network.downloadThroughputBps,
            uploadThroughput: preset.network.uploadThroughputBps,
          });
        }

        let artifactDir: string | null = null;
        let tracePath: string | null = null;
        if (isDiagnosticRun && (enableFilmstrip || enableTrace)) {
          const perfRoot = getPerfDir();
          await fs.mkdir(perfRoot, { recursive: true, mode: 0o700 });
          await fs.chmod(perfRoot, 0o700);
          artifactDir = path.join(perfRoot, createRunArtifactId());
          await fs.mkdir(artifactDir, { recursive: true, mode: 0o700 });
        }

        if (isDiagnosticRun && enableCoverage) {
          await page.coverage.startJSCoverage({ resetOnNavigation: true });
          await page.coverage.startCSSCoverage({ resetOnNavigation: true });
        }

        const navStartMs = Date.now();
        if (isDiagnosticRun && enableFilmstrip) {
          let lastData = '';
          cdp.on('Page.screencastFrame', (event) => {
            void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
            if (rawFrames.length < 60 && event.data !== lastData) {
              lastData = event.data;
              rawFrames.push({
                timestampMs: Math.max(0, Date.now() - navStartMs),
                data: event.data,
              });
            }
          });
          await cdp.send('Page.startScreencast', {
            format: 'jpeg',
            quality: 60,
            maxWidth: preset.viewport.width,
            maxHeight: preset.viewport.height,
            everyNthFrame: 1,
          });
          screencastActive = true;
        }

        if (isDiagnosticRun && enableTrace && artifactDir) {
          tracePath = path.join(artifactDir, 'trace.json');
          await browser.startTracing(page, { path: tracePath, screenshots: false });
          tracingActive = true;
        }

        const response = await page.goto(targetUrl, {
          waitUntil,
          timeout: timeoutMs,
        });

        if (settleMs > 0) {
          await page.waitForTimeout(settleMs);
        }

        const payload = await page.evaluate<BrowserCollectedPayload>(() => {
          const collector = (
            window as unknown as { __playpilotCollectPerf?: () => BrowserCollectedPayload }
          ).__playpilotCollectPerf;
          if (!collector) {
            throw new Error('效能採集腳本未正確載入');
          }
          return collector();
        });

        if (isDiagnosticRun) {
          const collectedDiag: PerfDiagnostics = {};

          if (enableCoverage) {
            const [jsCov, cssCov] = await Promise.all([
              page.coverage.stopJSCoverage(),
              page.coverage.stopCSSCoverage(),
            ]);
            collectedDiag.coverage = computeCoverageSummary(jsCov, cssCov, top);
          }

          if (enableFilmstrip && artifactDir) {
            if (screencastActive) {
              await cdp.send('Page.stopScreencast').catch(() => {});
              screencastActive = false;
            }
            const filmstripDir = path.join(artifactDir, 'filmstrip');
            await fs.mkdir(filmstripDir, { recursive: true, mode: 0o700 });

            if (rawFrames.length === 0) {
              const fallbackBuf = await page.screenshot({ type: 'jpeg', quality: 60 });
              rawFrames.push({
                timestampMs: Math.max(0, Date.now() - navStartMs),
                data: fallbackBuf.toString('base64'),
              });
            }

            const sampled = sampleFilmstripFrames(rawFrames, 8);
            const savedFrames: FilmstripFrame[] = [];
            for (let idx = 0; idx < sampled.length; idx += 1) {
              const frame = sampled[idx]!;
              const seq = String(idx + 1).padStart(2, '0');
              const framePath = path.join(filmstripDir, `frame-${seq}-${frame.timestampMs}ms.jpg`);
              await fs.writeFile(framePath, Buffer.from(frame.data, 'base64'), { mode: 0o600 });
              await fs.chmod(framePath, 0o600);
              savedFrames.push({ timestampMs: frame.timestampMs, path: framePath });
            }
            collectedDiag.filmstrip = savedFrames;
          }

          if (enableTrace && tracingActive && tracePath) {
            await browser.stopTracing();
            tracingActive = false;
            await fs.chmod(tracePath, 0o600);
            collectedDiag.tracePath = tracePath;
          }

          diagnostics = collectedDiag;
        }

        const raw: RawPerfCapture = {
          finalUrl: page.url(),
          status: response ? response.status() : null,
          ...payload,
        };

        processedRuns.push(processPerfCapture(raw, top));
      } finally {
        if (tracingActive) {
          await browser.stopTracing().catch(() => {});
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return aggregatePerfRuns(
    processedRuns,
    {
      url: targetUrl,
      timestamp: new Date().toISOString(),
      browser: resolved.source,
      preset: preset.name,
      viewport: preset.viewport,
      cpuThrottlingRate: preset.cpuThrottlingRate,
      networkThrottling: preset.network ? preset.network.label : null,
      waitUntil,
      settleMs,
      coldCache: true,
      diagnosticsEnabled,
    },
    diagnostics,
  );
}
