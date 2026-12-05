import type { ConsoleMessage, Page, Request, Response } from 'playwright';
import type {
  ConsoleEntry,
  ConsoleFilterLevel,
  Ga4EventEntry,
  InterceptedKind,
  InterceptedNavEntry,
  NetworkEntry,
  QueueEventEntry,
} from './types.js';

const MAX_ENTRIES = 500;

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

export class EventCollector {
  private consoleEntries: ConsoleEntry[] = [];
  private networkEntries: NetworkEntry[] = [];
  private queueEvents: QueueEventEntry[] = [];
  private ga4Events: Ga4EventEntry[] = [];
  private interceptedNavs: InterceptedNavEntry[] = [];
  private readonly ignoredFailedRequests = new WeakSet<Request>();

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
      const parsed = parseGa4CollectRequest(req.url(), req.postData());
      if (parsed.length > 0) {
        const timestamp = new Date().toISOString();
        for (const item of parsed) {
          this.pushGa4Event({ timestamp, ...item });
        }
      }
    });

    page.on('requestfailed', (req: Request) => {
      if (this.ignoredFailedRequests.has(req)) {
        return;
      }
      const failure = req.failure();
      const entry: NetworkEntry = {
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
        failed: true,
      };
      if (failure?.errorText) {
        entry.failureText = failure.errorText;
      }
      this.pushNetwork(entry);
    });

    page.on('response', (res: Response) => {
      const status = res.status();
      const req = res.request();
      this.pushNetwork({
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: res.url(),
        status,
        statusText: res.statusText(),
        resourceType: req.resourceType(),
        failed: status >= 400,
      });
    });
  }

  pushConsole(entry: ConsoleEntry): void {
    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > MAX_ENTRIES) {
      this.consoleEntries.shift();
    }
  }

  pushNetwork(entry: NetworkEntry): void {
    this.networkEntries.push(entry);
    if (this.networkEntries.length > MAX_ENTRIES) {
      this.networkEntries.shift();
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

  getNetwork(failedOnly = false, clear = false): NetworkEntry[] {
    const filtered = failedOnly
      ? this.networkEntries.filter((entry) => entry.failed)
      : [...this.networkEntries];
    if (clear) {
      this.networkEntries = [];
    }
    return filtered;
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
    const networkErrors = this.networkEntries.filter((entry) => entry.failed).length;
    return { consoleErrors, consoleWarnings, networkErrors };
  }

  clearConsole(): void {
    this.consoleEntries = [];
  }

  clearNetwork(): void {
    this.networkEntries = [];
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
    this.networkEntries = [];
    this.queueEvents = [];
    this.ga4Events = [];
    this.interceptedNavs = [];
  }
}
