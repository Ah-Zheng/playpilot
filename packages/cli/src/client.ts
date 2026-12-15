import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserPreference } from '@playpilot/shared';
import {
  getDaemonErrorPath,
  getPidPath,
  getSocketPath,
  getStateDir,
  type DaemonRequest,
  type DaemonRequestPayload,
  type DaemonResponse,
} from './protocol.js';

export interface StartDaemonOptions {
  headed?: boolean;
  idleMinutes?: number;
  authProfile?: string;
  browser?: BrowserPreference;
  /** false 時關閉 headed 模式的假游標動畫 */
  cursor?: boolean;
  /** 是否以完整手機裝置參數啟動 */
  mobile?: boolean;
  /** 瀏覽器語系（如 zh-TW、en-US） */
  locale?: string;
  /** 啟用 Chromium NetLog */
  netlog?: boolean;
}

const SANDBOX_ERROR_PATTERNS = [
  /Operation not permitted/i,
  /MachPortRendezvousServer/i,
  /ProcessSingleton/i,
  /Failed to bind\(\)/i,
  /Permission denied \(1100\)/i,
  /\bEPERM\b/,
];

export const SANDBOX_HINT =
  '偵測到可能處於 Claude Code 沙箱內（瀏覽器與 daemon 無法在沙箱中執行）。請在終端機執行 `playpilot setup-claude` 套用排除設定並重開 Claude Code，且避免與 |、cd && 等不在排除清單的指令串接。';

export function isSandboxErrorText(text: string): boolean {
  return SANDBOX_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

export function probeDaemonSocket(): Promise<'running' | 'not_running' | 'eperm'> {
  const socketPath = getSocketPath();
  return new Promise<'running' | 'not_running' | 'eperm'>((resolve) => {
    const client = net.createConnection({ path: socketPath });
    client.once('connect', () => {
      client.end();
      resolve('running');
    });
    client.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        resolve('eperm');
      } else {
        resolve('not_running');
      }
    });
  });
}

export async function isDaemonRunning(): Promise<boolean> {
  return (await probeDaemonSocket()) === 'running';
}

async function cleanupStaleFiles(): Promise<void> {
  for (const file of [getSocketPath(), getPidPath(), getDaemonErrorPath()]) {
    try {
      await fs.unlink(file);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

export async function readDaemonError(): Promise<string> {
  // daemon 退出前才寫檔，稍等寫入完成
  for (let i = 0; i < 10; i++) {
    try {
      const text = (await fs.readFile(getDaemonErrorPath(), 'utf8')).trim();
      if (text.length > 0) return text;
    } catch {
      // 尚未寫入
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return '未知錯誤（daemon 已退出），請執行 playpilot doctor 檢查環境';
}

export function buildDaemonArgs(serverEntry: string, options: StartDaemonOptions = {}): string[] {
  const args = [serverEntry];
  if (options.headed) {
    args.push('--headed');
  }
  if (options.idleMinutes !== undefined) {
    args.push('--idle-timeout', String(Math.round(options.idleMinutes * 60 * 1000)));
  }
  if (options.authProfile !== undefined) {
    args.push('--auth', options.authProfile);
  }
  if (options.browser !== undefined) {
    args.push('--browser', options.browser);
  }
  if (options.cursor === false) {
    args.push('--no-cursor');
  }
  if (options.mobile) {
    args.push('--mobile');
  }
  if (options.netlog) {
    args.push('--netlog');
  }
  if (options.locale !== undefined) {
    args.push('--locale', options.locale);
  }
  return args;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function acquireStartLock(deadline: number): Promise<(() => Promise<void>) | null> {
  const stateDir = getStateDir();
  const lockPath = path.join(stateDir, 'daemon.lock');
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.close();
      return async () => {
        await fs.unlink(lockPath).catch(() => {});
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
      // 另一個進程正在啟動；若 daemon 已就緒或鎖已過期則處理
      if (await isDaemonRunning()) {
        return null;
      }
      try {
        const raw = (await fs.readFile(lockPath, 'utf8')).trim();
        const ownerPid = Number(raw);
        if (raw.length > 0 && !isProcessAlive(ownerPid)) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // 鎖剛被釋放，直接重試
        continue;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('等待 PlayPilot daemon 啟動鎖逾時（15 秒），請確認是否有卡住的 playpilot 程序');
}

export async function ensureDaemon(options: StartDaemonOptions = {}): Promise<{ started: boolean }> {
  const probe = await probeDaemonSocket();
  if (probe === 'running') {
    return { started: false };
  }
  if (probe === 'eperm') {
    throw new Error(`無法連線至 PlayPilot daemon socket（EPERM）。${SANDBOX_HINT}`);
  }

  const deadline = Date.now() + 15_000;
  const releaseLock = await acquireStartLock(deadline);
  if (!releaseLock) {
    return { started: false };
  }

  try {
    if (await isDaemonRunning()) {
      return { started: false };
    }

    await cleanupStaleFiles();

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const serverEntry = path.join(currentDir, 'daemon', 'server.js');
    const args = buildDaemonArgs(serverEntry, options);

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    let exited = false;
    child.once('exit', () => {
      exited = true;
    });
    child.unref();

    while (Date.now() < deadline) {
      if (await isDaemonRunning()) {
        return { started: true };
      }
      if (exited) {
        const daemonErr = await readDaemonError();
        const hint = isSandboxErrorText(daemonErr) ? `\n${SANDBOX_HINT}` : '';
        throw new Error(`PlayPilot daemon 啟動失敗: ${daemonErr}${hint}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!exited && child.pid) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // 子進程可能已自行退出
      }
    }
    throw new Error('等待 PlayPilot daemon 啟動逾時（15 秒），請執行 playpilot doctor 檢查瀏覽器與執行環境');
  } finally {
    await releaseLock();
  }
}

export async function sendCommand<T = unknown>(
  payload: DaemonRequestPayload,
  options: { autoStart?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  const { autoStart = false, timeoutMs = 35_000 } = options;
  if (autoStart) {
    await ensureDaemon();
  }

  const socketPath = getSocketPath();
  const req: DaemonRequest = { ...payload, id: crypto.randomUUID() };

  const response = await new Promise<DaemonResponse>((resolve, reject) => {
    const client = net.createConnection({ path: socketPath });
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(new Error(`指令 ${payload.action} 執行逾時（${timeoutMs}ms）`));
      }
    }, timeoutMs);

    client.setEncoding('utf8');

    client.once('connect', () => {
      client.write(`${JSON.stringify(req)}\n`);
    });

    client.on('data', (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx !== -1 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buffer.slice(0, idx).trim();
        client.end();
        try {
          resolve(JSON.parse(line) as DaemonResponse);
        } catch {
          reject(new Error('無法解析 Daemon 回應'));
        }
      }
    });

    client.once('error', (err: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
          reject(new Error('PlayPilot 尚未啟動，請先執行 playpilot start'));
        } else if (err.code === 'EPERM' || err.code === 'EACCES') {
          reject(new Error(`無法連線至 PlayPilot daemon socket（${err.code}）。${SANDBOX_HINT}`));
        } else {
          reject(err);
        }
      }
    });
  });

  if (!response.ok) {
    throw new Error(response.error);
  }
  return response.data as T;
}
