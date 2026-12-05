import type { ViewportData } from './types.js';

export const PERF_PRESETS = ['desktop', 'mobile'] as const;
export type PerfPresetName = (typeof PERF_PRESETS)[number];

export type PerfRating = 'good' | 'needs-improvement' | 'poor';

export type PerfResourceCategory =
  | 'script'
  | 'stylesheet'
  | 'img'
  | 'font'
  | 'fetch-xhr'
  | 'media'
  | 'other';

export interface NetworkThrottlingProfile {
  label: string;
  latencyMs: number;
  downloadThroughputBps: number;
  uploadThroughputBps: number;
}

export interface PerfPresetConfig {
  name: PerfPresetName;
  viewport: ViewportData;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent?: string;
  cpuThrottlingRate: number;
  network: NetworkThrottlingProfile | null;
}

export const PERF_PRESET_CONFIGS: Record<PerfPresetName, PerfPresetConfig> = {
  desktop: {
    name: 'desktop',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    cpuThrottlingRate: 1,
    network: null,
  },
  mobile: {
    name: 'mobile',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    cpuThrottlingRate: 4,
    network: {
      label: 'Slow 4G',
      latencyMs: 150,
      downloadThroughputBps: Math.round((1.6 * 1024 * 1024) / 8),
      uploadThroughputBps: Math.round((750 * 1024) / 8),
    },
  },
};

export function parsePerfPreset(raw: string | undefined): PerfPresetName {
  if (!raw || raw.trim().length === 0) return 'desktop';
  const normalized = raw.trim().toLowerCase();
  if ((PERF_PRESETS as readonly string[]).includes(normalized)) {
    return normalized as PerfPresetName;
  }
  throw new Error(`不支援的效能預設檔 "${raw}"，可用值：${PERF_PRESETS.join(' | ')}`);
}

export interface RatedMetric {
  value: number | null;
  rating: PerfRating | null;
}

export interface PerfVitals {
  ttfbMs: RatedMetric;
  fcpMs: RatedMetric;
  lcpMs: RatedMetric;
  cls: RatedMetric;
}

export interface LcpSubparts {
  ttfbMs: number;
  resourceLoadDelayMs: number;
  resourceLoadDurationMs: number;
  elementRenderDelayMs: number;
}

export interface LcpAttribution {
  element: {
    tag: string;
    selector: string;
    url: string | null;
    size: number;
  };
  subparts: LcpSubparts;
}

export interface NavigationBreakdown {
  redirectMs: number;
  dnsMs: number;
  tcpMs: number;
  tlsMs: number;
  ttfbMs: number;
  downloadMs: number;
  domInteractiveMs: number;
  domContentLoadedMs: number;
  loadMs: number;
}

export interface LongTaskItem {
  startTimeMs: number;
  durationMs: number;
  blockingMs: number;
  sourceUrl: string | null;
}

export interface MainThreadSummary {
  longTaskCount: number;
  totalBlockingTimeMs: number;
  maxTaskMs: number;
  topLongTasks: LongTaskItem[];
}

export interface ResourceTypeBucket {
  count: number;
  transferBytes: number;
  decodedBytes: number;
}

export interface PartyBucket {
  count: number;
  transferBytes: number;
  totalDurationMs: number;
}

export interface ThirdPartyDomainEntry {
  domain: string;
  count: number;
  transferBytes: number;
  totalDurationMs: number;
}

export interface ResourceItem {
  url: string;
  type: PerfResourceCategory;
  party: 'first-party' | 'third-party';
  status: number | null;
  durationMs: number;
  transferBytes: number;
  decodedBytes: number;
  renderBlocking: boolean;
}

export interface ResourcesAnalysis {
  summary: {
    totalRequests: number;
    totalTransferBytes: number;
    totalDecodedBytes: number;
  };
  byType: Partial<Record<PerfResourceCategory, ResourceTypeBucket>>;
  byParty: {
    firstParty: PartyBucket;
    thirdParty: PartyBucket;
    topThirdPartyDomains: ThirdPartyDomainEntry[];
  };
  renderBlocking: ResourceItem[];
  slowest: ResourceItem[];
  largest: ResourceItem[];
}

