import { describe, expect, it } from 'vitest';
import { formatSnapshotText, scopeToSelector } from '../packages/cli/src/daemon/snapshot.js';
import {
  firstLine,
  formatConsoleLines,
  formatGa4JsonEntries,
  formatNetworkLines,
  formatNetworkTimelineLines,
  parseLimit,
  shortenUrl,
  takeLast,
  truncateText,
} from '../packages/cli/src/format.js';
import type { ConsoleEntry, Ga4EventEntry, NetworkEntry, SnapshotData } from '../packages/cli/src/protocol.js';

const ts = '2026-01-01T00:00:00.000Z';

function consoleEntry(text: string, level: ConsoleEntry['level'] = 'error'): ConsoleEntry {
  return { timestamp: ts, level, text };
}

function netEntry(url: string, status?: number): NetworkEntry {
  const entry: NetworkEntry = { timestamp: ts, method: 'GET', url, resourceType: 'fetch', failed: status === undefined };
  if (status !== undefined) entry.status = status;
  else entry.failureText = 'net::ERR_FAILED';
  return entry;
}

describe('基礎截斷工具', () => {
  it('truncateText 超過長度時以 … 結尾且總長不超過上限', () => {
    expect(truncateText('abcdef', 10)).toBe('abcdef');
    expect(truncateText('abcdef', 4)).toBe('abc…');
  });

  it('firstLine 去除 stack trace', () => {
    expect(firstLine('TypeError: boom\n    at foo (a.js:1:1)')).toBe('TypeError: boom');
  });

  it('shortenUrl 移除 query 與 hash，data: URL 不處理 ?', () => {
    expect(shortenUrl('https://example.test/api/x?token=abc#h', 100)).toBe('https://example.test/api/x?…');
    expect(shortenUrl('/path#section', 100)).toBe('/path?…');
    expect(shortenUrl('data:text/html,a?b', 100)).toBe('data:text/html,a?b');
    expect(shortenUrl(`https://example.test/${'a'.repeat(200)}`, 30)).toHaveLength(30);
  });

  it('parseLimit 接受 0 與正整數，拒絕非法值', () => {
    expect(parseLimit(undefined, 20)).toBe(20);
    expect(parseLimit('0', 20)).toBe(0);
    expect(parseLimit('5', 20)).toBe(5);
    expect(() => parseLimit('', 20)).toThrow(/--limit/);
    expect(() => parseLimit('   ', 20)).toThrow(/--limit/);
    expect(() => parseLimit('1.5', 20)).toThrow(/--limit/);
    expect(() => parseLimit('-1', 20)).toThrow(/--limit/);
    expect(() => parseLimit('abc', 20)).toThrow(/--limit/);
  });

  it('takeLast 取最後 N 筆，0 表示全部', () => {
    expect(takeLast([1, 2, 3], 2)).toEqual([2, 3]);
    expect(takeLast([1, 2, 3], 0)).toEqual([1, 2, 3]);
  });
});

describe('formatConsoleLines', () => {
  it('合併重複訊息並只保留第一行', () => {
    const lines = formatConsoleLines(
      [consoleEntry('boom\n  at a.js:1'), consoleEntry('other', 'warn'), consoleEntry('boom\n  at b.js:2')],
      { limit: 20, full: false },
    );
    expect(lines).toEqual(['[WARN] other', '[ERROR] boom (×2)']);
  });

  it('超過上限時只列最近幾組並提示省略數量', () => {
    const entries = Array.from({ length: 5 }, (_, i) => consoleEntry(`err-${i}`));
    const lines = formatConsoleLines(entries, { limit: 2, full: false });
    expect(lines[0]).toMatch(/3 組/);
    expect(lines.slice(1)).toEqual(['[ERROR] err-3', '[ERROR] err-4']);
  });

  it('--full 保留完整內容且不合併', () => {
    const lines = formatConsoleLines([consoleEntry('boom\nstack'), consoleEntry('boom\nstack')], {
      limit: 0,
      full: true,
    });
    expect(lines).toEqual(['[ERROR] boom\nstack', '[ERROR] boom\nstack']);
  });
});

