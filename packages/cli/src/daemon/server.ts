import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDaemonErrorPath,
  getPidPath,
  getSocketPath,
  getStateDir,
  type DaemonRequest,
  type DaemonResponse,
} from '../protocol.js';
import { BrowserSession, type LaunchOptions } from './browser.js';
import {
  BROWSER_ENV_VAR,
  parseBrowserPreference,
  type BrowserPreference,
  type LoadSecurityPolicyOptions,
} from '@playpilot/shared';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_IPC_LINE_BYTES = 2 * 1024 * 1024;

export function parseDaemonRequestLine(line: string): DaemonRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record['id'] !== 'string' || record['id'].length === 0) {
    return null;
  }
  if (typeof record['action'] !== 'string' || record['action'].length === 0) {
    return null;
  }
  return parsed as DaemonRequest;
}

export interface DaemonOptions {
  headed: boolean;
  idleTimeoutMs?: number;
  authProfile?: string;
  browser?: BrowserPreference;
  /** 是否顯示假游標動畫（預設與 headed 相同） */
  cursor?: boolean;
  /** 是否以完整手機裝置參數啟動 Context */
  mobile?: boolean;
  /** 瀏覽器語系（如 zh-TW、en-US） */
  locale?: string;
  /** 安全政策載入選項（僅供程式內注入，例如測試隔離使用者 ~/.playpilot/policy.json；CLI 不開放） */
  securityPolicyOptions?: LoadSecurityPolicyOptions;
  /** 啟用 Chromium NetLog */
  netlog?: boolean;
}

export interface RunningDaemon {
  socketPath: string;
  shutdown: () => Promise<void>;
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

export async function startDaemonServer(options: DaemonOptions): Promise<RunningDaemon> {
  const stateDir = getStateDir();
  const socketPath = getSocketPath();
  const pidPath = getPidPath();
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await fs.chmod(stateDir, 0o700);
  await safeUnlink(socketPath);

  const session = new BrowserSession();
  const launchOpts: LaunchOptions = { headed: options.headed };
  if (options.authProfile !== undefined) {
    launchOpts.authProfile = options.authProfile;
  }
  if (options.browser !== undefined) {
    launchOpts.browser = options.browser;
  }
  if (options.cursor !== undefined) {
    launchOpts.cursor = options.cursor;
  }
  if (options.mobile !== undefined) {
    launchOpts.mobile = options.mobile;
  }
  if (options.locale !== undefined) {
    launchOpts.locale = options.locale;
  }
  if (options.netlog) {
    launchOpts.netlog = true;
  }
  if (options.securityPolicyOptions !== undefined) {
    launchOpts.securityPolicyOptions = options.securityPolicyOptions;
  }
  await session.launch(launchOpts);

  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | null = null;

  const server = net.createServer();

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await session.close();
    await safeUnlink(socketPath);
    await safeUnlink(pidPath);
  };

