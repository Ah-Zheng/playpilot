import { describe, expect, it } from 'vitest';
import { EventCollector } from '../src/daemon/collector.js';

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
});
