import { isGa4CollectUrl, parseGa4CollectRequest, type NetLogRequest } from '@playpilot/shared';
import type { ConsoleEntry, Ga4EventEntry, NetworkEntry } from './protocol.js';

/** console / network / check 文字輸出的預設筆數上限 */
export const DEFAULT_LOG_LIMIT = 20;
/** snapshot 文字與 JSON 輸出的預設元素數量上限 */
export const DEFAULT_SNAPSHOT_LIMIT = 100;

const CONSOLE_TEXT_MAX = 200;
const LOG_URL_MAX = 100;

/** 超過長度時截斷並加上 `…` */
export function truncateText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** 只取第一行（去除 stack trace 等後續內容） */
export function firstLine(text: string): string {
  const idx = text.indexOf('\n');
  return (idx === -1 ? text : text.slice(0, idx)).trim();
}

/** 移除 query string 與 hash（以 `?…` 標示已省略），再依長度截斷 */
export function shortenUrl(url: string, max: number): string {
  let base = url;
  if (!url.startsWith('data:')) {
    const cut = url.search(/[?#]/);
    if (cut !== -1) base = `${url.slice(0, cut)}?…`;
  }
  return truncateText(base, max);
}

/** 解析 `--limit` 參數：0 表示不限制；非法值拋出可行動的錯誤 */
export function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  const value = trimmed.length === 0 ? Number.NaN : Number(trimmed);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`--limit 必須是 >= 0 的整數（0 表示不限制），收到：${raw}`);
  }
  return value;
}

/** 取最後 N 筆（limit 為 0 表示全部） */
export function takeLast<T>(items: T[], limit: number): T[] {
  return limit > 0 && items.length > limit ? items.slice(-limit) : items;
}

export interface LogFormatOptions {
  /** 最多輸出幾組（合併後計算）；0 表示不限制 */
  limit: number;
  /** 不截斷訊息與 URL、不合併重複項 */
  full: boolean;
}

interface Group<T> {
  key: string;
  entry: T;
  count: number;
}

function groupEntries<T>(entries: T[], keyOf: (entry: T) => string): Group<T>[] {
  const map = new Map<string, Group<T>>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      // 以最新一筆為代表，並移到最後以維持「最近」排序
      existing.entry = entry;
      map.delete(key);
      map.set(key, existing);
    } else {
      map.set(key, { key, entry, count: 1 });
    }
  }
  return [...map.values()];
}

function renderGroups<T>(
  entries: T[],
  options: LogFormatOptions,
  keyOf: (entry: T) => string,
  render: (entry: T) => string,
): { lines: string[]; omitted: number } {
  const groups = options.full
    ? entries.map((entry, i) => ({ key: String(i), entry, count: 1 }))
    : groupEntries(entries, keyOf);
  const shown = takeLast(groups, options.limit);
  const lines = shown.map((g) => `${render(g.entry)}${g.count > 1 ? ` (×${g.count})` : ''}`);
  return { lines, omitted: groups.length - shown.length };
}

export function formatConsoleLines(entries: ConsoleEntry[], options: LogFormatOptions): string[] {
  const text = (e: ConsoleEntry): string =>
    options.full ? e.text : truncateText(firstLine(e.text), CONSOLE_TEXT_MAX);
  const location = (e: ConsoleEntry): string => {
    if (!e.location) return '';
    return ` (${options.full ? e.location : shortenUrl(e.location, LOG_URL_MAX)})`;
  };
  const { lines, omitted } = renderGroups(
    entries,
    options,
    (e) => `${e.level}\u0000${text(e)}`,
    (e) => `[${e.level.toUpperCase()}] ${text(e)}${location(e)}`,
  );
  return withOmittedNote(lines, omitted);
}

function networkStatus(e: NetworkEntry): string {
  return e.status !== undefined ? String(e.status) : `FAILED(${e.failureText ?? 'unknown'})`;
}

export function formatNetworkLines(entries: NetworkEntry[], options: LogFormatOptions): string[] {
  const url = (e: NetworkEntry): string => (options.full ? e.url : shortenUrl(e.url, LOG_URL_MAX));
  const { lines, omitted } = renderGroups(
    entries,
    options,
    (e) => `${networkStatus(e)}\u0000${e.method}\u0000${url(e)}`,
    (e) => `[${networkStatus(e)}] ${e.method} ${url(e)}`,
  );
  return withOmittedNote(lines, omitted);
}

