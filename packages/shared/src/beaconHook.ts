import type { BrowserContext, Page } from 'playwright';
import type { EventCollector } from './collector.js';
import type { BeaconTransport, InpageBeaconMessage } from './types.js';

/** 頁面端回報 GA4 送出動作的 binding 名稱 */
export const INPAGE_BEACON_BINDING = '__playpilotBeacon';

/** 頁面端暫存待回報 GA4 請求的 sessionStorage key */
export const INPAGE_BEACON_STORAGE_KEY = '__playpilot_ga4_pending__';

const MAX_BEACON_URL_LENGTH = 16 * 1024;
const MAX_BEACON_BODY_BYTES = 64 * 1024;
const MAX_BEACON_ID_LENGTH = 64;
const BEACON_TRANSPORTS: ReadonlySet<string> = new Set<BeaconTransport>(['beacon', 'fetch', 'xhr', 'image']);

/**
 * 注入於瀏覽器頁面端，在「發出當下」攔截 sendBeacon、fetch、XHR 與 Image.src 送往 GA4 /g/collect 的請求。
 *
 * 實測（Chromium，Playwright 1.65）：頁面卸載（pagehide）時發出的 sendBeacon / fetch(keepalive)
 * 伺服器確實收到，但 page／context 的 request 事件、context.route 與頁面 CDP Network 全都看不到；
 * 此時 binding、console 等所有頁面→Node 管道也已失效。因此每筆請求會：
 * 1. 立即透過 binding 回報（一般情況可用）
 * 2. 同步寫入 sessionStorage；下一個同源文件載入時再補送一次（涵蓋同源整頁跳轉）
 * Node 端以 id 去重。已知限制：跨網域整頁跳轉時暫存無法取回，卸載當下送出的事件無法觀測。
 *
 * 此函式會被序列化送到瀏覽器端執行，內部不可引用外部閉包變數。
 */