export interface PerfRunSummary {
  run: number;
  ttfbMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  cls: number | null;
  loadMs: number;
  totalBlockingTimeMs: number;
  totalRequests: number;
  totalTransferBytes: number;
}

export interface PerfReportMeta {
  url: string;
  finalUrl: string;
  status: number | null;
  timestamp: string;
  browser: string;
  preset: PerfPresetName;
  viewport: ViewportData;
  cpuThrottlingRate: number;
  networkThrottling: string | null;
  waitUntil: string;
  settleMs: number;
  coldCache: boolean;
  runs: number;
  diagnosticsEnabled: string[];
}

export type PerfDiagnosticKind = 'coverage' | 'filmstrip' | 'trace';

export interface CoverageFileEntry {
  url: string;
  type: 'js' | 'css';
  totalBytes: number;
  usedBytes: number;
  unusedBytes: number;
  unusedPct: number;
}

export interface CoverageTypeSummary {
  files: number;
  totalBytes: number;
  usedBytes: number;
  unusedBytes: number;
  unusedPct: number;
}

export interface CoverageSummary {
  js: CoverageTypeSummary;
  css: CoverageTypeSummary;
  topUnused: CoverageFileEntry[];
}

export interface FilmstripFrame {
  timestampMs: number;
  path: string;
}

export interface PerfDiagnostics {
  coverage?: CoverageSummary;
  filmstrip?: FilmstripFrame[];
  tracePath?: string;
}

export interface RawJsCoverageEntry {
  url: string;
  source?: string | undefined;
  functions: Array<{
    ranges: Array<{
      startOffset: number;
      endOffset: number;
      count: number;
    }>;
  }>;
}

export interface RawCssCoverageEntry {
  url: string;
  text?: string | undefined;
  ranges: Array<{
    start: number;
    end: number;
  }>;
}

export interface PerfReport {
  meta: PerfReportMeta;
  vitals: PerfVitals;
  lcpAttribution: LcpAttribution | null;
  navigation: NavigationBreakdown;
  mainThread: MainThreadSummary;
  resources: ResourcesAnalysis;
  diagnostics?: PerfDiagnostics;
  runs?: PerfRunSummary[];
}

/** 瀏覽器端採集到的單次原始資料 */
export interface RawNavigationEntry {
  redirectStart: number;
  redirectEnd: number;
  domainLookupStart: number;
  domainLookupEnd: number;
  connectStart: number;
  connectEnd: number;
  secureConnectionStart: number;
  requestStart: number;
  responseStart: number;
  responseEnd: number;
  domInteractive: number;
  domContentLoadedEventEnd: number;
  loadEventEnd: number;
}

export interface RawResourceEntry {
  name: string;
  initiatorType: string;
  startTime: number;
  responseEnd: number;
  duration: number;
  transferSize: number;
  decodedBodySize: number;
  responseStatus?: number;
  renderBlockingStatus?: string;
}

export interface RawLcpEntry {
  startTime: number;
  size: number;
  url: string | null;
  tag: string;
  selector: string;
}

export interface RawLongTaskEntry {
  startTime: number;
  duration: number;
  sourceUrl: string | null;
}

export interface RawPerfCapture {
  finalUrl: string;
  status: number | null;
  navigation: RawNavigationEntry | null;
  fcpMs: number | null;
  lcp: RawLcpEntry | null;
  cls: number;
  longTasks: RawLongTaskEntry[];
  resources: RawResourceEntry[];
}

export interface ProcessedPerfRun {
  finalUrl: string;
  status: number | null;
  vitals: PerfVitals;
  lcpAttribution: LcpAttribution | null;
  navigation: NavigationBreakdown;
  mainThread: MainThreadSummary;
  resources: ResourcesAnalysis;
}

function roundMs(value: number): number {
  return Math.round(Math.max(0, value) * 10) / 10;
}

function roundCls(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

export function rateMetric(
  value: number | null,
  goodThreshold: number,
  poorThreshold: number,
): PerfRating | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value <= goodThreshold) return 'good';
  if (value <= poorThreshold) return 'needs-improvement';
  return 'poor';
}

