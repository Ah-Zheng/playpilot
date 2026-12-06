import type { BrowserContext, Page } from 'playwright';
import { extractQueueEventName, type EventCollector } from './collector.js';
import { validateQueueName } from './paths.js';
import type { QueueEventEntry, QueuePushMessage } from './types.js';

const MAX_QUEUE_PAYLOAD_BYTES = 256 * 1024;
const MAX_QUEUE_URL_LENGTH = 4096;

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
      // 使用無原型物件避免 __proto__ 屬性觸發原型鏈污染
      const out = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === '__proto__') continue;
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

/**
 * 驗證並清洗來自瀏覽器頁面 binding 的訊息，防止不受信任頁面傳入非法結構、未監聽佇列或巨型 payload。
 */
export function parseSafeQueuePushMessage(
  raw: unknown,
  watchedQueues?: ReadonlySet<string>,
  maxBytes: number = MAX_QUEUE_PAYLOAD_BYTES,
): QueuePushMessage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record['queue'] !== 'string' || typeof record['url'] !== 'string') {
    return null;
  }

  let queue: string;
  try {
    queue = validateQueueName(record['queue']);
  } catch {
    return null;
  }

  if (watchedQueues && !watchedQueues.has(queue)) {
    return null;
  }

  let serializedPayload: string;
  try {
    serializedPayload = JSON.stringify(record['payload'] ?? null);
  } catch {
    return null;
  }

  if (Buffer.byteLength(serializedPayload, 'utf8') > maxBytes) {
    return null;
  }

  return {
    queue,
    url: record['url'].slice(0, MAX_QUEUE_URL_LENGTH),
    payload: record['payload'],
  };
}

export async function attachQueueBinding(
  context: BrowserContext,
  collector: EventCollector,
  watchedQueues?: ReadonlySet<string>,
): Promise<void> {
  await context.exposeBinding('__playpilotQueuePush', (_source, rawMsg: unknown) => {
    const msg = parseSafeQueuePushMessage(rawMsg, watchedQueues);
    if (!msg) return;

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