export function installBeaconHookInPage(config: { binding: string; storageKey: string }): void {
  const win = window as unknown as Record<string, unknown>;
  if (win['__playpilotBeaconHooked']) {
    return;
  }
  Object.defineProperty(win, '__playpilotBeaconHooked', { value: true, enumerable: false });

  const MAX_PENDING = 50;
  const MAX_PENDING_CHARS = 256 * 1024;

  const callBinding = (msg: unknown): void => {
    const binding = win[config.binding];
    if (typeof binding !== 'function') return;
    try {
      (binding as (m: unknown) => void)(msg);
    } catch {
      // 忽略頁面卸載瞬間的 binding 錯誤
    }
  };

  const readPending = (): unknown[] => {
    try {
      const raw = window.sessionStorage.getItem(config.storageKey);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const writePending = (list: unknown[]): void => {
    try {
      let trimmed = list.slice(-MAX_PENDING);
      let text = JSON.stringify(trimmed);
      while (text.length > MAX_PENDING_CHARS && trimmed.length > 0) {
        trimmed = trimmed.slice(1);
        text = JSON.stringify(trimmed);
      }
      if (trimmed.length === 0) {
        window.sessionStorage.removeItem(config.storageKey);
      } else {
        window.sessionStorage.setItem(config.storageKey, text);
      }
    } catch {
      // sessionStorage 不可用（例如 sandbox iframe、隱私模式配額）時略過暫存
    }
  };

  // 先補送上一個同源文件卸載前暫存的請求，再開始攔截
  const pending = readPending();
  if (pending.length > 0) {
    writePending([]);
    for (const msg of pending) {
      callBinding(msg);
    }
  }

  const resolveUrl = (raw: unknown): string | null => {
    try {
      let text: string;
      if (typeof raw === 'string') {
        text = raw;
      } else if (raw instanceof URL) {
        text = raw.href;
      } else if (typeof Request !== 'undefined' && raw instanceof Request) {
        text = raw.url;
      } else {
        text = String(raw);
      }
      return new URL(text, window.location.href).href;
    } catch {
      return null;
    }
  };

  const isCollectUrl = (url: string): boolean => {
    try {
      const pathname = new URL(url).pathname;
      return pathname === '/g/collect' || pathname.endsWith('/g/collect');
    } catch {
      return false;
    }
  };

  /** 同步取得 body 文字；Blob 無法同步讀取，回傳 null（僅保留 URL） */
  const bodyToText = (body: unknown): string | null => {
    if (body === null || body === undefined) return null;
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      return new TextDecoder().decode(body as ArrayBuffer);
    }
    return null;
  };

  let seq = 0;
  const emit = (transport: string, rawUrl: unknown, body: unknown): void => {
    try {
      const url = resolveUrl(rawUrl);
      if (url === null || !isCollectUrl(url)) return;
      seq += 1;
      const msg = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${seq}`,
        transport,
        url,
        body: bodyToText(body),
        pageUrl: window.location.href,
      };
      const list = readPending();
      list.push(msg);
      writePending(list);
      callBinding(msg);
    } catch {
      // 攔截邏輯不得影響頁面原本的送出行為
    }
  };

  const nav = navigator as Navigator & { sendBeacon?: Navigator['sendBeacon'] };
  if (typeof nav.sendBeacon === 'function') {
    const origBeacon = nav.sendBeacon;
    nav.sendBeacon = function (this: Navigator, url: string | URL, data?: BodyInit | null): boolean {
      emit('beacon', url, data);
      return origBeacon.call(this, url, data);
    };
  }

  if (typeof win['fetch'] === 'function') {
    const origFetch = win['fetch'] as typeof fetch;
    win['fetch'] = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      emit('fetch', input, init?.body);
      return origFetch.call(this, input, init);
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    const xhrUrls = new WeakMap<XMLHttpRequest, unknown>();
    const origOpen = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: unknown[]) => void;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]): void {
      xhrUrls.set(this, args[1]);
      origOpen.apply(this, args);
    } as XMLHttpRequest['open'];
    XMLHttpRequest.prototype.send = function (
      this: XMLHttpRequest,
      body?: Document | XMLHttpRequestBodyInit | null,
    ): void {
      if (xhrUrls.has(this)) {
        emit('xhr', xhrUrls.get(this), body);
      }
      origSend.call(this, body);
    };
  }

  if (typeof HTMLImageElement !== 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
    const origSet = desc?.set;
    if (desc && origSet && desc.configurable) {
      Object.defineProperty(HTMLImageElement.prototype, 'src', {
        ...desc,
        set(this: HTMLImageElement, value: string) {
          emit('image', value, null);
          origSet.call(this, value);
        },
      });
    }
  }
}

/** 驗證並清洗來自不受信任頁面的 beacon 訊息（結構、協定、長度上限） */
export function parseSafeBeaconMessage(raw: unknown): InpageBeaconMessage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const { id, transport, url, body, pageUrl } = record;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_BEACON_ID_LENGTH) return null;
  if (typeof transport !== 'string' || !BEACON_TRANSPORTS.has(transport)) return null;
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_BEACON_URL_LENGTH) return null;
  if (body !== null && body !== undefined && typeof body !== 'string') return null;
  if (typeof body === 'string' && Buffer.byteLength(body, 'utf8') > MAX_BEACON_BODY_BYTES) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const msg: InpageBeaconMessage = {
    id,
    transport: transport as BeaconTransport,
    url,
    body: typeof body === 'string' ? body : null,
  };
  if (typeof pageUrl === 'string') {
    msg.pageUrl = pageUrl.slice(0, MAX_BEACON_URL_LENGTH);
  }
  return msg;
}

/**
 * 在 BrowserContext 掛載頁面內 GA4 攔截：曝露 binding 並注入 init script（含所有 frame 與後續導覽）。
 * 若提供 page，同步注入目前已載入的頁面。
 */
export async function attachBeaconCapture(
  context: BrowserContext,
  collector: EventCollector,
  page?: Page | null,
): Promise<void> {
  await context.exposeBinding(INPAGE_BEACON_BINDING, (_source, raw: unknown) => {
    const msg = parseSafeBeaconMessage(raw);
    if (!msg) return;
    collector.ingestGa4Hit({
      url: msg.url,
      body: msg.body,
      source: 'inpage',
      transport: msg.transport,
      id: msg.id,
    });
  });
  const config = { binding: INPAGE_BEACON_BINDING, storageKey: INPAGE_BEACON_STORAGE_KEY };
  await context.addInitScript(installBeaconHookInPage, config);
  if (page && !page.isClosed()) {
    await page.evaluate(installBeaconHookInPage, config).catch(() => {});
  }
}