export function rateVitals(input: {
  ttfbMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  cls: number | null;
}): PerfVitals {
  const ttfbVal = input.ttfbMs !== null ? roundMs(input.ttfbMs) : null;
  const fcpVal = input.fcpMs !== null ? roundMs(input.fcpMs) : null;
  const lcpVal = input.lcpMs !== null ? roundMs(input.lcpMs) : null;
  const clsVal = input.cls !== null ? roundCls(input.cls) : null;

  return {
    ttfbMs: { value: ttfbVal, rating: rateMetric(ttfbVal, 800, 1800) },
    fcpMs: { value: fcpVal, rating: rateMetric(fcpVal, 1800, 3000) },
    lcpMs: { value: lcpVal, rating: rateMetric(lcpVal, 2500, 4000) },
    cls: { value: clsVal, rating: rateMetric(clsVal, 0.1, 0.25) },
  };
}

const COMPOUND_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'com.tw',
  'org.tw',
  'net.tw',
  'edu.tw',
  'gov.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'com.au',
  'net.au',
  'org.au',
  'com.cn',
  'net.cn',
  'org.cn',
  'com.hk',
  'com.sg',
  'co.kr',
  'com.br',
]);

function isIpOrLocalhost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(':')) return true;
  return false;
}

export function getRegistrableDomain(hostname: string): string {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host || isIpOrLocalhost(host)) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  if (COMPOUND_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function isFirstPartyUrl(pageUrl: string, resourceUrl: string): boolean {
  try {
    const pageHost = new URL(pageUrl).hostname;
    const resHost = new URL(resourceUrl).hostname;
    return getRegistrableDomain(pageHost) === getRegistrableDomain(resHost);
  } catch {
    return true;
  }
}

export function normalizeResourceType(initiatorType: string, url: string): PerfResourceCategory {
  const init = initiatorType.toLowerCase();
  if (init === 'script') return 'script';
  if (init === 'css') return 'stylesheet';
  if (init === 'img' || init === 'image') return 'img';
  if (init === 'fetch' || init === 'xmlhttprequest') return 'fetch-xhr';
  if (init === 'video' || init === 'audio') return 'media';

  let pathname = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }

  if (/\.(woff2?|ttf|otf|eot)(\?|$)/.test(pathname)) return 'font';
  if (/\.(css)(\?|$)/.test(pathname)) return 'stylesheet';
  if (/\.(m?js|cjs)(\?|$)/.test(pathname)) return 'script';
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico)(\?|$)/.test(pathname)) return 'img';
  if (/\.(mp4|webm|ogg|mp3|wav|m3u8)(\?|$)/.test(pathname)) return 'media';
  if (init === 'link') return 'stylesheet';
  return 'other';
}

export function computeNavigationBreakdown(nav: RawNavigationEntry | null): NavigationBreakdown {
  if (!nav) {
    return {
      redirectMs: 0,
      dnsMs: 0,
      tcpMs: 0,
      tlsMs: 0,
      ttfbMs: 0,
      downloadMs: 0,
      domInteractiveMs: 0,
      domContentLoadedMs: 0,
      loadMs: 0,
    };
  }
  const tlsMs =
    nav.secureConnectionStart > 0 && nav.connectEnd > nav.secureConnectionStart
      ? nav.connectEnd - nav.secureConnectionStart
      : 0;
  return {
    redirectMs: roundMs(nav.redirectEnd - nav.redirectStart),
    dnsMs: roundMs(nav.domainLookupEnd - nav.domainLookupStart),
    tcpMs: roundMs(nav.connectEnd - nav.connectStart),
    tlsMs: roundMs(tlsMs),
    ttfbMs: roundMs(nav.responseStart),
    downloadMs: roundMs(nav.responseEnd - nav.responseStart),
    domInteractiveMs: roundMs(nav.domInteractive),
    domContentLoadedMs: roundMs(nav.domContentLoadedEventEnd),
    loadMs: roundMs(nav.loadEventEnd),
  };
}

