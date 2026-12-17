import type { ConsoleMessage, Page, Request, Response } from 'playwright';
import { matchesUrlPattern } from './paths.js';
import type {
  BeaconTransport,
  ConsoleEntry,
  ConsoleFilterLevel,
  Ga4EventEntry,
  Ga4Source,
  InterceptedKind,
  InterceptedNavEntry,
  NetworkEntry,
  NetworkFilterOptions,
  QueueEventEntry,
} from './types.js';

const MAX_ENTRIES = 500;

/** 判斷是否為 API 請求（fetch / xhr 且非 CORS OPTIONS preflight） */
export function isApiNetworkEntry(entry: Pick<NetworkEntry, 'resourceType' | 'method'>): boolean {
  return (
    (entry.resourceType === 'fetch' || entry.resourceType === 'xhr') &&
    entry.method.toUpperCase() !== 'OPTIONS'
  );
}

/** 驗證並正規化 --ignore / --filter pattern 清單，無效正則表達式時拋出錯誤 */
function normalizePatterns(patterns: string[] | undefined, optionName: '--ignore' | '--filter'): string[] {
  const normalized = (patterns ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  for (const pattern of normalized) {
    if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
      try {
        new RegExp(pattern.slice(1, -1));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`無效的 ${optionName} 正則表達式 "${pattern}": ${msg}`);
      }
    }
  }
  return normalized;
}

/** 取得 URL 的 origin（無法解析或為 'null' 時回傳 null） */
export function extractUrlOrigin(urlStr: string | undefined): string | null {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function extractQueueEventName(payload: unknown): string | undefined {
  if (Array.isArray(payload)) {
    if (payload[0] === 'event' && typeof payload[1] === 'string' && payload[1].length > 0) {
      return payload[1];
    }
    return undefined;
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record['event'] === 'string' && record['event'].length > 0) {
      return record['event'];
    }
  }
  return undefined;
}

function parseParamsGroup(
  searchParams: URLSearchParams,
  baseParams: Record<string, string | number>,
): Record<string, string | number> {
  const params: Record<string, string | number> = { ...baseParams };
  for (const [key, value] of searchParams.entries()) {
    if (key.startsWith('ep.')) {
      params[key.slice(3)] = value;
    } else if (key.startsWith('epn.')) {
      const num = Number(value);
      params[key.slice(4)] = Number.isFinite(num) ? num : value;
    }
  }
  return params;
}

export function parseGa4CollectRequest(
  urlStr: string,
  postData?: string | null,
): Omit<Ga4EventEntry, 'timestamp'>[] {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    return [];
  }

  if (parsedUrl.pathname !== '/g/collect' && !parsedUrl.pathname.endsWith('/g/collect')) {
    return [];
  }

  const baseSearch = parsedUrl.searchParams;
  const baseMeasurementId = baseSearch.get('tid') ?? undefined;
  const basePageLocation = baseSearch.get('dl') ?? undefined;
  const baseEventParams = parseParamsGroup(baseSearch, {});

  const buildEntry = (sp: URLSearchParams): Omit<Ga4EventEntry, 'timestamp'> | null => {
    const eventName = sp.get('en') ?? baseSearch.get('en');
    if (!eventName) return null;
    const measurementId = sp.get('tid') ?? baseMeasurementId;
    const pageLocation = sp.get('dl') ?? basePageLocation;
    const entry: Omit<Ga4EventEntry, 'timestamp'> = {
      url: urlStr,
      eventName,
      params: parseParamsGroup(sp, baseEventParams),
    };
    if (measurementId) {
      entry.measurementId = measurementId;
    }
    if (pageLocation) {
      entry.pageLocation = pageLocation;
    }
    return entry;
  };

  if (postData && postData.trim().length > 0) {
    const entries: Omit<Ga4EventEntry, 'timestamp'>[] = [];
    const lines = postData
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const line of lines) {
      const entry = buildEntry(new URLSearchParams(line));
      if (entry) entries.push(entry);
    }
    if (entries.length > 0) {
      return entries;
    }
  }

  const single = buildEntry(baseSearch);
  return single ? [single] : [];
}

