import type { Page } from 'playwright';
import {
  matchesUrlPattern,
  type AssertResult,
  type AssertSpec,
  type InterceptedKind,
} from '../protocol.js';
import type { EventCollector } from './collector.js';
import { resolveLocator } from './snapshot.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function matchesPartial(actual: unknown, expected: unknown): boolean {
  if (
    typeof expected === 'string' &&
    expected.length >= 2 &&
    expected.startsWith('/') &&
    expected.endsWith('/')
  ) {
    if (actual === null || actual === undefined) return false;
    const regex = new RegExp(expected.slice(1, -1));
    return regex.test(String(actual));
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) return false;
    return expected.every((item, idx) => matchesPartial(actual[idx], item));
  }

  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) return false;
    return Object.entries(expected).every(([key, expVal]) =>
      matchesPartial(actual[key], expVal),
    );
  }

  return Object.is(actual, expected);
}

function checkCountExpectation(
  matchedCount: number,
  count?: number,
  minCount?: number,
): { ok: boolean; expectedDesc: string } {
  if (count !== undefined) {
    return {
      ok: matchedCount === count,
      expectedDesc: `剛好 ${count} 筆`,
    };
  }
  const min = minCount ?? 1;
  return {
    ok: matchedCount >= min,
    expectedDesc: `至少 ${min} 筆`,
  };
}

function matchesQueuePayload(payload: unknown, match: Record<string, unknown>): boolean {
  if (matchesPartial(payload, match)) {
    return true;
  }
  if (Array.isArray(payload) && isPlainObject(payload[2])) {
    return matchesPartial(payload[2], match);
  }
  return false;
}