export function computeLcpAttribution(
  lcp: RawLcpEntry | null,
  ttfbMs: number,
  resources: RawResourceEntry[],
): LcpAttribution | null {
  if (!lcp) return null;

  const lcpTime = Math.max(0, lcp.startTime);
  const safeTtfb = Math.max(0, Math.min(ttfbMs, lcpTime));

  let resourceLoadDelayMs = 0;
  let resourceLoadDurationMs = 0;
  let elementRenderDelayMs = Math.max(0, lcpTime - safeTtfb);

  if (lcp.url) {
    const matched = resources.find((r) => r.name === lcp.url);
    if (matched) {
      const resStart = Math.max(safeTtfb, matched.startTime);
      const resEnd = Math.min(lcpTime, Math.max(resStart, matched.responseEnd));
      resourceLoadDelayMs = Math.max(0, resStart - safeTtfb);
      resourceLoadDurationMs = Math.max(0, resEnd - resStart);
      elementRenderDelayMs = Math.max(0, lcpTime - resEnd);
    }
  }

  return {
    element: {
      tag: lcp.tag,
      selector: lcp.selector,
      url: lcp.url,
      size: lcp.size,
    },
    subparts: {
      ttfbMs: roundMs(safeTtfb),
      resourceLoadDelayMs: roundMs(resourceLoadDelayMs),
      resourceLoadDurationMs: roundMs(resourceLoadDurationMs),
      elementRenderDelayMs: roundMs(elementRenderDelayMs),
    },
  };
}

export function processPerfCapture(capture: RawPerfCapture, topN: number = 10): ProcessedPerfRun {
  const navigation = computeNavigationBreakdown(capture.navigation);
  const ttfbMs = capture.navigation ? navigation.ttfbMs : null;

  const vitals = rateVitals({
    ttfbMs,
    fcpMs: capture.fcpMs,
    lcpMs: capture.lcp ? capture.lcp.startTime : null,
    cls: capture.cls,
  });

  const lcpAttribution = computeLcpAttribution(
    capture.lcp,
    navigation.ttfbMs,
    capture.resources,
  );

  // Main thread / Long Tasks
  const longTaskItems: LongTaskItem[] = capture.longTasks
    .filter((t) => t.duration > 50)
    .map((t) => ({
      startTimeMs: roundMs(t.startTime),
      durationMs: roundMs(t.duration),
      blockingMs: roundMs(Math.max(0, t.duration - 50)),
      sourceUrl: t.sourceUrl,
    }));

  const totalBlockingTimeMs = roundMs(
    longTaskItems.reduce((sum, item) => sum + item.blockingMs, 0),
  );
  const maxTaskMs = longTaskItems.reduce((max, item) => Math.max(max, item.durationMs), 0);
  const topLongTasks = [...longTaskItems]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, topN);

  const mainThread: MainThreadSummary = {
    longTaskCount: longTaskItems.length,
    totalBlockingTimeMs,
    maxTaskMs: roundMs(maxTaskMs),
    topLongTasks,
  };

  // Resources analysis
  const byType: Partial<Record<PerfResourceCategory, ResourceTypeBucket>> = {};
  const firstParty: PartyBucket = { count: 0, transferBytes: 0, totalDurationMs: 0 };
  const thirdParty: PartyBucket = { count: 0, transferBytes: 0, totalDurationMs: 0 };
  const thirdPartyMap = new Map<string, ThirdPartyDomainEntry>();

  let totalTransferBytes = 0;
  let totalDecodedBytes = 0;

  const items: ResourceItem[] = capture.resources.map((res) => {
    const type = normalizeResourceType(res.initiatorType, res.name);
    const first = isFirstPartyUrl(capture.finalUrl, res.name);
    const party = first ? 'first-party' : 'third-party';
    const transferBytes = Math.max(0, Math.round(res.transferSize));
    const decodedBytes = Math.max(0, Math.round(res.decodedBodySize));
    const durationMs = roundMs(res.duration);
    const renderBlocking = res.renderBlockingStatus === 'blocking';

    totalTransferBytes += transferBytes;
    totalDecodedBytes += decodedBytes;

    const bucket = byType[type] ?? { count: 0, transferBytes: 0, decodedBytes: 0 };
    bucket.count += 1;
    bucket.transferBytes += transferBytes;
    bucket.decodedBytes += decodedBytes;
    byType[type] = bucket;

    if (first) {
      firstParty.count += 1;
      firstParty.transferBytes += transferBytes;
      firstParty.totalDurationMs = roundMs(firstParty.totalDurationMs + durationMs);
    } else {
      thirdParty.count += 1;
      thirdParty.transferBytes += transferBytes;
      thirdParty.totalDurationMs = roundMs(thirdParty.totalDurationMs + durationMs);
      let domain = 'unknown';
      try {
        domain = new URL(res.name).hostname;
      } catch {
        domain = 'unknown';
      }
      const existing = thirdPartyMap.get(domain) ?? {
        domain,
        count: 0,
        transferBytes: 0,
        totalDurationMs: 0,
      };
      existing.count += 1;
      existing.transferBytes += transferBytes;
      existing.totalDurationMs = roundMs(existing.totalDurationMs + durationMs);
      thirdPartyMap.set(domain, existing);
    }

    return {
      url: res.name,
      type,
      party,
      status: typeof res.responseStatus === 'number' && res.responseStatus > 0 ? res.responseStatus : null,
      durationMs,
      transferBytes,
      decodedBytes,
      renderBlocking,
    };
  });

  const topThirdPartyDomains = [...thirdPartyMap.values()]
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs || b.transferBytes - a.transferBytes)
    .slice(0, topN);

  const renderBlocking = items
    .filter((item) => item.renderBlocking)
    .sort((a, b) => b.durationMs - a.durationMs);

  const slowest = [...items]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, topN);

  const largest = [...items]
    .sort((a, b) => b.transferBytes - a.transferBytes || b.decodedBytes - a.decodedBytes)
    .slice(0, topN);

  return {
    finalUrl: capture.finalUrl,
    status: capture.status,
    vitals,
    lcpAttribution,
    navigation,
    mainThread,
    resources: {
      summary: {
        totalRequests: items.length,
        totalTransferBytes,
        totalDecodedBytes,
      },
      byType,
      byParty: {
        firstParty,
        thirdParty,
        topThirdPartyDomains,
      },
      renderBlocking,
      slowest,
      largest,
    },
  };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function medianNullable(values: Array<number | null>): number | null {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length === 0) return null;
  return median(valid);
}

