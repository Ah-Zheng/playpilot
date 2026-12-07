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
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType: string;
  failed: boolean;
  failureText?: string;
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