  const resetIdleTimer = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        void shutdown().then(() => process.exit(0));
      }, idleTimeoutMs);
      idleTimer.unref();
    }
  };

  const handleRequest = async (req: DaemonRequest): Promise<{ res: DaemonResponse; shouldStop: boolean }> => {
    try {
      switch (req.action) {
        case 'status':
          return { res: { id: req.id, ok: true, data: await session.status() }, shouldStop: false };
        case 'stop':
          return { res: { id: req.id, ok: true, data: { stopped: true } }, shouldStop: true };
        case 'open':
          return {
            res: { id: req.id, ok: true, data: await session.open(req.url, req.waitUntil) },
            shouldStop: false,
          };
        case 'screenshot':
          return {
            res: {
              id: req.id,
              ok: true,
              data: await session.screenshot(req.path, req.fullPage, req.mark, req.markTarget),
            },
            shouldStop: false,
          };
        case 'console':
          return {
            res: { id: req.id, ok: true, data: session.getConsole(req.level, req.clear) },
            shouldStop: false,
          };
        case 'network': {
          const networkOpts: {
            failedOnly?: boolean;
            apiOnly?: boolean;
            firstParty?: boolean;
            filter?: string[];
            ignore?: string[];
            timeline?: boolean;
            clear?: boolean;
          } = {};
          if (req.failedOnly !== undefined) networkOpts.failedOnly = req.failedOnly;
          if (req.apiOnly !== undefined) networkOpts.apiOnly = req.apiOnly;
          if (req.firstParty !== undefined) networkOpts.firstParty = req.firstParty;
          if (req.filter !== undefined) networkOpts.filter = req.filter;
          if (req.ignore !== undefined) networkOpts.ignore = req.ignore;
          if (req.timeline !== undefined) networkOpts.timeline = req.timeline;
          if (req.clear !== undefined) networkOpts.clear = req.clear;
          return {
            res: { id: req.id, ok: true, data: session.getNetwork(networkOpts) },
            shouldStop: false,
          };
        }
        case 'check': {
          const checkOpts: { ignore?: string[]; firstParty?: boolean } = {};
          if (req.ignore !== undefined) checkOpts.ignore = req.ignore;
          if (req.firstParty !== undefined) checkOpts.firstParty = req.firstParty;
          return { res: { id: req.id, ok: true, data: await session.check(checkOpts) }, shouldStop: false };
        }
        case 'snapshot':
          return {
            res: { id: req.id, ok: true, data: await session.snapshot(req) },
            shouldStop: false,
          };
        case 'click': {
          const clickOpts: { screenshotBefore?: string; mark?: boolean } = {};
          if (req.screenshotBefore !== undefined) clickOpts.screenshotBefore = req.screenshotBefore;
          if (req.mark !== undefined) clickOpts.mark = req.mark;
          return {
            res: { id: req.id, ok: true, data: await session.click(req.target, clickOpts) },
            shouldStop: false,
          };
        }
        case 'fill':
          return {
            res: { id: req.id, ok: true, data: await session.fill(req.target, req.value) },
            shouldStop: false,
          };
        case 'select':
          return {
            res: { id: req.id, ok: true, data: await session.select(req.target, req.value, req.byLabel) },
            shouldStop: false,
          };
        case 'set-checked':
          return {
            res: { id: req.id, ok: true, data: await session.setChecked(req.target, req.checked) },
            shouldStop: false,
          };
        case 'hover':
          return {
            res: { id: req.id, ok: true, data: await session.hover(req.target) },
            shouldStop: false,
          };
        case 'upload':
          return {
            res: { id: req.id, ok: true, data: await session.upload(req.target, req.files) },
            shouldStop: false,
          };
        case 'viewport':
          return {
            res: { id: req.id, ok: true, data: await session.setViewport(req.width, req.height, req.mobile) },
            shouldStop: false,
          };
        case 'press':
          return {
            res: { id: req.id, ok: true, data: await session.press(req.key) },
            shouldStop: false,
          };
        case 'wait': {
          const waitOpts: { target?: string; text?: string; ms?: number; timeoutMs?: number } = {};
          if (req.target !== undefined) waitOpts.target = req.target;
          if (req.text !== undefined) waitOpts.text = req.text;
          if (req.ms !== undefined) waitOpts.ms = req.ms;
          if (req.timeoutMs !== undefined) waitOpts.timeoutMs = req.timeoutMs;
          return {
            res: { id: req.id, ok: true, data: await session.wait(waitOpts) },
            shouldStop: false,
          };
        }
        case 'eval':
          return {
            res: { id: req.id, ok: true, data: await session.evaluate(req.expression) },
            shouldStop: false,
          };
        case 'auth-save':
          return {
            res: { id: req.id, ok: true, data: await session.authSave(req.name) },
            shouldStop: false,
          };
        case 'auth-load':
          return {
            res: { id: req.id, ok: true, data: await session.authLoad(req.name) },
            shouldStop: false,
          };
        case 'auth-list':
          return {
            res: { id: req.id, ok: true, data: await session.authList() },
            shouldStop: false,
          };
        case 'auth-delete':
          return {
            res: { id: req.id, ok: true, data: await session.authDelete(req.name) },
            shouldStop: false,
          };
        case 'watch-queue':
          return {
            res: { id: req.id, ok: true, data: await session.watchQueues(req.names) },
            shouldStop: false,
          };
        case 'events': {
          const eventOpts: { queue?: string; eventName?: string; clear?: boolean } = {};
          if (req.queue !== undefined) eventOpts.queue = req.queue;
          if (req.eventName !== undefined) eventOpts.eventName = req.eventName;
          if (req.clear !== undefined) eventOpts.clear = req.clear;
          return {
            res: { id: req.id, ok: true, data: session.getQueueEvents(eventOpts) },
            shouldStop: false,
          };
        }
        case 'ga4': {
          const ga4Opts: { eventName?: string; clear?: boolean; waitFor?: number; timeoutMs?: number } = {};
          if (req.eventName !== undefined) ga4Opts.eventName = req.eventName;
          if (req.clear !== undefined) ga4Opts.clear = req.clear;
          if (req.waitFor !== undefined) ga4Opts.waitFor = req.waitFor;
          if (req.timeoutMs !== undefined) ga4Opts.timeoutMs = req.timeoutMs;
          return {
            res: { id: req.id, ok: true, data: await session.getGa4Events(ga4Opts) },
            shouldStop: false,
          };
        }
        case 'intercept-set': {
          const setOpts: { navigation?: string; popup?: 'off' | 'block' | 'allow' } = {};
          if (req.navigation !== undefined) setOpts.navigation = req.navigation;
          if (req.popup !== undefined) setOpts.popup = req.popup;
          return {
            res: { id: req.id, ok: true, data: session.setIntercept(setOpts) },
            shouldStop: false,
          };
        }
        case 'intercept-status':
          return {
            res: { id: req.id, ok: true, data: session.getInterceptStatus() },
            shouldStop: false,
          };
        case 'intercept-list': {
          const listOpts: { kind?: 'navigation' | 'popup'; clear?: boolean } = {};
          if (req.kind !== undefined) listOpts.kind = req.kind;
          if (req.clear !== undefined) listOpts.clear = req.clear;
          return {
            res: { id: req.id, ok: true, data: session.getInterceptedNavs(listOpts) },
            shouldStop: false,
          };
        }
        case 'clear':
          return {
            res: { id: req.id, ok: true, data: session.clear(req.targets) },
            shouldStop: false,
          };
        case 'mark':
          return {
            res: { id: req.id, ok: true, data: session.mark(req.label) },
            shouldStop: false,
          };
        default: {
          const rawReq = req as unknown as Record<string, unknown>;
          const reqId = typeof rawReq['id'] === 'string' ? rawReq['id'] : 'unknown';
          const unknownAction = String(rawReq['action']);
          return {
            res: { id: reqId, ok: false, error: `不支援的指令動作: ${unknownAction}` },
            shouldStop: false,
          };
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { res: { id: req.id, ok: false, error: message }, shouldStop: false };
    }
  };

  server.on('connection', (socket) => {
    let buffer = '';
    let bufferBytes = 0;
    let rejected = false;
    socket.setEncoding('utf8');
    socket.on('error', () => {
      // 忽略客戶端提前斷線造成的 EPIPE / ECONNRESET，保護常駐 Daemon
    });

    const safeReplyAndEnd = (payload: DaemonResponse, afterWrite?: () => void): void => {
      if (socket.destroyed || socket.writableEnded) return;
      socket.end(`${JSON.stringify(payload)}\n`, afterWrite);
    };

    socket.on('data', (chunk: string) => {
      if (rejected) return;
      buffer += chunk;
      bufferBytes += Buffer.byteLength(chunk, 'utf8');
      if (bufferBytes > MAX_IPC_LINE_BYTES) {
        rejected = true;
        buffer = '';
        bufferBytes = 0;
        socket.pause();
        const errRes: DaemonResponse = { id: 'unknown', ok: false, error: 'IPC 請求超過大小上限（2MB）' };
        safeReplyAndEnd(errRes, () => socket.destroy());
        return;
      }
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        bufferBytes = Buffer.byteLength(buffer, 'utf8');
        if (line.length > 0) {
          resetIdleTimer();
          rejected = true;
          void (async () => {
            const parsed = parseDaemonRequestLine(line);
            if (!parsed) {
              safeReplyAndEnd({ id: 'unknown', ok: false, error: '無效的 JSON 請求格式' });
              return;
            }
            const { res, shouldStop } = await handleRequest(parsed);
            safeReplyAndEnd(res, () => {
              if (shouldStop) {
                void shutdown().then(() => process.exit(0));
              }
            });
          })().catch(() => {
            if (!socket.destroyed) socket.destroy();
          });
          return;
        }
        newlineIdx = buffer.indexOf('\n');
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    await fs.chmod(socketPath, 0o600);
    await fs.writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });
  } catch (err) {
    await new Promise<void>((resolve) => {
      if (server.listening) {
        server.close(() => resolve());
      } else {
        resolve();
      }
    });
    await session.close().catch(() => {});
    await safeUnlink(socketPath).catch(() => {});
    await safeUnlink(pidPath).catch(() => {});
    throw err;
  }
  resetIdleTimer();

  return { socketPath, shutdown };
}

export function parseCliArgs(argv: string[]): DaemonOptions {
  const headed = argv.includes('--headed');
  const idleIdx = argv.indexOf('--idle-timeout');
  let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
  if (idleIdx !== -1 && argv[idleIdx + 1]) {
    const parsed = Number(argv[idleIdx + 1]);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      idleTimeoutMs = parsed;
    }
  }
  const authIdx = argv.indexOf('--auth');
  const authProfile = authIdx !== -1 ? argv[authIdx + 1] : undefined;
  const browserIdx = argv.indexOf('--browser');
  const browserRaw = browserIdx !== -1 ? argv[browserIdx + 1] : process.env[BROWSER_ENV_VAR];
  const opts: DaemonOptions = { headed, idleTimeoutMs, browser: parseBrowserPreference(browserRaw) };
  if (authProfile !== undefined) {
    opts.authProfile = authProfile;
  }
  if (argv.includes('--no-cursor')) {
    opts.cursor = false;
  }
  if (argv.includes('--mobile')) {
    opts.mobile = true;
  }
  if (argv.includes('--netlog')) {
    opts.netlog = true;
  }
  const localeIdx = argv.indexOf('--locale');
  const localeVal = localeIdx !== -1 ? argv[localeIdx + 1] : undefined;
  if (localeVal !== undefined) {
    opts.locale = localeVal;
  }
  return opts;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  Promise.resolve()
    .then(() => startDaemonServer(parseCliArgs(process.argv.slice(2))))
    .then((daemon) => {
      const handleSignal = (): void => {
        void daemon.shutdown().then(() => process.exit(0));
      };
      process.on('SIGINT', handleSignal);
      process.on('SIGTERM', handleSignal);
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`PlayPilot daemon 啟動失敗: ${message}\n`);
      // daemon 以 stdio: 'ignore' 背景執行，錯誤寫檔讓 client 能回報給使用者
      void fs
        .mkdir(getStateDir(), { recursive: true, mode: 0o700 })
        .then(() => fs.writeFile(getDaemonErrorPath(), `${message}\n`, { mode: 0o600 }))
        .catch(() => {})
        .finally(() => process.exit(1));
    });
}
