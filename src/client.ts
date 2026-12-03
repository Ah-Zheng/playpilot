import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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
  for (const file of [getSocketPath(), getPidPath()]) {
    try {
      await fs.unlink(file);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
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

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await isDaemonRunning()) {
      return { started: true };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error('等待 PlayPilot daemon 啟動逾時（15 秒），請確認已安裝 Playwright Chromium');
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