function mapConsoleLevel(type: string): ConsoleEntry['level'] {
  switch (type) {
    case 'error':
      return 'error';
    case 'warning':
      return 'warn';
    case 'info':
      return 'info';
    case 'debug':
      return 'debug';
    default:
      return 'log';
  }
}

/**
 * 同一筆 GA4 請求在網路層與頁面內兩來源間的配對時間窗。
 * 頁面內暫存要等下一個同源文件載入才補送，故時間窗需涵蓋一般操作間隔。
 */
const GA4_HIT_MATCH_WINDOW_MS = 5 * 60_000;
const MAX_SEEN_INPAGE_IDS = 2000;

type Ga4HitSource = Exclude<Ga4Source, 'both'>;

export interface Ga4HitInput {
  url: string;
  body?: string | null;
  source: Ga4HitSource;
  transport?: BeaconTransport;
  timestamp?: string;
  /** 頁面內來源的唯一 id（即時回報與 sessionStorage 補送會重複送達） */
  id?: string;
}

interface PendingGa4Hit {
  source: Ga4HitSource;
  atMs: number;
  matched: boolean;
  body: string | null;
  entries: Ga4EventEntry[];
}

/** 判斷是否為 GA4 /g/collect 請求 URL */
export function isGa4CollectUrl(urlStr: string): boolean {
  try {
    const pathname = new URL(urlStr).pathname;
    return pathname === '/g/collect' || pathname.endsWith('/g/collect');
  } catch {
    return false;
  }
}

/** 將 Playwright resourceType 對應為 GA4 送出方式 */
function resourceTypeToTransport(resourceType: string): BeaconTransport | undefined {
  switch (resourceType) {
    case 'ping':
      return 'beacon';
    case 'fetch':
      return 'fetch';
    case 'xhr':
      return 'xhr';
    case 'image':
      return 'image';
    default:
      return undefined;
  }
}

interface SequencedNetworkEntry {
  seq: number;
  entry: NetworkEntry;
}

interface RequestMeta {
  startedAtMs: number;
  startedAtIso: string;
  pageUrl?: string;
  action?: string;
}

export class EventCollector {
  private consoleEntries: ConsoleEntry[] = [];
  /** API 請求（fetch / xhr，不含 OPTIONS）與其他靜態資源分開計算上限，避免大量資源洗掉 API 紀錄 */
  private apiNetworkEntries: SequencedNetworkEntry[] = [];
  private otherNetworkEntries: SequencedNetworkEntry[] = [];
  private networkSeq = 0;
  private queueEvents: QueueEventEntry[] = [];
  private ga4Events: Ga4EventEntry[] = [];
  /**
   * 等待另一來源配對的 GA4 請求（依 url 分組，逾時窗後清除）。
   * 刻意不隨 clear 清空：清空後才抵達的另一來源副本仍會被配對吸收，不會以重複事件重新出現。
   */
  private readonly pendingGa4Hits = new Map<string, PendingGa4Hit[]>();
  /** 已收錄的頁面內 id（即時回報與 sessionStorage 補送去重） */
  private readonly seenInpageIds = new Set<string>();
  private interceptedNavs: InterceptedNavEntry[] = [];
  private currentAction: string | undefined;
  private manualMark: string | undefined;
  private readonly ignoredFailedRequests = new WeakSet<Request>();
  private readonly requestMeta = new WeakMap<Request, RequestMeta>();