export function aggregatePerfRuns(
  runs: ProcessedPerfRun[],
  metaBase: Omit<PerfReportMeta, 'finalUrl' | 'status' | 'runs'>,
  diagnostics?: PerfDiagnostics,
): PerfReport {
  if (runs.length === 0) {
    throw new Error('至少需要一次效能採集結果才能彙總報告');
  }

  const hasDiagnostics =
    diagnostics !== undefined &&
    (diagnostics.coverage !== undefined ||
      diagnostics.filmstrip !== undefined ||
      diagnostics.tracePath !== undefined);

  if (runs.length === 1) {
    const only = runs[0]!;
    const singleReport: PerfReport = {
      meta: {
        ...metaBase,
        finalUrl: only.finalUrl,
        status: only.status,
        runs: 1,
      },
      vitals: only.vitals,
      lcpAttribution: only.lcpAttribution,
      navigation: only.navigation,
      mainThread: only.mainThread,
      resources: only.resources,
    };
    if (hasDiagnostics && diagnostics) {
      singleReport.diagnostics = diagnostics;
    }
    return singleReport;
  }

  const medianTtfb = medianNullable(runs.map((r) => r.vitals.ttfbMs.value));
  const medianFcp = medianNullable(runs.map((r) => r.vitals.fcpMs.value));
  const medianLcp = medianNullable(runs.map((r) => r.vitals.lcpMs.value));
  const medianCls = medianNullable(runs.map((r) => r.vitals.cls.value));

  const vitals = rateVitals({
    ttfbMs: medianTtfb,
    fcpMs: medianFcp,
    lcpMs: medianLcp,
    cls: medianCls,
  });

  const navigation: NavigationBreakdown = {
    redirectMs: roundMs(median(runs.map((r) => r.navigation.redirectMs))),
    dnsMs: roundMs(median(runs.map((r) => r.navigation.dnsMs))),
    tcpMs: roundMs(median(runs.map((r) => r.navigation.tcpMs))),
    tlsMs: roundMs(median(runs.map((r) => r.navigation.tlsMs))),
    ttfbMs: roundMs(median(runs.map((r) => r.navigation.ttfbMs))),
    downloadMs: roundMs(median(runs.map((r) => r.navigation.downloadMs))),
    domInteractiveMs: roundMs(median(runs.map((r) => r.navigation.domInteractiveMs))),
    domContentLoadedMs: roundMs(median(runs.map((r) => r.navigation.domContentLoadedMs))),
    loadMs: roundMs(median(runs.map((r) => r.navigation.loadMs))),
  };

  // 挑選最接近中位數 LCP（若無 LCP 則以 Load）的代表性樣本，以保持清單內部一致性
  let representative = runs[0]!;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const run of runs) {
    const target = medianLcp !== null ? run.vitals.lcpMs.value : run.navigation.loadMs;
    const baseline = medianLcp !== null ? medianLcp : navigation.loadMs;
    if (target === null) continue;
    const diff = Math.abs(target - baseline);
    if (diff < bestDiff) {
      bestDiff = diff;
      representative = run;
    }
  }

  const mainThread: MainThreadSummary = {
    longTaskCount: Math.round(median(runs.map((r) => r.mainThread.longTaskCount))),
    totalBlockingTimeMs: roundMs(median(runs.map((r) => r.mainThread.totalBlockingTimeMs))),
    maxTaskMs: roundMs(median(runs.map((r) => r.mainThread.maxTaskMs))),
    topLongTasks: representative.mainThread.topLongTasks,
  };

  const resources: ResourcesAnalysis = {
    ...representative.resources,
    summary: {
      totalRequests: Math.round(median(runs.map((r) => r.resources.summary.totalRequests))),
      totalTransferBytes: Math.round(median(runs.map((r) => r.resources.summary.totalTransferBytes))),
      totalDecodedBytes: Math.round(median(runs.map((r) => r.resources.summary.totalDecodedBytes))),
    },
  };

  const runSummaries: PerfRunSummary[] = runs.map((r, index) => ({
    run: index + 1,
    ttfbMs: r.vitals.ttfbMs.value,
    fcpMs: r.vitals.fcpMs.value,
    lcpMs: r.vitals.lcpMs.value,
    cls: r.vitals.cls.value,
    loadMs: r.navigation.loadMs,
    totalBlockingTimeMs: r.mainThread.totalBlockingTimeMs,
    totalRequests: r.resources.summary.totalRequests,
    totalTransferBytes: r.resources.summary.totalTransferBytes,
  }));

  const report: PerfReport = {
    meta: {
      ...metaBase,
      finalUrl: representative.finalUrl,
      status: representative.status,
      runs: runs.length,
    },
    vitals,
    lcpAttribution: representative.lcpAttribution,
    navigation,
    mainThread,
    resources,
    runs: runSummaries,
  };
  if (hasDiagnostics && diagnostics) {
    report.diagnostics = diagnostics;
  }
  return report;
}