/**
 * 以時間軸模式格式化網路請求：不合併重複項，依所屬 action 分段列出並顯示耗時，
 * 適合檢視 API 呼叫順序或交給 AI 繪製流程圖。
 */
export function formatNetworkTimelineLines(entries: NetworkEntry[], options: LogFormatOptions): string[] {
  const shown = takeLast(entries, options.limit);
  const omitted = entries.length - shown.length;
  const lines: string[] = [];
  if (omitted > 0) {
    lines.push(`…較早的 ${omitted} 筆紀錄未列出（可用 --limit 0 取得全部）`);
  }
  const url = (e: NetworkEntry): string => (options.full ? e.url : shortenUrl(e.url, LOG_URL_MAX));
  let currentGroup: string | null = null;
  for (const entry of shown) {
    const group = entry.action ?? '(未標記)';
    if (group !== currentGroup) {
      if (currentGroup !== null) {
        lines.push('');
      }
      lines.push(`# ${group}`);
      currentGroup = group;
    }
    const duration = entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : '';
    lines.push(`  [${networkStatus(entry)}] ${entry.method} ${url(entry)}${duration}`);
  }
  return lines;
}

function withOmittedNote(lines: string[], omitted: number): string[] {
  if (omitted <= 0) return lines;
  return [`…較早的 ${omitted} 組紀錄未列出（可用 --limit 0 取得全部）`, ...lines];
}

export type CompactGa4EventEntry = Omit<Ga4EventEntry, 'url'>;

/**
 * 格式化 GA4 --json 輸出：預設省略冗長的 /g/collect 原始 URL（params 已解析），
 * 僅在 full=true 時保留完整 url 欄位。
 */
export function formatGa4JsonEntries(
  entries: Ga4EventEntry[],
  full: boolean,
): Ga4EventEntry[] | CompactGa4EventEntry[] {
  if (full) {
    return entries;
  }
  return entries.map(({ url: _url, ...rest }) => rest);
}

/** NetLog 請求的狀態文字：HTTP 狀態碼、網路錯誤或 pending */
function netLogStatus(req: NetLogRequest): string {
  if (req.netError) return req.status !== undefined ? `${req.status} ${req.netError}` : req.netError;
  if (req.status !== undefined) return String(req.status);
  return req.pending ? 'pending' : '-';
}

/** GA4 /g/collect 請求附上 tid 與 URL 中的事件名稱（body 內的批次事件 NetLog 不記錄） */
function netLogGa4Hint(url: string): string {
  if (!isGa4CollectUrl(url)) return '';
  let tid: string | null = null;
  try {
    tid = new URL(url).searchParams.get('tid');
  } catch {
    return '';
  }
  const names = parseGa4CollectRequest(url, null).map((e) => e.eventName);
  const tidText = tid ? ` ${tid}` : '';
  return ` [GA4${tidText}${names.length > 0 ? ` en=${names.join(',')}` : ''}]`;
}

/**
 * 格式化 NetLog 請求：依時間順序逐筆列出（不合併），顯示時間、方法、狀態、URL 與上傳大小。
 * 非 --full 時省略 query string，但 GA4 請求另外標示 tid 與事件名稱。
 */
export function formatNetLogLines(requests: NetLogRequest[], options: LogFormatOptions): string[] {
  const shown = takeLast(requests, options.limit);
  const lines = shown.map((req) => {
    const time = req.timestamp ? `${req.timestamp.slice(11, 23)} ` : '';
    const url = options.full ? req.url : shortenUrl(req.url, LOG_URL_MAX);
    const redirect = req.redirectedTo
      ? ` -> ${options.full ? req.redirectedTo : shortenUrl(req.redirectedTo, LOG_URL_MAX)}`
      : '';
    const upload = req.uploadBytes !== undefined ? ` (${req.uploadBytes}B)` : '';
    return `${time}[${netLogStatus(req)}] ${req.method ?? '?'} ${url}${redirect}${upload}${netLogGa4Hint(req.url)}`;
  });
  return withOmittedNote(lines, requests.length - shown.length);
}
