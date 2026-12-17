import type {
  ClearTarget,
  ConsoleEntry,
  ConsoleFilterLevel,
  InterceptedKind,
  NetworkEntry,
  PopupInterceptMode,
} from '@playpilot/shared';

export * from '@playpilot/shared';

export type WaitUntilState = 'load' | 'domcontentloaded' | 'networkidle';

export interface StatusData {
  running: boolean;
  pid: number;
  headed: boolean;
  /** 是否顯示假游標動畫 */
  cursor: boolean;
  /** 實際啟動的瀏覽器來源：bundled | chrome | msedge */
  browser: string;
  /** 啟用 NetLog 時的檔案路徑，未啟用為 null */
  netlog: string | null;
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
  /** 使用 --ignore / --first-party 時被排除的 Console 錯誤筆數 */
  ignoredConsoleErrors?: number;
  /** 使用 --ignore / --first-party 時被排除的 Network 錯誤筆數 */
  ignoredNetworkErrors?: number;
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
  /** 若 click 指定了 --screenshot-before，回傳點擊前截圖資訊 */
  screenshotBefore?: ScreenshotData;
}

export interface EvalData {
  result: unknown;
}

export interface WatchQueueData {
  queues: string[];
}

export interface ClearData {
  cleared: ClearTarget[];
}

export interface MarkData {
  label: string | null;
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
  | { action: 'screenshot'; path?: string; fullPage?: boolean; mark?: boolean; markTarget?: string }
  | { action: 'console'; level?: ConsoleFilterLevel; clear?: boolean }
  | {
      action: 'network';
      failedOnly?: boolean;
      apiOnly?: boolean;
      firstParty?: boolean;
      filter?: string[];
      ignore?: string[];
      timeline?: boolean;
      clear?: boolean;
    }
  | { action: 'check'; ignore?: string[]; firstParty?: boolean }
  | ({ action: 'snapshot' } & SnapshotOptions)
  | { action: 'click'; target: string; screenshotBefore?: string; mark?: boolean }
  | { action: 'fill'; target: string; value: string }
  | { action: 'select'; target: string; value: string; byLabel?: boolean }
  | { action: 'set-checked'; target: string; checked: boolean }
  | { action: 'hover'; target: string }
  | { action: 'upload'; target: string; files: string[] }
  | { action: 'viewport'; width: number; height: number; mobile?: boolean }
  | { action: 'press'; key: string }
  | { action: 'wait'; target?: string; text?: string; ms?: number; timeoutMs?: number }
  | { action: 'eval'; expression: string }
  | { action: 'auth-save'; name: string }
  | { action: 'auth-load'; name: string }
  | { action: 'auth-list' }
  | { action: 'auth-delete'; name: string }
  | { action: 'watch-queue'; names: string[] }
  | { action: 'events'; queue?: string; eventName?: string; clear?: boolean }
  | { action: 'ga4'; eventName?: string; clear?: boolean; waitFor?: number; timeoutMs?: number }
  | { action: 'intercept-set'; navigation?: string; popup?: PopupInterceptMode }
  | { action: 'intercept-status' }
  | { action: 'intercept-list'; kind?: InterceptedKind; clear?: boolean }
  | { action: 'clear'; targets?: ClearTarget[] }
  | { action: 'mark'; label?: string };

export type DaemonRequest = DaemonRequestPayload & { id: string };

export type DaemonResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: string };
