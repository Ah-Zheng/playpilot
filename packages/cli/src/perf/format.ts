import type { PerfReport, PerfResourceCategory, RatedMetric } from '@playpilot/shared';

export interface FormatPerfOptions {
  full?: boolean;
}

const MAX_URL_LENGTH = 88;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatMs(ms: number | null): string {
  if (ms === null) return 'N/A';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s (${ms}ms)`;
  return `${ms}ms`;
}

function formatRated(metric: RatedMetric, unit: 'ms' | 'cls'): string {
  if (metric.value === null) return 'N/A';
  const valStr = unit === 'ms' ? formatMs(metric.value) : String(metric.value);
  return metric.rating ? `${valStr} [${metric.rating}]` : valStr;
}

function shortenUrl(rawUrl: string, full: boolean): string {
  if (full || rawUrl.length <= MAX_URL_LENGTH) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const compact = `${u.origin}${u.pathname}`;
    if (compact.length <= MAX_URL_LENGTH) {
      return u.search ? `${compact}?...` : compact;
    }
    return `${compact.slice(0, MAX_URL_LENGTH - 3)}...`;
  } catch {
    return `${rawUrl.slice(0, MAX_URL_LENGTH - 3)}...`;
  }
}

export function formatPerfText(report: PerfReport, options: FormatPerfOptions = {}): string {
  const full = options.full ?? false;
  const lines: string[] = [];
  const { meta, vitals, lcpAttribution, navigation, mainThread, resources } = report;

  const statusStr = meta.status !== null ? `HTTP ${meta.status}` : 'N/A';
  const throttleStr =
    meta.networkThrottling || meta.cpuThrottlingRate > 1
      ? `${meta.networkThrottling ?? 'unthrottled'} / ${meta.cpuThrottlingRate}x CPU`
      : 'unthrottled';
  const runsLabel = meta.runs > 1 ? `median of ${meta.runs} runs` : '1 run';

  const diagStr =
    meta.diagnosticsEnabled.length > 0 ? `, diagnostics=${meta.diagnosticsEnabled.join('+')}` : '';

  lines.push(`=== 網頁載入效能分析 (${meta.preset}, ${runsLabel}) ===`);
  lines.push(`URL: ${meta.finalUrl} (${statusStr})`);
  lines.push(
    `條件: ${meta.viewport.width}x${meta.viewport.height}, ${throttleStr}, cold-cache, waitUntil=${meta.waitUntil}, settle=${meta.settleMs}ms${diagStr}`,
  );

  lines.push('');
  lines.push('[Core Web Vitals]');
  lines.push(`  TTFB: ${formatRated(vitals.ttfbMs, 'ms')}`);
  lines.push(`  FCP:  ${formatRated(vitals.fcpMs, 'ms')}`);
  lines.push(`  LCP:  ${formatRated(vitals.lcpMs, 'ms')}`);
  lines.push(`  CLS:  ${formatRated(vitals.cls, 'cls')}`);

  if (lcpAttribution) {
    const { element, subparts } = lcpAttribution;
    const total =
      subparts.ttfbMs +
      subparts.resourceLoadDelayMs +
      subparts.resourceLoadDurationMs +
      subparts.elementRenderDelayMs;
    const pct = (part: number): string => (total > 0 ? `${Math.round((part / total) * 100)}%` : '0%');
    lines.push('');
    lines.push('[LCP 歸因]');
    lines.push(`  元素: <${element.tag}> ${element.selector} (size=${element.size})`);
    if (element.url) {
      lines.push(`  資源: ${shortenUrl(element.url, full)}`);
    }
    lines.push(
      `  拆解: TTFB ${subparts.ttfbMs}ms (${pct(subparts.ttfbMs)}) -> 載入延遲 ${subparts.resourceLoadDelayMs}ms (${pct(subparts.resourceLoadDelayMs)}) -> 下載 ${subparts.resourceLoadDurationMs}ms (${pct(subparts.resourceLoadDurationMs)}) -> 渲染延遲 ${subparts.elementRenderDelayMs}ms (${pct(subparts.elementRenderDelayMs)})`,
    );
  }

  lines.push('');
  lines.push('[Navigation 階段]');
  lines.push(
    `  Redirect ${navigation.redirectMs}ms | DNS ${navigation.dnsMs}ms | TCP ${navigation.tcpMs}ms | TLS ${navigation.tlsMs}ms | TTFB ${navigation.ttfbMs}ms | Download ${navigation.downloadMs}ms`,
  );
  lines.push(
    `  DOMInteractive ${navigation.domInteractiveMs}ms | DCL ${navigation.domContentLoadedMs}ms | Load ${navigation.loadMs}ms`,
  );

  lines.push('');
  lines.push('[Main Thread]');
  lines.push(
    `  Long Tasks (>50ms): ${mainThread.longTaskCount} 次 | 總阻塞時間 (TBT 近似): ${mainThread.totalBlockingTimeMs}ms | 最長任務: ${mainThread.maxTaskMs}ms`,
  );
  if (mainThread.topLongTasks.length > 0) {
    for (const task of mainThread.topLongTasks.slice(0, 5)) {
      const src = task.sourceUrl ? ` (${shortenUrl(task.sourceUrl, full)})` : '';
      lines.push(`  - @${task.startTimeMs}ms: ${task.durationMs}ms (blocking ${task.blockingMs}ms)${src}`);
    }
  }

  lines.push('');
  lines.push('[Resources 總覽]');
  lines.push(
    `  總計: ${resources.summary.totalRequests} requests | 傳輸 ${formatBytes(resources.summary.totalTransferBytes)} | 解壓 ${formatBytes(resources.summary.totalDecodedBytes)}`,
  );
  lines.push(
    `  First-party: ${resources.byParty.firstParty.count} req (${formatBytes(resources.byParty.firstParty.transferBytes)}) | Third-party: ${resources.byParty.thirdParty.count} req (${formatBytes(resources.byParty.thirdParty.transferBytes)})`,
  );

  const typeOrder: PerfResourceCategory[] = [
    'script',
    'stylesheet',
    'img',
    'font',
    'fetch-xhr',
    'media',
    'other',
  ];
  const typeParts = typeOrder
    .filter((t) => resources.byType[t])
    .map((t) => {
      const b = resources.byType[t]!;
      return `${t}: ${b.count} (${formatBytes(b.transferBytes)})`;
    });
  if (typeParts.length > 0) {
    lines.push(`  類型: ${typeParts.join(' | ')}`);
  }

  if (resources.renderBlocking.length > 0) {
    lines.push('');
    lines.push(`[Render-Blocking 資源 (${resources.renderBlocking.length})]`);
    for (const item of resources.renderBlocking.slice(0, 10)) {
      lines.push(
        `  - [${item.type}] ${item.durationMs}ms | ${formatBytes(item.transferBytes)} | ${shortenUrl(item.url, full)}`,
      );
    }
  }

  if (resources.slowest.length > 0) {
    lines.push('');
    lines.push(`[最慢請求 Top ${Math.min(5, resources.slowest.length)}]`);
    for (const item of resources.slowest.slice(0, 5)) {
      const partyTag = item.party === 'third-party' ? '3P' : '1P';
      lines.push(
        `  - ${item.durationMs}ms | ${formatBytes(item.transferBytes)} | [${item.type}/${partyTag}] ${shortenUrl(item.url, full)}`,
      );
    }
  }

  if (resources.largest.length > 0) {
    lines.push('');
    lines.push(`[最大資源 Top ${Math.min(5, resources.largest.length)}]`);
    for (const item of resources.largest.slice(0, 5)) {
      const partyTag = item.party === 'third-party' ? '3P' : '1P';
      lines.push(
        `  - ${formatBytes(item.transferBytes)} (raw ${formatBytes(item.decodedBytes)}) | ${item.durationMs}ms | [${item.type}/${partyTag}] ${shortenUrl(item.url, full)}`,
      );
    }
  }

  if (resources.byParty.topThirdPartyDomains.length > 0) {
    lines.push('');
    lines.push(`[第三方網域 Top ${Math.min(5, resources.byParty.topThirdPartyDomains.length)}]`);
    for (const dom of resources.byParty.topThirdPartyDomains.slice(0, 5)) {
      lines.push(
        `  - ${dom.domain}: ${dom.count} req | ${formatBytes(dom.transferBytes)} | 累計耗時 ${dom.totalDurationMs}ms`,
      );
    }
  }

  if (report.diagnostics?.coverage) {
    const { js, css, topUnused } = report.diagnostics.coverage;
    lines.push('');
    lines.push('[Coverage 未使用程式碼]');
    lines.push(
      `  JS:  ${js.files} 檔 | 總計 ${formatBytes(js.totalBytes)} | 未使用 ${formatBytes(js.unusedBytes)} (${js.unusedPct}%)`,
    );
    lines.push(
      `  CSS: ${css.files} 檔 | 總計 ${formatBytes(css.totalBytes)} | 未使用 ${formatBytes(css.unusedBytes)} (${css.unusedPct}%)`,
    );
    for (const item of topUnused.slice(0, 5)) {
      lines.push(
        `  - [${item.type}] 未使用 ${formatBytes(item.unusedBytes)} / ${formatBytes(item.totalBytes)} (${item.unusedPct}%) | ${shortenUrl(item.url, full)}`,
      );
    }
  }

  if (report.diagnostics?.filmstrip && report.diagnostics.filmstrip.length > 0) {
    lines.push('');
    lines.push(`[Filmstrip 關鍵影格 (${report.diagnostics.filmstrip.length})]`);
    for (const frame of report.diagnostics.filmstrip) {
      lines.push(`  - @${frame.timestampMs}ms: ${frame.path}`);
    }
  }

  if (report.diagnostics?.tracePath) {
    lines.push('');
    lines.push('[Chrome Performance Trace]');
    lines.push(`  檔案: ${report.diagnostics.tracePath}`);
  }

  if (report.runs && report.runs.length > 1) {
    lines.push('');
    lines.push('[各次量測明細]');
    for (const r of report.runs) {
      lines.push(
        `  #${r.run}: TTFB=${r.ttfbMs ?? 'N/A'}ms FCP=${r.fcpMs ?? 'N/A'}ms LCP=${r.lcpMs ?? 'N/A'}ms CLS=${r.cls ?? 'N/A'} Load=${r.loadMs}ms TBT=${r.totalBlockingTimeMs}ms`,
      );
    }
  }

  return lines.join('\n');
}
