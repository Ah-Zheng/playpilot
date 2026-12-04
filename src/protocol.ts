import os from 'node:os';
import path from 'node:path';

export type WaitUntilState = 'load' | 'domcontentloaded' | 'networkidle';
export type ConsoleFilterLevel = 'all' | 'warn' | 'error';

export interface ConsoleEntry {
  timestamp: string;
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'pageerror';
  text: string;
  location?: string;
}

export interface NetworkEntry {
  timestamp: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType: string;
  failed: boolean;
  failureText?: string;
}

export interface StatusData {
  running: boolean;
  pid: number;
  headed: boolean;
  /** 是否顯示假游標動畫 */
  cursor: boolean;
  /** 實際啟動的瀏覽器來源：bundled | chrome | msedge */
  browser: string;
  url: string;
  title: string;
  viewport: { width: number; height: number } | null;
  consoleErrors: number;
  consoleWarnings: number;
  networkErrors: number;
}

export interface OpenData {
  url: string;
  title: string;
  status: number | null;
  newConsoleErrors: number;
  newNetworkErrors: number;
}

export interface ScreenshotData {
  path: string;
  url: string;
  fullPage: boolean;
  /** 僅在要求標記時出現：是否成功標記最後互動位置 */
  marked?: boolean;
}

export interface CheckData {
  ok: boolean;
  url: string;
  title: string;
  consoleErrors: ConsoleEntry[];
  networkErrors: NetworkEntry[];
}

export interface SnapshotElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  interactive: boolean;
  inputType?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
  checked?: boolean;
}

export interface SnapshotData {
  url: string;
  title: string;
  interactiveOnly: boolean;
  /** 只列出目前視窗可見範圍內的元素 */
  viewportOnly: boolean;
  /** 限定掃描範圍的 CSS selector 或 @eN（未指定表示整頁） */
  scope?: string;
  /** 符合條件的元素總數（可能大於 elements.length，代表已依 limit 截斷） */
  total: number;
  elements: SnapshotElement[];
}

export interface SnapshotOptions {
  interactiveOnly?: boolean;
  viewportOnly?: boolean;
  scope?: string;
  /** 最多回傳元素數量；未指定或 0 表示不限制 */
  limit?: number;
}

export interface ActionResultData {
  url: string;
  title: string;
  newConsoleErrors: number;
  newNetworkErrors: number;
}

