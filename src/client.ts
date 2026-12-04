import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserPreference } from './daemon/browserResolve.js';
import {
  getDaemonErrorPath,
  getPidPath,
  getSocketPath,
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
}

export function isDaemonRunning(): Promise<boolean> {
  const socketPath = getSocketPath();
  return new Promise<boolean>((resolve) => {
    const client = net.createConnection({ path: socketPath });
    client.once('connect', () => {
      client.end();
      resolve(true);
    });
    client.once('error', () => {
      resolve(false);
    });
  });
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

async function readDaemonError(): Promise<string> {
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

export async function ensureDaemon(options: StartDaemonOptions = {}): Promise<{ started: boolean }> {
  if (await isDaemonRunning()) {
    return { started: false };
  }

  await cleanupStaleFiles();

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const serverEntry = path.join(currentDir, 'daemon', 'server.js');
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

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await isDaemonRunning()) {
      return { started: true };
    }
    if (exited) {
      throw new Error(`PlayPilot daemon 啟動失敗: ${await readDaemonError()}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error('等待 PlayPilot daemon 啟動逾時（15 秒），請執行 playpilot doctor 檢查瀏覽器與執行環境');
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
