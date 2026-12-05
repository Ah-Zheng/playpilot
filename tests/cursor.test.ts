import type { Locator, Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { isPointApplicable, MARKER_TAG, trackPointer, withActionMarker, type ActionPoint } from '../packages/cli/src/daemon/cursor.js';

const samplePoint: ActionPoint = {
  x: 100,
  y: 200,
  pageX: 100,
  pageY: 500,
  url: 'https://example.test/page-a',
};

describe('cursor helpers', () => {
  it('isPointApplicable 驗證 null、同 URL 與 URL 變更分支', () => {
    expect(isPointApplicable(null, 'https://example.test/page-a')).toBe(false);
    expect(isPointApplicable(samplePoint, 'https://example.test/page-a')).toBe(true);
    expect(isPointApplicable(samplePoint, 'https://example.test/page-b')).toBe(false);
  });

  it('withActionMarker 在 capture 拋錯時仍會移除對應 markerId 的標記', async () => {
    const calls: Array<{ args: unknown }> = [];
    const page = {
      url: () => samplePoint.url,
      evaluate: vi.fn(async (_fn: unknown, args: unknown) => {
        calls.push({ args });
      }),
    } as unknown as Page;

    await expect(
      withActionMarker(page, samplePoint, async () => {
        throw new Error('screenshot failed');
      }),
    ).rejects.toThrow('screenshot failed');

    expect(calls).toHaveLength(2);
    const drawArgs = calls[0]!.args as { tag: string; markerId: string };
    const removeArgs = calls[1]!.args as { tag: string; markerId: string };
    expect(drawArgs.tag).toBe(MARKER_TAG);
    expect(removeArgs.tag).toBe(MARKER_TAG);
    expect(removeArgs.markerId).toBe(drawArgs.markerId);
  });

  it('withActionMarker 注入失敗時降級回傳 marked: false 並嘗試清理', async () => {
    let callCount = 0;
    const page = {
      url: () => samplePoint.url,
      evaluate: vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) throw new Error('CSP blocked');
      }),
    } as unknown as Page;

    const outcome = await withActionMarker(page, samplePoint, async () => 'ok');
    expect(outcome).toEqual({ result: 'ok', marked: false });
    expect(callCount).toBe(2);
  });

  it('withActionMarker 在 URL 變更後略過注入與清理', async () => {
    const evaluate = vi.fn();
    const page = {
      url: () => 'https://example.test/other',
      evaluate,
    } as unknown as Page;

    const outcome = await withActionMarker(page, samplePoint, async () => 'ok');
    expect(outcome).toEqual({ result: 'ok', marked: false });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('trackPointer 非動畫模式以單次 locator.evaluate 取得座標，不呼叫 scrollIntoViewIfNeeded', async () => {
    const scrollIntoViewIfNeeded = vi.fn();
    const pageEvaluate = vi.fn();
    const locator = {
      scrollIntoViewIfNeeded,
      evaluate: vi.fn(async () => ({ x: 50, y: 60, scrollX: 10, scrollY: 20 })),
    } as unknown as Locator;
    const page = {
      url: () => samplePoint.url,
      evaluate: pageEvaluate,
    } as unknown as Page;

    const pt = await trackPointer(page, locator, 'click', false);
    expect(pt).toEqual({ x: 50, y: 60, pageX: 60, pageY: 80, url: samplePoint.url });
    expect(scrollIntoViewIfNeeded).not.toHaveBeenCalled();
    expect(pageEvaluate).not.toHaveBeenCalled();
  });

  it('trackPointer 取得不到座標或拋錯時降級回傳 null', async () => {
    const locator = {
      scrollIntoViewIfNeeded: vi.fn(async () => {}),
      boundingBox: vi.fn(async () => null),
      evaluate: vi.fn(async () => {
        throw new Error('timeout');
      }),
    } as unknown as Locator;
    const page = { url: () => samplePoint.url } as unknown as Page;

    expect(await trackPointer(page, locator, 'move', false)).toBeNull();
    expect(await trackPointer(page, locator, 'move', true)).toBeNull();
  });
});
