import type { BrowserContext, Page } from 'playwright';
import { extractQueueEventName, type EventCollector } from './collector.js';
import { validateQueueName } from './paths.js';
import type { QueueEventEntry, QueuePushMessage } from './types.js';

/**
 * 注入於瀏覽器頁面端，攔截指定全域陣列（如 dataLayer）的 push 呼叫並透過 binding 回傳。
 * 此函式會被序列化送到瀏覽器端執行，內部不可引用外部閉包變數。
 */
export function installQueueHookInPage(queueName: string): void {
  const win = window as unknown as Record<string, unknown>;
  const hooked = (win['__playpilotHookedQueues'] as Record<string, boolean> | undefined) ?? {};
  win['__playpilotHookedQueues'] = hooked;
  if (hooked[queueName]) {
    return;
  }
  hooked[queueName] = true;

  const safeClone = (value: unknown, depth = 0, seen?: WeakSet<object>): unknown => {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string' || t === 'number' || t === 'boolean') return value;
    if (t === 'bigint') return value.toString();
    if (t === 'function' || t === 'symbol') return `[${t}]`;
    if (depth > 6) return '[MaxDepth]';
    if (typeof Element !== 'undefined' && value instanceof Element) {
      return `[Element:${value.tagName.toLowerCase()}]`;
    }
    const tracker = seen ?? new WeakSet<object>();
    if (typeof value === 'object') {
      if (tracker.has(value)) return '[Circular]';
      tracker.add(value);
      if (Array.isArray(value)) {
        return value.map((item) => safeClone(item, depth + 1, tracker));
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = safeClone(v, depth + 1, tracker);
      }
      return out;
    }
    return String(value);
  };

  const emit = (item: unknown): void => {
    const binding = win['__playpilotQueuePush'];
    if (typeof binding === 'function') {
      try {
        (binding as (msg: QueuePushMessage) => void)({
          queue: queueName,
          url: window.location.href,
          payload: safeClone(item),
        });
      } catch {
        // 忽略瀏覽器關閉或導離瞬間的 binding 錯誤
      }
    }
  };

  const instrumentArray = (arr: unknown[]): void => {
    const tagged = arr as unknown[] & { __ppWrapped?: boolean };
    if (tagged.__ppWrapped) return;
    Object.defineProperty(tagged, '__ppWrapped', { value: true, enumerable: false });

    for (const existing of arr) {
      emit(existing);
    }

    let currentPush: (...items: unknown[]) => number = Array.prototype.push;
    let pushDepth = 0;
    const wrapPush = (fn: (...items: unknown[]) => number) => {
      return function (this: unknown[], ...items: unknown[]): number {
        const isOutermost = pushDepth === 0;
        pushDepth += 1;
        try {
          const res = fn.apply(this, items);
          if (isOutermost) {
            for (const item of items) {
              emit(item);
            }
          }
          return res;
        } finally {
          pushDepth -= 1;
        }
      };
    };

    let wrappedPush = wrapPush(currentPush);
    Object.defineProperty(arr, 'push', {
      configurable: true,
      enumerable: false,
      get: () => wrappedPush,
      set: (next: unknown) => {
        if (typeof next === 'function') {
          currentPush = next as (...items: unknown[]) => number;
          wrappedPush = wrapPush(currentPush);
        }
      },
    });
  };

  let currentValue = win[queueName];
  if (Array.isArray(currentValue)) {
    instrumentArray(currentValue);
  }

  Object.defineProperty(win, queueName, {
    configurable: true,
    enumerable: true,
    get: () => currentValue,
    set: (next: unknown) => {
      currentValue = next;
      if (Array.isArray(next)) {
        instrumentArray(next);
      }
    },
  });
}

export async function attachQueueBinding(
  context: BrowserContext,
  collector: EventCollector,
): Promise<void> {
  await context.exposeBinding('__playpilotQueuePush', (_source, msg: QueuePushMessage) => {
    const eventName = extractQueueEventName(msg.payload);
    const entry: QueueEventEntry = {
      timestamp: new Date().toISOString(),
      queue: msg.queue,
      url: msg.url,
      payload: msg.payload,
    };
    if (eventName !== undefined) {
      entry.eventName = eventName;
    }
    collector.pushQueueEvent(entry);
  });
}

export async function watchQueuesOnContext(
  context: BrowserContext,
  page: Page | null,
  watchedQueues: Set<string>,
  names: string[],
): Promise<string[]> {
  for (const raw of names) {
    const name = validateQueueName(raw.trim());
    if (!watchedQueues.has(name)) {
      watchedQueues.add(name);
      await context.addInitScript(installQueueHookInPage, name);
      if (page && !page.isClosed()) {
        await page.evaluate(installQueueHookInPage, name).catch(() => {});
      }
    }
  }
  return Array.from(watchedQueues);
}
