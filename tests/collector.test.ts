import { describe, expect, it } from 'vitest';
import {
  EventCollector,
  extractQueueEventName,
  parseGa4CollectRequest,
} from '../packages/shared/src/collector.js';
import { shouldInterceptNavigation } from '../packages/shared/src/paths.js';

describe('EventCollector', () => {
  it('filters console entries by level and supports clear', () => {
    const collector = new EventCollector();
    collector.pushConsole({ timestamp: '2026-01-01T00:00:00.000Z', level: 'log', text: 'hello' });
    collector.pushConsole({ timestamp: '2026-01-01T00:00:01.000Z', level: 'warn', text: 'careful' });
    collector.pushConsole({ timestamp: '2026-01-01T00:00:02.000Z', level: 'error', text: 'boom' });
    collector.pushConsole({ timestamp: '2026-01-01T00:00:03.000Z', level: 'pageerror', text: 'uncaught' });

    expect(collector.getConsole('all')).toHaveLength(4);
    expect(collector.getConsole('warn')).toHaveLength(3);
    expect(collector.getConsole('error')).toHaveLength(2);
    expect(collector.getCounts()).toEqual({
      consoleErrors: 2,
      consoleWarnings: 1,
      networkErrors: 0,
    });

    const cleared = collector.getConsole('error', true);
    expect(cleared).toHaveLength(2);
    expect(collector.getConsole('all')).toHaveLength(0);
  });

  it('filters failed network entries and counts them', () => {
    const collector = new EventCollector();
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'GET',
      url: 'https://example.test/ok',
      status: 200,
      statusText: 'OK',
      resourceType: 'fetch',
      failed: false,
    });
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:01.000Z',
      method: 'POST',
      url: 'https://example.test/api',
      status: 500,
      statusText: 'Internal Server Error',
      resourceType: 'fetch',
      failed: true,
    });

    expect(collector.getNetwork(false)).toHaveLength(2);
    expect(collector.getNetwork(true)).toHaveLength(1);
    expect(collector.getCounts().networkErrors).toBe(1);
  });

  it('extracts queue event names and filters queue/GA4 entries', () => {
    expect(extractQueueEventName({ event: 'click_cta', id: 1 })).toBe('click_cta');
    expect(extractQueueEventName(['event', 'purchase', { value: 100 }])).toBe('purchase');
    expect(extractQueueEventName({ foo: 'bar' })).toBeUndefined();

    const collector = new EventCollector();
    collector.pushQueueEvent({
      timestamp: '2026-01-01T00:00:00.000Z',
      queue: 'demoQueue',
      url: 'https://example.test/',
      eventName: 'page_view',
      payload: { event: 'page_view' },
    });
    collector.pushQueueEvent({
      timestamp: '2026-01-01T00:00:01.000Z',
      queue: 'otherQueue',
      url: 'https://example.test/',
      eventName: 'click_cta',
      payload: { event: 'click_cta' },
    });

    expect(collector.getQueueEvents({ queue: 'demoQueue' })).toHaveLength(1);
    expect(collector.getQueueEvents({ eventName: 'click_cta' })).toHaveLength(1);
    expect(collector.getQueueEvents({ clear: true })).toHaveLength(2);
    expect(collector.getQueueEvents()).toHaveLength(0);
  });

  it('parses single and batched GA4 /g/collect requests', () => {
    expect(parseGa4CollectRequest('https://example.test/api/items')).toEqual([]);

    const single = parseGa4CollectRequest(
      'https://analytics.example.test/g/collect?v=2&tid=G-DEMO123&dl=https%3A%2F%2Fshop.test%2Fp1&en=view_item&ep.currency=TWD&epn.value=1200',
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({
      measurementId: 'G-DEMO123',
      eventName: 'view_item',
      pageLocation: 'https://shop.test/p1',
      params: { currency: 'TWD', value: 1200 },
    });

    const batched = parseGa4CollectRequest(
      'https://analytics.example.test/g/collect?v=2&tid=G-DEMO123&dl=https%3A%2F%2Fshop.test%2Fcart',
      'en=add_to_cart&ep.item_id=sku1&epn.qty=2\nen=begin_checkout&ep.currency=TWD&epn.value=500',
    );
    expect(batched).toHaveLength(2);
    expect(batched[0]).toMatchObject({
      measurementId: 'G-DEMO123',
      eventName: 'add_to_cart',
      params: { item_id: 'sku1', qty: 2 },
    });
    expect(batched[1]).toMatchObject({
      measurementId: 'G-DEMO123',
      eventName: 'begin_checkout',
      params: { currency: 'TWD', value: 500 },
    });
  });

  it('evaluates navigation intercept rules and filters intercepted entries', () => {
    expect(shouldInterceptNavigation('off', 'https://a.test/p1', 'https://b.test/p2')).toBe(false);
    expect(shouldInterceptNavigation('all', 'https://a.test/p1', 'https://a.test/p2')).toBe(true);
    expect(shouldInterceptNavigation('external', 'https://a.test/p1', 'https://a.test/p2')).toBe(false);
    expect(shouldInterceptNavigation('external', 'https://a.test/p1', 'https://b.test/p2')).toBe(true);
    expect(shouldInterceptNavigation('/checkout', 'https://a.test/p1', 'https://a.test/checkout?id=1')).toBe(true);
    expect(shouldInterceptNavigation('/^https:\\/\\/pay\\.example\\.test/', 'https://a.test/', 'https://pay.example.test/go')).toBe(true);
    expect(shouldInterceptNavigation('/[unclosed-regex/', 'https://a.test/', 'https://a.test/x')).toBe(false);

    const collector = new EventCollector();
    collector.pushInterceptedNav({
      timestamp: '2026-01-01T00:00:00.000Z',
      kind: 'navigation',
      fromUrl: 'https://a.test/',
      targetUrl: 'https://a.test/checkout',
      blocked: true,
    });
    collector.pushInterceptedNav({
      timestamp: '2026-01-01T00:00:01.000Z',
      kind: 'popup',
      fromUrl: 'https://a.test/',
      targetUrl: 'https://b.test/promo',
      blocked: true,
    });

    expect(collector.getInterceptedNavs({ kind: 'navigation' })).toHaveLength(1);
    expect(collector.getInterceptedNavs({ kind: 'popup' })).toHaveLength(1);
    expect(collector.getInterceptedNavs({ clear: true })).toHaveLength(2);
    expect(collector.getInterceptedNavs()).toHaveLength(0);
  });

  it('keeps API requests separate from static resource capacity limit', () => {
    const collector = new EventCollector();
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:00.100Z',
      startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 100,
      method: 'POST',
      url: 'https://shop.test/api/orders',
      status: 201,
      resourceType: 'fetch',
      failed: false,
      action: 'click @e1',
    });

    for (let i = 0; i < 600; i += 1) {
      collector.pushNetwork({
        timestamp: `2026-01-01T00:01:00.${String(i % 1000).padStart(3, '0')}Z`,
        method: 'GET',
        url: `https://shop.test/assets/img-${i}.png`,
        status: 200,
        resourceType: 'image',
        failed: false,
      });
    }

    const apiEntries = collector.getNetwork({ apiOnly: true });
    expect(apiEntries).toHaveLength(1);
    expect(apiEntries[0]?.url).toBe('https://shop.test/api/orders');
    expect(collector.getNetwork()).toHaveLength(501);
  });

  it('filters API network entries by apiOnly, firstParty, ignore and sorts timeline by startedAt', () => {
    const collector = new EventCollector();
    // 模擬先發起但較晚完成的請求
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:02.000Z',
      startedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      method: 'GET',
      url: 'https://shop.test/api/second-fast',
      status: 200,
      resourceType: 'xhr',
      failed: false,
      pageUrl: 'https://shop.test/cart',
      action: '套用優惠券',
    });
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:03.000Z',
      startedAt: '2026-01-01T00:00:00.500Z',
      durationMs: 2500,
      method: 'POST',
      url: 'https://shop.test/api/first-slow',
      status: 200,
      resourceType: 'fetch',
      failed: false,
      pageUrl: 'https://shop.test/cart',
      action: 'open https://shop.test/cart',
    });
    // CORS preflight OPTIONS 應被 apiOnly 排除
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:00.400Z',
      method: 'OPTIONS',
      url: 'https://shop.test/api/first-slow',
      status: 204,
      resourceType: 'fetch',
      failed: false,
      pageUrl: 'https://shop.test/cart',
    });
    // 第三方與被 ignore 的請求
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:01.200Z',
      startedAt: '2026-01-01T00:00:01.100Z',
      method: 'POST',
      url: 'https://sentry.external.test/api/envelope',
      status: 200,
      resourceType: 'fetch',
      failed: false,
      pageUrl: 'https://shop.test/cart',
    });
    collector.pushNetwork({
      timestamp: '2026-01-01T00:00:01.300Z',
      startedAt: '2026-01-01T00:00:01.200Z',
      method: 'GET',
      url: 'https://shop.test/api/heartbeat',
      status: 200,
      resourceType: 'fetch',
      failed: false,
      pageUrl: 'https://shop.test/cart',
    });

    const timeline = collector.getNetwork({
      apiOnly: true,
      firstParty: true,
      pageOrigin: 'https://shop.test',
      ignore: ['/heartbeat/'],
      timeline: true,
    });
    expect(timeline.map((e) => e.url)).toEqual([
      'https://shop.test/api/first-slow',
      'https://shop.test/api/second-fast',
    ]);

    expect(() => collector.getNetwork({ ignore: ['/[invalid/'] })).toThrow(/--ignore/);
  });

  it('tracks auto action and manual mark precedence', () => {
    const collector = new EventCollector();
    expect(collector.getAction()).toBeUndefined();
    collector.setAction('click @e1');
    expect(collector.getAction()).toBe('click @e1');
    collector.setMark('結帳流程');
    expect(collector.getAction()).toBe('結帳流程');
    // 手動標記生效期間，自動動作不覆蓋
    collector.setAction('click @e2');
    expect(collector.getAction()).toBe('結帳流程');
    // 清除手動標記後，恢復最新自動動作
    collector.setMark(undefined);
    expect(collector.getAction()).toBe('click @e2');
  });
});