export interface EvalData {
  result: unknown;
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

export interface WatchQueueData {
  queues: string[];
}

export interface Ga4EventEntry {
  timestamp: string;
  url: string;
  measurementId?: string;
  eventName: string;
  pageLocation?: string;
  params: Record<string, string | number>;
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

export type AssertSpec =
  | { type: 'url'; pattern: string }
  | { type: 'text'; text: string; target?: string }
  | { type: 'visible'; target: string }
  | { type: 'hidden'; target: string }
  | { type: 'value'; target: string; expected: string }
  | { type: 'noErrors' }
  | {
      type: 'events';
      queue?: string;
      event?: string;
      count?: number;
      minCount?: number;
      match?: Record<string, unknown>;
    }
  | {
      type: 'ga4';
      event: string;
      count?: number;
      minCount?: number;
      match?: Record<string, unknown>;
    }
  | { type: 'interceptedUrl'; pattern: string; count?: number }
  | { type: 'popupUrl'; pattern: string; count?: number };

export interface AssertResult {
  ok: boolean;
  type: AssertSpec['type'];
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface AuthSaveData {
  name: string;
  path: string;
}

export interface AuthLoadData {
  name: string;
  loaded: boolean;
}

export interface AuthListData {
  profiles: string[];
}

export interface AuthDeleteData {
  name: string;
  deleted: boolean;
}

export type DaemonRequestPayload =
  | { action: 'status' }
  | { action: 'stop' }
  | { action: 'open'; url: string; waitUntil?: WaitUntilState }
  | { action: 'screenshot'; path?: string; fullPage?: boolean; mark?: boolean }
  | { action: 'console'; level?: ConsoleFilterLevel; clear?: boolean }
  | { action: 'network'; failedOnly?: boolean; clear?: boolean }
  | { action: 'check' }
  | ({ action: 'snapshot' } & SnapshotOptions)
  | { action: 'click'; target: string }
  | { action: 'fill'; target: string; value: string }
  | { action: 'select'; target: string; value: string; byLabel?: boolean }
  | { action: 'set-checked'; target: string; checked: boolean }
  | { action: 'hover'; target: string }
  | { action: 'upload'; target: string; files: string[] }
  | { action: 'viewport'; width: number; height: number }
  | { action: 'press'; key: string }
  | { action: 'wait'; target?: string; text?: string; ms?: number; timeoutMs?: number }
  | { action: 'eval'; expression: string }
  | { action: 'auth-save'; name: string }
  | { action: 'auth-load'; name: string }
  | { action: 'auth-list' }
  | { action: 'auth-delete'; name: string }
  | { action: 'watch-queue'; names: string[] }
  | { action: 'events'; queue?: string; eventName?: string; clear?: boolean }
  | { action: 'ga4'; eventName?: string; clear?: boolean }
  | { action: 'intercept-set'; navigation?: string; popup?: PopupInterceptMode }
  | { action: 'intercept-status' }
  | { action: 'intercept-list'; kind?: InterceptedKind; clear?: boolean }
  | { action: 'assert'; spec: AssertSpec };

export type DaemonRequest = DaemonRequestPayload & { id: string };

export type DaemonResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: string };

const SAFE_AUTH_NAME = /^[a-zA-Z0-9_-]+$/;
const SAFE_QUEUE_NAME = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

export function validateAuthName(name: string): string {
  if (!SAFE_AUTH_NAME.test(name)) {
    throw new Error('登入態名稱只允許英文字母、數字、底線 (_) 與連字號 (-)');
  }
  return name;
}

export function validateQueueName(name: string): string {
  if (!SAFE_QUEUE_NAME.test(name)) {
    throw new Error(`無效的全域事件佇列名稱 "${name}"：必須為合法的 JavaScript 識別字`);
  }
  return name;
}

export function matchesUrlPattern(targetUrl: string, pattern: string): boolean {
  if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    const body = pattern.slice(1, -1);
    const regex = new RegExp(body);
    return regex.test(targetUrl);
  }
  return targetUrl.includes(pattern);
}

export function shouldInterceptNavigation(
  mode: string,
  fromUrl: string,
  targetUrl: string,
): boolean {
  if (!mode || mode === 'off') return false;
  if (mode === 'all') return true;
  if (mode === 'external') {
    try {
      const fromOrigin = new URL(fromUrl).origin;
      const targetOrigin = new URL(targetUrl).origin;
      return fromOrigin !== targetOrigin;
    } catch {
      return false;
    }
  }
  return matchesUrlPattern(targetUrl, mode);
}

export const VIEWPORT_PRESETS: Record<'mobile' | 'tablet' | 'desktop', ViewportData> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

export function parseViewportArgs(
  first?: string,
  second?: string,
  presets?: { mobile?: boolean; tablet?: boolean; desktop?: boolean },
): ViewportData {
  const activePresets = (['mobile', 'tablet', 'desktop'] as const).filter((k) => presets?.[k]);
  if (activePresets.length > 1) {
    throw new Error('一次只能指定一個裝置預設尺寸（--mobile / --tablet / --desktop）');
  }
  if (activePresets.length === 1) {
    return VIEWPORT_PRESETS[activePresets[0]!];
  }

  let rawWidth: string | undefined = first;
  let rawHeight: string | undefined = second;

  if (first && !second && /^\d+x\d+$/i.test(first)) {
    const [w, h] = first.toLowerCase().split('x');
    rawWidth = w;
    rawHeight = h;
  }

  if (!rawWidth || !rawHeight) {
    throw new Error('請指定寬與高（例如 390 844 或 390x844），或使用 --mobile / --tablet / --desktop');
  }

  const width = Number(rawWidth);
  const height = Number(rawHeight);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('viewport 寬與高必須為正整數');
  }
  return { width, height };
}

export function getStateDir(): string {
  const override = process.env['PLAYPILOT_HOME'];
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.playpilot');
}

export function getSocketPath(): string {
  return path.join(getStateDir(), 'daemon.sock');
}

/** daemon 啟動失敗時寫入的錯誤訊息檔，供 client 讀出可行動的錯誤 */
export function getDaemonErrorPath(): string {
  return path.join(getStateDir(), 'daemon-error.log');
}

export function getPidPath(): string {
  return path.join(getStateDir(), 'daemon.pid');
}

export function getScreenshotsDir(): string {
  return path.join(getStateDir(), 'screenshots');
}

export function getAuthDir(): string {
  return path.join(getStateDir(), 'auth');
}

export function getAuthFilePath(name: string): string {
  const safeName = validateAuthName(name);
  return path.join(getAuthDir(), `${safeName}.json`);
}