describe('formatNetworkLines', () => {
  it('縮短 URL 並合併相同狀態與路徑的請求', () => {
    const lines = formatNetworkLines(
      [
        netEntry('https://example.test/api/a?x=1', 500),
        netEntry('https://example.test/api/a?x=2', 500),
        netEntry('https://example.test/api/b'),
      ],
      { limit: 20, full: false },
    );
    expect(lines).toEqual([
      '[500] GET https://example.test/api/a?… (×2)',
      '[FAILED(net::ERR_FAILED)] GET https://example.test/api/b',
    ]);
  });

  it('超過上限時省略較早請求並提示數量', () => {
    const entries = Array.from({ length: 4 }, (_, i) => netEntry(`https://example.test/api/${i}`, 500));
    const lines = formatNetworkLines(entries, { limit: 2, full: false });
    expect(lines[0]).toMatch(/2 組/);
    expect(lines.slice(1)).toEqual([
      '[500] GET https://example.test/api/2',
      '[500] GET https://example.test/api/3',
    ]);
  });

  it('--full 保留完整 URL 且不合併重複項', () => {
    const lines = formatNetworkLines(
      [
        netEntry('https://example.test/api/a?x=1', 500),
        netEntry('https://example.test/api/a?x=1', 500),
      ],
      { limit: 0, full: true },
    );
    expect(lines).toEqual([
      '[500] GET https://example.test/api/a?x=1',
      '[500] GET https://example.test/api/a?x=1',
    ]);
  });
});

describe('formatNetworkTimelineLines', () => {
  it('依 action 分段、不合併重複請求並顯示耗時', () => {
    const entries: NetworkEntry[] = [
      {
        ...netEntry('https://api.example.test/cart?v=1', 200),
        durationMs: 82,
        action: 'open https://shop.example.test/cart',
      },
      {
        ...netEntry('https://api.example.test/coupon', 200),
        method: 'POST',
        durationMs: 140,
        action: '套用優惠券',
      },
      {
        ...netEntry('https://api.example.test/cart?v=2', 200),
        durationMs: 65,
        action: '套用優惠券',
      },
      {
        ...netEntry('https://api.example.test/ping', 200),
      },
    ];

    const lines = formatNetworkTimelineLines(entries, { limit: 0, full: false });
    expect(lines).toEqual([
      '# open https://shop.example.test/cart',
      '  [200] GET https://api.example.test/cart?… (82ms)',
      '',
      '# 套用優惠券',
      '  [200] POST https://api.example.test/coupon (140ms)',
      '  [200] GET https://api.example.test/cart?… (65ms)',
      '',
      '# (未標記)',
      '  [200] GET https://api.example.test/ping',
    ]);

    const fullLimited = formatNetworkTimelineLines(entries, { limit: 2, full: true });
    expect(fullLimited[0]).toMatch(/2 筆/);
    expect(fullLimited).toContain('  [200] GET https://api.example.test/cart?v=2 (65ms)');
  });
});

describe('formatSnapshotText', () => {
  const base: SnapshotData = {
    url: 'https://example.test/',
    title: 'T',
    interactiveOnly: true,
    viewportOnly: true,
    scope: '#main',
    total: 3,
    elements: [
      { ref: '@e1', role: 'link', name: 'x'.repeat(80), tag: 'a', interactive: true, href: '/p?utm=1' },
    ],
  };

  it('截斷名稱與 href，並提示未列出的元素數量', () => {
    const text = formatSnapshotText(base);
    expect(text).toContain('元素數量: 1/3 (僅可互動元素、僅視窗內、範圍 #main)');
    expect(text).toContain(`"${'x'.repeat(49)}…"`);
    expect(text).toContain('href=/p?…');
    expect(text).toMatch(/另有 2 個元素未列出/);
  });

  it('full 模式保留完整名稱與 href', () => {
    const text = formatSnapshotText(base, { full: true });
    expect(text).toContain(`"${'x'.repeat(80)}"`);
    expect(text).toContain('href=/p?utm=1');
  });

  it('scopeToSelector 將 @eN 轉為內部屬性 selector', () => {
    expect(scopeToSelector('@e12')).toBe('[data-playpilot-ref="e12"]');
    expect(scopeToSelector(' #main ')).toBe('#main');
  });
});

describe('formatGa4JsonEntries', () => {
  const sample: Ga4EventEntry[] = [
    {
      timestamp: ts,
      url: 'https://www.google-analytics.com/g/collect?v=2&tid=G-TEST&en=deposit&ep.amount=100',
      measurementId: 'G-TEST',
      eventName: 'deposit',
      pageLocation: 'https://example.test/deposit',
      params: { amount: '100' },
    },
  ];

  it('預設省略冗長的原始 url 欄位以節省 Token', () => {
    const compact = formatGa4JsonEntries(sample, false);
    expect(compact).toEqual([
      {
        timestamp: ts,
        measurementId: 'G-TEST',
        eventName: 'deposit',
        pageLocation: 'https://example.test/deposit',
        params: { amount: '100' },
      },
    ]);
    expect('url' in compact[0]!).toBe(false);
  });

  it('full 模式保留完整 url 欄位', () => {
    const full = formatGa4JsonEntries(sample, true);
    expect(full).toEqual(sample);
  });
});
