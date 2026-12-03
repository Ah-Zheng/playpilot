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
  elements: SnapshotElement[];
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
  | { action: 'screenshot'; path?: string; fullPage?: boolean }
  | { action: 'console'; level?: ConsoleFilterLevel; clear?: boolean }
  | { action: 'network'; failedOnly?: boolean; clear?: boolean }
  | { action: 'check' }
  | { action: 'snapshot'; interactiveOnly?: boolean }
  | { action: 'click'; target: string }
  | { action: 'fill'; target: string; value: string }
  | { action: 'press'; key: string }
  | { action: 'wait'; target?: string; text?: string; ms?: number; timeoutMs?: number }
  | { action: 'eval'; expression: string }
  | { action: 'auth-save'; name: string }
  | { action: 'auth-load'; name: string }
  | { action: 'auth-list' }
  | { action: 'auth-delete'; name: string };

export type DaemonRequest = DaemonRequestPayload & { id: string };

export type DaemonResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: string };

const SAFE_AUTH_NAME = /^[a-zA-Z0-9_-]+$/;

export function validateAuthName(name: string): string {
  if (!SAFE_AUTH_NAME.test(name)) {
    throw new Error('登入態名稱只允許英文字母、數字、底線 (_) 與連字號 (-)');
  }
  return name;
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