export async function runAssertion(
  page: Page,
  collector: EventCollector,
  spec: AssertSpec,
): Promise<AssertResult> {
  switch (spec.type) {
    case 'url': {
      const actualUrl = page.url();
      const ok = matchesUrlPattern(actualUrl, spec.pattern);
      return {
        ok,
        type: 'url',
        message: ok
          ? `URL 符合 "${spec.pattern}"`
          : `URL 不符合預期：預期符合 "${spec.pattern}"，實際為 "${actualUrl}"`,
        expected: spec.pattern,
        actual: actualUrl,
      };
    }

    case 'text': {
      if (spec.target) {
        try {
          const locator = await resolveLocator(page, spec.target);
          const actualText = (await locator.textContent({ timeout: 3_000 })) ?? '';
          const ok = actualText.includes(spec.text);
          return {
            ok,
            type: 'text',
            message: ok
              ? `元素 ${spec.target} 包含文字 "${spec.text}"`
              : `元素 ${spec.target} 未包含文字 "${spec.text}"`,
            expected: spec.text,
            actual: actualText.trim(),
          };
        } catch {
          return {
            ok: false,
            type: 'text',
            message: `找不到元素 ${spec.target}`,
            expected: spec.text,
            actual: null,
          };
        }
      }
      const visible = await page.getByText(spec.text).first().isVisible().catch(() => false);
      return {
        ok: visible,
        type: 'text',
        message: visible
          ? `頁面顯示文字 "${spec.text}"`
          : `頁面未顯示文字 "${spec.text}"`,
        expected: spec.text,
        actual: visible ? spec.text : '(未出現在可見畫面)',
      };
    }

    case 'visible': {
      let visible = false;
      try {
        const locator = await resolveLocator(page, spec.target);
        visible = await locator.isVisible();
      } catch {
        visible = false;
      }
      return {
        ok: visible,
        type: 'visible',
        message: visible
          ? `元素 ${spec.target} 為可見狀態`
          : `元素 ${spec.target} 不可見或不存在`,
        expected: 'visible',
        actual: visible ? 'visible' : 'hidden/missing',
      };
    }

    case 'hidden': {
      let visible = false;
      try {
        const locator = await resolveLocator(page, spec.target);
        visible = await locator.isVisible();
      } catch {
        visible = false;
      }
      const ok = !visible;
      return {
        ok,
        type: 'hidden',
        message: ok
          ? `元素 ${spec.target} 為隱藏或不存在狀態`
          : `元素 ${spec.target} 目前仍為可見狀態`,
        expected: 'hidden',
        actual: visible ? 'visible' : 'hidden/missing',
      };
    }

    case 'value': {
      try {
        const locator = await resolveLocator(page, spec.target);
        const actualValue = await locator.inputValue({ timeout: 3_000 });
        const ok = actualValue === spec.expected;
        return {
          ok,
          type: 'value',
          message: ok
            ? `元素 ${spec.target} 的值為 "${spec.expected}"`
            : `元素 ${spec.target} 的值不符：預期 "${spec.expected}"，實際為 "${actualValue}"`,
          expected: spec.expected,
          actual: actualValue,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          type: 'value',
          message: `無法讀取元素 ${spec.target} 的值: ${msg}`,
          expected: spec.expected,
          actual: null,
        };
      }
    }

    case 'noErrors': {
      const consoleErrors = collector.getConsole('error', false);
      const networkErrors = collector.getNetwork(true, false);
      const ok = consoleErrors.length === 0 && networkErrors.length === 0;
      return {
        ok,
        type: 'noErrors',
        message: ok
          ? '無任何 Console 或 Network 錯誤'
          : `偵測到錯誤：console=${consoleErrors.length}, network=${networkErrors.length}`,
        expected: { consoleErrors: 0, networkErrors: 0 },
        actual: {
          consoleErrors: consoleErrors.length,
          networkErrors: networkErrors.length,
        },
      };
    }

    case 'events': {
      const filterOpts: { queue?: string; eventName?: string } = {};
      if (spec.queue !== undefined) filterOpts.queue = spec.queue;
      if (spec.event !== undefined) filterOpts.eventName = spec.event;
      const candidates = collector.getQueueEvents(filterOpts);
      const matched = spec.match
        ? candidates.filter((entry) => matchesQueuePayload(entry.payload, spec.match!))
        : candidates;
      const { ok, expectedDesc } = checkCountExpectation(
        matched.length,
        spec.count,
        spec.minCount,
      );
      const label = [spec.queue ? `queue=${spec.queue}` : '', spec.event ? `event=${spec.event}` : '']
        .filter(Boolean)
        .join(', ');
      return {
        ok,
        type: 'events',
        message: ok
          ? `全域事件符合預期（${label || '全部'}，共 ${matched.length} 筆）`
          : `全域事件不符合預期（${label || '全部'}）：預期${expectedDesc}，實際 ${matched.length} 筆`,
        expected: {
          queue: spec.queue,
          event: spec.event,
          count: spec.count,
          minCount: spec.minCount ?? (spec.count === undefined ? 1 : undefined),
          match: spec.match,
        },
        actual: {
          matchedCount: matched.length,
          totalCandidates: candidates.length,
          samples: candidates.slice(-3).map((e) => e.payload),
        },
      };
    }

    case 'ga4': {
      const candidates = collector.getGa4Events({ eventName: spec.event });
      const matched = spec.match
        ? candidates.filter((entry) => matchesPartial(entry.params, spec.match!))
        : candidates;
      const { ok, expectedDesc } = checkCountExpectation(
        matched.length,
        spec.count,
        spec.minCount,
      );
      return {
        ok,
        type: 'ga4',
        message: ok
          ? `GA4 事件 "${spec.event}" 符合預期（共 ${matched.length} 筆）`
          : `GA4 事件 "${spec.event}" 不符合預期：預期${expectedDesc}，實際 ${matched.length} 筆`,
        expected: {
          event: spec.event,
          count: spec.count,
          minCount: spec.minCount ?? (spec.count === undefined ? 1 : undefined),
          match: spec.match,
        },
        actual: {
          matchedCount: matched.length,
          totalCandidates: candidates.length,
          samples: candidates.slice(-3).map((e) => ({ eventName: e.eventName, params: e.params })),
        },
      };
    }

    case 'interceptedUrl':
    case 'popupUrl': {
      const kind: InterceptedKind = spec.type === 'interceptedUrl' ? 'navigation' : 'popup';
      const label = kind === 'navigation' ? '跳轉攔截 URL' : '新分頁攔截 URL';
      const entries = collector.getInterceptedNavs({ kind });
      const matched = entries.filter((entry) => matchesUrlPattern(entry.targetUrl, spec.pattern));
      const { ok, expectedDesc } = checkCountExpectation(matched.length, spec.count);
      return {
        ok,
        type: spec.type,
        message: ok
          ? `${label} 符合 "${spec.pattern}"（共 ${matched.length} 筆）`
          : `${label} 不符合 "${spec.pattern}"：預期${expectedDesc}，實際 ${matched.length} 筆`,
        expected: { pattern: spec.pattern, count: spec.count ?? '>=1' },
        actual: entries.map((e) => e.targetUrl),
      };
    }
  }
}