export function mergeCoverageRanges(
  ranges: Array<{ start: number; end: number }>,
  maxEnd: number,
): Array<{ start: number; end: number }> {
  const valid = ranges
    .map((r) => ({
      start: Math.max(0, Math.min(r.start, maxEnd)),
      end: Math.max(0, Math.min(r.end, maxEnd)),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return [];
  const merged: Array<{ start: number; end: number }> = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const curr = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (curr.start <= last.end) {
      last.end = Math.max(last.end, curr.end);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function roundPct(unusedBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.round((unusedBytes / totalBytes) * 1000) / 10;
}

function summarizeCoverageType(files: CoverageFileEntry[]): CoverageTypeSummary {
  const totalBytes = files.reduce((sum, f) => sum + f.totalBytes, 0);
  const usedBytes = files.reduce((sum, f) => sum + f.usedBytes, 0);
  const unusedBytes = Math.max(0, totalBytes - usedBytes);
  return {
    files: files.length,
    totalBytes,
    usedBytes,
    unusedBytes,
    unusedPct: roundPct(unusedBytes, totalBytes),
  };
}

export function computeCoverageSummary(
  jsEntries: RawJsCoverageEntry[],
  cssEntries: RawCssCoverageEntry[],
  topN: number = 10,
): CoverageSummary {
  const jsFiles: CoverageFileEntry[] = [];
  for (const entry of jsEntries) {
    if (!entry.url || !entry.source || entry.source.length === 0) continue;
    const totalBytes = Buffer.byteLength(entry.source, 'utf8');
    // V8 覆蓋率在有 count=0 的子區間時代表未執行片段；
    // 這裡使用精確的「最內層區間覆寫」計算每個字元的執行狀態（依起始位址升序、長度降序套用）
    const allRanges: Array<{ start: number; end: number; count: number }> = [];
    for (const fn of entry.functions) {
      for (const r of fn.ranges) {
        if (r.endOffset > r.startOffset) {
          allRanges.push({
            start: Math.max(0, r.startOffset),
            end: Math.min(entry.source.length, r.endOffset),
            count: r.count,
          });
        }
      }
    }

    // V8 覆蓋率採巢狀區間：依區間由大到小依序覆寫（內層子區間覆蓋外層），以原生 TypedArray.fill 高速精確計算
    const bySpanDesc = allRanges.sort((a, b) => b.end - b.start - (a.end - a.start));
    const executed = new Uint8Array(entry.source.length);
    for (const r of bySpanDesc) {
      executed.fill(r.count > 0 ? 1 : 0, r.start, r.end);
    }

    let usedChars = 0;
    for (let i = 0; i < executed.length; i += 1) {
      if (executed[i] === 1) usedChars += 1;
    }

    const usedBytes = Math.min(
      totalBytes,
      Math.round((usedChars / entry.source.length) * totalBytes),
    );
    const unusedBytes = Math.max(0, totalBytes - usedBytes);
    jsFiles.push({
      url: entry.url,
      type: 'js',
      totalBytes,
      usedBytes,
      unusedBytes,
      unusedPct: roundPct(unusedBytes, totalBytes),
    });
  }

  const cssFiles: CoverageFileEntry[] = [];
  for (const entry of cssEntries) {
    if (!entry.url || !entry.text || entry.text.length === 0) continue;
    const totalBytes = Buffer.byteLength(entry.text, 'utf8');
    const merged = mergeCoverageRanges(entry.ranges, entry.text.length);
    const usedChars = merged.reduce((sum, r) => sum + (r.end - r.start), 0);
    const usedBytes = Math.min(
      totalBytes,
      Math.round((usedChars / entry.text.length) * totalBytes),
    );
    const unusedBytes = Math.max(0, totalBytes - usedBytes);
    cssFiles.push({
      url: entry.url,
      type: 'css',
      totalBytes,
      usedBytes,
      unusedBytes,
      unusedPct: roundPct(unusedBytes, totalBytes),
    });
  }

  const topUnused = [...jsFiles, ...cssFiles]
    .filter((f) => f.unusedBytes > 0)
    .sort((a, b) => b.unusedBytes - a.unusedBytes || b.unusedPct - a.unusedPct)
    .slice(0, topN);

  return {
    js: summarizeCoverageType(jsFiles),
    css: summarizeCoverageType(cssFiles),
    topUnused,
  };
}

/**
 * 從 screencast 影格中挑選最多 maxFrames 張代表性關鍵影格（必定包含首張與末張）。
 */
export function sampleFilmstripFrames<T extends { timestampMs: number }>(
  frames: T[],
  maxFrames: number = 8,
): T[] {
  if (frames.length <= maxFrames) return [...frames];
  if (maxFrames <= 1) return [frames[frames.length - 1]!];

  const result: T[] = [];
  const step = (frames.length - 1) / (maxFrames - 1);
  const picked = new Set<number>();
  for (let i = 0; i < maxFrames; i += 1) {
    const idx = Math.min(frames.length - 1, Math.round(i * step));
    if (!picked.has(idx)) {
      picked.add(idx);
      result.push(frames[idx]!);
    }
  }
  return result;
}
