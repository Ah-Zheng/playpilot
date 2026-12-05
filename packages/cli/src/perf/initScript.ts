/**
 * 注入頁面的初始化腳本（透過 context.addInitScript 執行）：
 * 在文件載入前即註冊 PerformanceObserver，收集 FCP、LCP、CLS（Session Window）與 Long Tasks / LoAF。
 *
 * 注意：此腳本以純字串注入瀏覽器環境執行，不依賴外部打包工具或 Node 模組。
 */
export const PERF_INIT_SCRIPT = `(() => {
  if (window.__playpilotPerfInstalled) return;
  window.__playpilotPerfInstalled = true;

  const state = {
    fcpMs: null,
    lcp: null,
    clsShifts: [],
    longTasks: [],
    hasLoaf: false,
    observers: [],
  };

  function buildSelector(el) {
    if (!el || !el.tagName) return '';
    const tag = String(el.tagName).toLowerCase();
    if (el.id) return tag + '#' + el.id;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.')
      : '';
    return cls ? tag + '.' + cls : tag;
  }

  function recordLcp(entry) {
    const el = entry.element;
    const tag = el && el.tagName ? String(el.tagName).toLowerCase() : 'unknown';
    state.lcp = {
      startTime: entry.startTime || 0,
      size: entry.size || 0,
      url: entry.url && entry.url.length > 0 ? entry.url : null,
      tag,
      selector: buildSelector(el) || tag,
    };
  }

  function recordPaint(entry) {
    if (entry.name === 'first-contentful-paint' && state.fcpMs === null) {
      state.fcpMs = entry.startTime;
    }
  }

  function recordCls(entry) {
    if (!entry.hadRecentInput && typeof entry.value === 'number' && entry.value > 0) {
      state.clsShifts.push({ startTime: entry.startTime || 0, value: entry.value });
    }
  }

  function recordLoaf(entry) {
    if (typeof entry.duration === 'number' && entry.duration > 50) {
      let sourceUrl = null;
      if (Array.isArray(entry.scripts) && entry.scripts.length > 0) {
        const sorted = [...entry.scripts].sort((a, b) => (b.duration || 0) - (a.duration || 0));
        const top = sorted[0];
        if (top && typeof top.sourceURL === 'string' && top.sourceURL.length > 0) {
          sourceUrl = top.sourceURL;
        }
      }
      state.longTasks.push({
        startTime: entry.startTime || 0,
        duration: entry.duration,
        sourceUrl,
      });
    }
  }

  function recordLongTask(entry) {
    if (state.hasLoaf) return;
    if (typeof entry.duration === 'number' && entry.duration > 50) {
      let sourceUrl = null;
      if (Array.isArray(entry.attribution) && entry.attribution.length > 0) {
        const attr = entry.attribution[0];
        if (attr && typeof attr.containerSrc === 'string' && attr.containerSrc.length > 0) {
          sourceUrl = attr.containerSrc;
        }
      }
      state.longTasks.push({
        startTime: entry.startTime || 0,
        duration: entry.duration,
        sourceUrl,
      });
    }
  }

  function observe(type, handler) {
    try {
      const supported = PerformanceObserver.supportedEntryTypes || [];
      if (!supported.includes(type)) return false;
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          handler(entry);
        }
      });
      obs.observe({ type, buffered: true });
      state.observers.push({ obs, handler });
      return true;
    } catch {
      return false;
    }
  }

  observe('largest-contentful-paint', recordLcp);
  observe('paint', recordPaint);
  observe('layout-shift', recordCls);
  if (observe('long-animation-frame', recordLoaf)) {
    state.hasLoaf = true;
  } else {
    observe('longtask', recordLongTask);
  }

  function computeClsSessionWindow(shifts) {
    if (shifts.length === 0) return 0;
    const sorted = [...shifts].sort((a, b) => a.startTime - b.startTime);
    let maxSession = 0;
    let sessionValue = 0;
    let firstTs = 0;
    let prevTs = 0;

    for (const s of sorted) {
      if (
        sessionValue > 0 &&
        s.startTime - prevTs <= 1000 &&
        s.startTime - firstTs <= 5000
      ) {
        sessionValue += s.value;
      } else {
        sessionValue = s.value;
        firstTs = s.startTime;
      }
      prevTs = s.startTime;
      if (sessionValue > maxSession) {
        maxSession = sessionValue;
      }
    }
    return maxSession;
  }

  window.__playpilotCollectPerf = () => {
    for (const item of state.observers) {
      try {
        const pending = item.obs.takeRecords();
        for (const entry of pending) {
          item.handler(entry);
        }
      } catch {
        // 忽略瀏覽器不支援 takeRecords 的情況
      }
    }

    if (state.fcpMs === null) {
      const paints = performance.getEntriesByType('paint');
      for (const p of paints) {
        if (p.name === 'first-contentful-paint') {
          state.fcpMs = p.startTime;
          break;
        }
      }
    }

    const navRaw = performance.getEntriesByType('navigation')[0];
    const navigation = navRaw
      ? {
          redirectStart: navRaw.redirectStart || 0,
          redirectEnd: navRaw.redirectEnd || 0,
          domainLookupStart: navRaw.domainLookupStart || 0,
          domainLookupEnd: navRaw.domainLookupEnd || 0,
          connectStart: navRaw.connectStart || 0,
          connectEnd: navRaw.connectEnd || 0,
          secureConnectionStart: navRaw.secureConnectionStart || 0,
          requestStart: navRaw.requestStart || 0,
          responseStart: navRaw.responseStart || 0,
          responseEnd: navRaw.responseEnd || 0,
          domInteractive: navRaw.domInteractive || 0,
          domContentLoadedEventEnd: navRaw.domContentLoadedEventEnd || 0,
          loadEventEnd: navRaw.loadEventEnd || 0,
        }
      : null;

    const resources = performance.getEntriesByType('resource').map((r) => ({
      name: r.name || '',
      initiatorType: r.initiatorType || 'other',
      startTime: r.startTime || 0,
      responseEnd: r.responseEnd || 0,
      duration: r.duration || 0,
      transferSize: typeof r.transferSize === 'number' ? r.transferSize : 0,
      decodedBodySize: typeof r.decodedBodySize === 'number' ? r.decodedBodySize : 0,
      responseStatus: typeof r.responseStatus === 'number' ? r.responseStatus : undefined,
      renderBlockingStatus:
        typeof r.renderBlockingStatus === 'string' ? r.renderBlockingStatus : undefined,
    }));

    return {
      fcpMs: state.fcpMs,
      lcp: state.lcp,
      cls: computeClsSessionWindow(state.clsShifts),
      longTasks: state.longTasks,
      navigation,
      resources,
    };
  };
})();`;
