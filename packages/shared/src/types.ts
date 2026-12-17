export const CLEAR_TARGETS = ['events', 'ga4', 'intercepted', 'console', 'network'] as const;
export type ClearTarget = (typeof CLEAR_TARGETS)[number];

export type ConsoleFilterLevel = 'all' | 'warn' | 'error';

export interface ConsoleEntry {
  timestamp: string;
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'pageerror';
  text: string;
  location?: string;
}

export interface NetworkEntry {
  timestamp: string;
  /** 請求發起時間（ISO 8601） */
  startedAt?: string;
  /** 從發起到回應／失敗的耗時（毫秒） */
  durationMs?: number;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType: string;
  failed: boolean;
  failureText?: string;
  /** 發起請求當下的頁面 URL */
  pageUrl?: string;
  /** 觸發該請求的操作步驟或手動標記 */
  action?: string;
}

export interface NetworkFilterOptions {
  /** 只保留失敗或 HTTP >= 400 的請求 */
  failedOnly?: boolean;
  /** 只保留 fetch / xhr 請求，並排除 CORS OPTIONS preflight */
  apiOnly?: boolean;
  /** 只保留與指定來源同站的請求 */
  firstParty?: boolean;
  /** firstParty 比對基準的頁面 origin（未提供時退回使用 entry.pageUrl 的 origin） */
  pageOrigin?: string;
  /** 只保留 url 符合子字串或 /regex/ 的請求（多個 pattern 符合任一即保留；同時符合 ignore 者仍排除） */
  filter?: string[];
  /** 排除符合子字串或 /regex/ 的請求（比對 url 與 failureText） */
  ignore?: string[];
  /** 依請求發起時間（startedAt）升冪排序，供時間軸／流程圖使用 */
  timeline?: boolean;
  /** 讀取後清空網路請求紀錄 */
  clear?: boolean;
}

export interface ViewportData {
  width: number;
  height: number;
}

export interface QueueEventEntry {
  timestamp: string;
  queue: string;
  url: string;
  eventName?: string;
  payload: unknown;
}

export interface QueuePushMessage {
  queue: string;
  url: string;
  payload: unknown;
}

/** 頁面送出 GA4 請求的方式 */
export type BeaconTransport = 'beacon' | 'fetch' | 'xhr' | 'image';

/**
 * GA4 事件的觀測來源：
 * - network：只在瀏覽器網路層看到（頁面內攔截未命中，例如 Service Worker 送出）
 * - inpage：只在頁面內攔截看到
 * - both：兩邊都看到，最可信
 */
export type Ga4Source = 'network' | 'inpage' | 'both';

export interface Ga4EventEntry {
  timestamp: string;
  url: string;
  measurementId?: string;
  eventName: string;
  pageLocation?: string;
  params: Record<string, string | number>;
  source?: Ga4Source;
  transport?: BeaconTransport;
}

/** 頁面內攔截經 binding 回傳、已驗證的訊息 */
export interface InpageBeaconMessage {
  /** 頁面端產生的唯一 id，用於即時回報與 sessionStorage 補送間去重 */
  id: string;
  transport: BeaconTransport;
  url: string;
  body: string | null;
  pageUrl?: string;
}

export type PopupInterceptMode = 'off' | 'block' | 'allow';

export interface InterceptConfig {
  /** 'off' | 'all' | 'external' 或自訂 URL pattern（子字串或 /regex/） */
  navigation: string;
  popup: PopupInterceptMode;
}

export type InterceptedKind = 'navigation' | 'popup';

export interface InterceptedNavEntry {
  timestamp: string;
  kind: InterceptedKind;
  fromUrl: string;
  targetUrl: string;
  blocked: boolean;
}