  setAction(label: string | undefined): void {
    const trimmed = label?.trim();
    this.currentAction = trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  setMark(label: string | undefined): void {
    const trimmed = label?.trim();
    this.manualMark = trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  getAction(): string | undefined {
    return this.manualMark ?? this.currentAction;
  }

  markIgnoredFailedRequest(req: Request): void {
    this.ignoredFailedRequests.add(req);
  }

  attach(page: Page): void {
    page.on('console', (msg: ConsoleMessage) => {
      const loc = msg.location();
      const entry: ConsoleEntry = {
        timestamp: new Date().toISOString(),
        level: mapConsoleLevel(msg.type()),
        text: msg.text(),
      };
      if (loc.url) {
        entry.location = `${loc.url}:${loc.lineNumber}`;
      }
      this.pushConsole(entry);
    });

    page.on('pageerror', (err: Error) => {
      this.pushConsole({
        timestamp: new Date().toISOString(),
        level: 'pageerror',
        text: err.message || String(err),
      });
    });

    page.on('request', (req: Request) => {
      const nowMs = Date.now();
      const meta: RequestMeta = {
        startedAtMs: nowMs,
        startedAtIso: new Date(nowMs).toISOString(),
      };
      const currentPageUrl = page.url();
      if (currentPageUrl && currentPageUrl !== 'about:blank') {
        meta.pageUrl = currentPageUrl;
      }
      const activeAction = this.getAction();
      if (activeAction !== undefined) {
        meta.action = activeAction;
      }
      this.requestMeta.set(req, meta);

      if (isGa4CollectUrl(req.url())) {
        const hit: Ga4HitInput = { url: req.url(), body: req.postData(), source: 'network', timestamp: meta.startedAtIso };
        const transport = resourceTypeToTransport(req.resourceType());
        if (transport !== undefined) hit.transport = transport;
        this.ingestGa4Hit(hit);
      }
    });

    page.on('requestfailed', (req: Request) => {
      if (this.ignoredFailedRequests.has(req)) {
        return;
      }
      const nowMs = Date.now();
      const meta = this.requestMeta.get(req);
      const failure = req.failure();
      const entry: NetworkEntry = {
        timestamp: new Date(nowMs).toISOString(),
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
        failed: true,
      };
      if (meta) {
        entry.startedAt = meta.startedAtIso;
        entry.durationMs = Math.max(0, nowMs - meta.startedAtMs);
        if (meta.pageUrl !== undefined) entry.pageUrl = meta.pageUrl;
        if (meta.action !== undefined) entry.action = meta.action;
      }
      if (failure?.errorText) {
        entry.failureText = failure.errorText;
      }
      this.pushNetwork(entry);
    });

    page.on('response', (res: Response) => {
      const nowMs = Date.now();
      const status = res.status();
      const req = res.request();
      const meta = this.requestMeta.get(req);
      const entry: NetworkEntry = {
        timestamp: new Date(nowMs).toISOString(),
        method: req.method(),
        url: res.url(),
        status,
        statusText: res.statusText(),
        resourceType: req.resourceType(),
        failed: status >= 400,
      };
      if (meta) {
        entry.startedAt = meta.startedAtIso;
        entry.durationMs = Math.max(0, nowMs - meta.startedAtMs);
        if (meta.pageUrl !== undefined) entry.pageUrl = meta.pageUrl;
        if (meta.action !== undefined) entry.action = meta.action;
      }
      this.pushNetwork(entry);
    });
  }

  pushConsole(entry: ConsoleEntry): void {
    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > MAX_ENTRIES) {
      this.consoleEntries.shift();
    }
  }

  pushNetwork(entry: NetworkEntry): void {
    const bucket = isApiNetworkEntry(entry) ? this.apiNetworkEntries : this.otherNetworkEntries;
    bucket.push({ seq: this.networkSeq++, entry });
    if (bucket.length > MAX_ENTRIES) {
      bucket.shift();
    }
  }

  pushQueueEvent(entry: QueueEventEntry): void {
    this.queueEvents.push(entry);
    if (this.queueEvents.length > MAX_ENTRIES) {
      this.queueEvents.shift();
    }
  }

  pushGa4Event(entry: Ga4EventEntry): void {
    this.ga4Events.push(entry);
    if (this.ga4Events.length > MAX_ENTRIES) {
      this.ga4Events.shift();
    }
  }

  /**
   * 收錄一筆 GA4 /g/collect 請求（可能含多個批次事件）。
   * - 同一筆請求若已由另一來源（network / inpage）收錄，標記為 source=both，不重複新增。
   * - 若先抵達的來源解析不出事件（例如 Blob body 頁面內讀不到），由後抵達來源的事件補上。
   * 回傳本次新增的事件數。
   */
  ingestGa4Hit(hit: Ga4HitInput): number {
    if (!isGa4CollectUrl(hit.url)) return 0;
    if (hit.id !== undefined) {
      if (this.seenInpageIds.has(hit.id)) return 0;
      this.seenInpageIds.add(hit.id);
      if (this.seenInpageIds.size > MAX_SEEN_INPAGE_IDS) {
        const oldest = this.seenInpageIds.values().next().value;
        if (oldest !== undefined) this.seenInpageIds.delete(oldest);
      }
    }

    const body = hit.body !== undefined && hit.body !== null && hit.body.length > 0 ? hit.body : null;
    const parsed = parseGa4CollectRequest(hit.url, body);
    const nowMs = Date.now();
    const timestamp = hit.timestamp ?? new Date(nowMs).toISOString();
    this.prunePendingGa4Hits(nowMs);

    const pending = this.pendingGa4Hits.get(hit.url) ?? [];
    const counterpart = pending.find(
      (record) =>
        !record.matched &&
        record.source !== hit.source &&
        (record.body === body || record.body === null || body === null),
    );

    if (counterpart) {
      counterpart.matched = true;
      if (counterpart.entries.length > 0) {
        for (const entry of counterpart.entries) {
          entry.source = 'both';
          if (entry.transport === undefined && hit.transport !== undefined) {
            entry.transport = hit.transport;
          }
        }
        return 0;
      }
      // 另一來源沒有可解析的事件（body 讀不到）：由本來源的事件補上
      if (parsed.length === 0) {
        return 0;
      }
      const entries = this.buildGa4Entries(parsed, timestamp, 'both', hit.transport);
      counterpart.entries = entries;
      for (const entry of entries) this.pushGa4Event(entry);
      return entries.length;
    }

    const record: PendingGa4Hit = { source: hit.source, atMs: nowMs, matched: false, body, entries: [] };
    if (parsed.length > 0) {
      record.entries = this.buildGa4Entries(parsed, timestamp, hit.source, hit.transport);
      for (const entry of record.entries) this.pushGa4Event(entry);
    }
    pending.push(record);
    this.pendingGa4Hits.set(hit.url, pending);
    return record.entries.length;
  }

  private buildGa4Entries(
    parsed: Omit<Ga4EventEntry, 'timestamp'>[],
    timestamp: string,
    source: Ga4Source,
    transport: BeaconTransport | undefined,
  ): Ga4EventEntry[] {
    return parsed.map((item) => {
      const entry: Ga4EventEntry = { timestamp, ...item, source };
      if (transport !== undefined) entry.transport = transport;
      return entry;
    });
  }

  private prunePendingGa4Hits(nowMs: number): void {
    for (const [key, records] of this.pendingGa4Hits) {
      const alive = records.filter((record) => nowMs - record.atMs <= GA4_HIT_MATCH_WINDOW_MS);
      if (alive.length === 0) {
        this.pendingGa4Hits.delete(key);
      } else if (alive.length !== records.length) {
        this.pendingGa4Hits.set(key, alive);
      }
    }
  }

  pushInterceptedNav(entry: InterceptedNavEntry): void {
    this.interceptedNavs.push(entry);
    if (this.interceptedNavs.length > MAX_ENTRIES) {
      this.interceptedNavs.shift();
    }
  }

  getConsole(level: ConsoleFilterLevel = 'all', clear = false): ConsoleEntry[] {
    const filtered = this.consoleEntries.filter((entry) => {
      if (level === 'all') return true;
      if (level === 'error') return entry.level === 'error' || entry.level === 'pageerror';
      if (level === 'warn') {
        return entry.level === 'warn' || entry.level === 'error' || entry.level === 'pageerror';
      }
      return true;
    });
    if (clear) {
      this.consoleEntries = [];
    }
    return filtered;
  }

  getNetwork(failedOnly?: boolean, clear?: boolean): NetworkEntry[];
  getNetwork(options?: NetworkFilterOptions): NetworkEntry[];
  getNetwork(
    failedOnlyOrOptions: boolean | NetworkFilterOptions = false,
    clearArg = false,
  ): NetworkEntry[] {
    const options: NetworkFilterOptions =
      typeof failedOnlyOrOptions === 'boolean'
        ? { failedOnly: failedOnlyOrOptions, clear: clearArg }
        : failedOnlyOrOptions;

    const ignorePatterns = normalizePatterns(options.ignore, '--ignore');
    const filterPatterns = normalizePatterns(options.filter, '--filter');
    const defaultOrigin = options.firstParty ? extractUrlOrigin(options.pageOrigin) : null;

    const source: SequencedNetworkEntry[] = options.apiOnly
      ? [...this.apiNetworkEntries]
      : [...this.apiNetworkEntries, ...this.otherNetworkEntries].sort((a, b) => a.seq - b.seq);

    const filtered = source.filter(({ entry }) => {
      if (options.failedOnly && !entry.failed) return false;
      if (options.apiOnly && !isApiNetworkEntry(entry)) return false;
      if (options.firstParty) {
        const refOrigin = defaultOrigin ?? extractUrlOrigin(entry.pageUrl);
        if (refOrigin !== null) {
          const entryOrigin = extractUrlOrigin(entry.url);
          if (entryOrigin !== null && entryOrigin !== refOrigin) {
            return false;
          }
        }
      }
      if (filterPatterns.length > 0 && !filterPatterns.some((pattern) => matchesUrlPattern(entry.url, pattern))) {
        return false;
      }
      if (ignorePatterns.length > 0) {
        const candidates = [entry.url, entry.failureText];
        if (
          candidates.some(
            (text) => text !== undefined && ignorePatterns.some((pattern) => matchesUrlPattern(text, pattern)),
          )
        ) {
          return false;
        }
      }
      return true;
    });

    if (options.timeline) {
      filtered.sort((a, b) => {
        const ta = a.entry.startedAt ?? a.entry.timestamp;
        const tb = b.entry.startedAt ?? b.entry.timestamp;
        if (ta !== tb) return ta < tb ? -1 : 1;
        return a.seq - b.seq;
      });
    }

    if (options.clear) {
      this.clearNetwork();
    }
    return filtered.map((item) => item.entry);
  }

  getQueueEvents(options?: { queue?: string; eventName?: string; clear?: boolean }): QueueEventEntry[] {
    const filtered = this.queueEvents.filter((entry) => {
      if (options?.queue && entry.queue !== options.queue) return false;
      if (options?.eventName && entry.eventName !== options.eventName) return false;
      return true;
    });
    if (options?.clear) {
      this.queueEvents = [];
    }
    return filtered;
  }

  getGa4Events(options?: { eventName?: string; clear?: boolean }): Ga4EventEntry[] {
    const filtered = this.ga4Events.filter((entry) => {
      if (options?.eventName && entry.eventName !== options.eventName) return false;
      return true;
    });
    if (options?.clear) {
      this.ga4Events = [];
    }
    return filtered;
  }

  getInterceptedNavs(options?: { kind?: InterceptedKind; clear?: boolean }): InterceptedNavEntry[] {
    const filtered = this.interceptedNavs.filter((entry) => {
      if (options?.kind && entry.kind !== options.kind) return false;
      return true;
    });
    if (options?.clear) {
      this.interceptedNavs = [];
    }
    return filtered;
  }

  getCounts(): { consoleErrors: number; consoleWarnings: number; networkErrors: number } {
    let consoleErrors = 0;
    let consoleWarnings = 0;
    for (const entry of this.consoleEntries) {
      if (entry.level === 'error' || entry.level === 'pageerror') {
        consoleErrors += 1;
      } else if (entry.level === 'warn') {
        consoleWarnings += 1;
      }
    }
    let networkErrors = 0;
    for (const item of this.apiNetworkEntries) {
      if (item.entry.failed) networkErrors += 1;
    }
    for (const item of this.otherNetworkEntries) {
      if (item.entry.failed) networkErrors += 1;
    }
    return { consoleErrors, consoleWarnings, networkErrors };
  }

  clearConsole(): void {
    this.consoleEntries = [];
  }

  clearNetwork(): void {
    this.apiNetworkEntries = [];
    this.otherNetworkEntries = [];
  }

  clearQueueEvents(): void {
    this.queueEvents = [];
  }

  clearGa4Events(): void {
    this.ga4Events = [];
  }

  clearInterceptedNavs(): void {
    this.interceptedNavs = [];
  }

  clearAll(): void {
    this.consoleEntries = [];
    this.apiNetworkEntries = [];
    this.otherNetworkEntries = [];
    this.queueEvents = [];
    this.ga4Events = [];
    this.interceptedNavs = [];
    this.currentAction = undefined;
    this.manualMark = undefined;
  }
}
