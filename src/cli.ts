#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import { ensureDaemon, isDaemonRunning, sendCommand, type StartDaemonOptions } from './client.js';
import { BROWSER_PREFERENCES, parseBrowserPreference, type BrowserPreference } from './daemon/browserResolve.js';
import { formatSnapshotText } from './daemon/snapshot.js';
import {
  DEFAULT_LOG_LIMIT,
  DEFAULT_SNAPSHOT_LIMIT,
  formatConsoleLines,
  formatNetworkLines,
  parseLimit,
  takeLast,
} from './format.js';
import { formatDoctorText, getBrowsersPath, getPlayPilotVersion, getPlaywrightCliPath, runDoctor } from './doctor.js';
import { executeTestScript, formatRunReportText } from './runner/executor.js';
import { parseTestScript } from './runner/schema.js';
import {
  parseViewportArgs,
  type ActionResultData,
  type AssertResult,
  type AssertSpec,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type NetworkEntry,
  type OpenData,
  type PopupInterceptMode,
  type QueueEventEntry,
  type ScreenshotData,
  type SnapshotData,
  type SnapshotOptions,
  type StatusData,
  type ViewportData,
  type WaitUntilState,
  type WatchQueueData,
} from './protocol.js';

const program = new Command();

program
  .name('playpilot')
  .description('輕量 Playwright 本機瀏覽器控制與網頁檢測 CLI')
  .version(getPlayPilotVersion());

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data)}\n`);
}

function writeLines(lines: string[]): void {
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

function handleError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`錯誤: ${message}\n`);
  process.exitCode = 1;
}

function printActionResult(verb: string, data: ActionResultData): void {
  process.stdout.write(
    [
      `${verb}完成`,
      `URL: ${data.url}`,
      `本次新增錯誤: console=${data.newConsoleErrors}, network=${data.newNetworkErrors}`,
    ].join('\n') + '\n',
  );
}

function parseOptionalCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error('--count 必須為大於等於 0 的整數');
  }
  return num;
}

function parseOptionalJsonMatch(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--match 必須為合法的 JSON 物件字串');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('--match 必須為 JSON 物件（例如 \'{"currency":"TWD"}\'）');
  }
  return parsed as Record<string, unknown>;
}

async function runAssertCli(spec: AssertSpec, json: boolean): Promise<void> {
  try {
    const result = await sendCommand<AssertResult>({ action: 'assert', spec });
    if (json) {
      printJson(result);
    } else {
      const badge = result.ok ? 'PASS' : 'FAIL';
      process.stdout.write(`[${badge}] ${result.message}\n`);
      if (!result.ok) {
        if (result.expected !== undefined) {
          process.stdout.write(`  預期: ${JSON.stringify(result.expected)}\n`);
        }
        if (result.actual !== undefined) {
          process.stdout.write(`  實際: ${JSON.stringify(result.actual)}\n`);
        }
      }
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    handleError(err);
  }
}

program
  .command('start')
  .description('啟動背景瀏覽器 Daemon')
  .option('--headed', '以有視窗模式啟動（適合手動登入或除錯）', false)
  .option('--idle-minutes <minutes>', '無操作自動關閉分鐘數（0 表示不自動關閉）', '15')
  .option('--auth <name>', '啟動時自動載入已儲存的登入態')
  .option('--browser <source>', `瀏覽器來源：${BROWSER_PREFERENCES.join(' | ')}（預設讀 PLAYPILOT_BROWSER，否則 auto）`)
  .option('--no-cursor', 'headed 模式不顯示假游標與點擊波紋')
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: {
      headed: boolean;
      idleMinutes: string;
      auth?: string;
      browser?: string;
      cursor: boolean;
      json: boolean;
    }) => {
    try {
      const idleMinutes = Number(opts.idleMinutes);
      if (Number.isNaN(idleMinutes) || idleMinutes < 0) {
        throw new Error('--idle-minutes 必須為大於等於 0 的數字');
      }
      const startOpts: StartDaemonOptions = { headed: opts.headed, idleMinutes, cursor: opts.cursor };
      if (opts.auth !== undefined) {
        startOpts.authProfile = opts.auth;
      }
      if (opts.browser !== undefined) {
        startOpts.browser = parseBrowserPreference(opts.browser);
      }
      const { started } = await ensureDaemon(startOpts);
      const status = await sendCommand<StatusData>({ action: 'status' });
      if (opts.json) {
        printJson({ started, ...status });
      } else {
        const mode = status.headed ? 'headed' : 'headless';
        const stateText = started ? '已啟動' : '已在執行中';
        const authText = opts.auth ? `, auth: ${opts.auth}` : '';
        process.stdout.write(`PlayPilot ${stateText} (PID: ${status.pid}, mode: ${mode}${authText})\n`);
      }
    } catch (err) {
      handleError(err);
    }
    },
  );

program
  .command('stop')
  .description('關閉背景瀏覽器 Daemon')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      if (!(await isDaemonRunning())) {
        if (opts.json) {
          printJson({ stopped: false, reason: 'not_running' });
        } else {
          process.stdout.write('PlayPilot 目前未啟動\n');
        }
        return;
      }
      await sendCommand({ action: 'stop' });
      if (opts.json) {
        printJson({ stopped: true });
      } else {
        process.stdout.write('PlayPilot 已關閉\n');
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('status')
  .description('查看目前瀏覽器狀態與錯誤統計')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      if (!(await isDaemonRunning())) {
        if (opts.json) {
          printJson({ running: false });
        } else {
          process.stdout.write('狀態: 未啟動\n');
        }
        return;
      }
      const status = await sendCommand<StatusData>({ action: 'status' });
      if (opts.json) {
        printJson(status);
      } else {
        const vp = status.viewport ? `${status.viewport.width}x${status.viewport.height}` : 'unknown';
        process.stdout.write(
          [
            `狀態: 執行中 (PID: ${status.pid}, mode: ${status.headed ? 'headed' : 'headless'}, browser: ${status.browser})`,
            `URL: ${status.url}`,
            `標題: ${status.title || '(無)'}`,
            `Viewport: ${vp}`,
            `錯誤統計: console errors=${status.consoleErrors}, warnings=${status.consoleWarnings}, network errors=${status.networkErrors}`,
          ].join('\n') + '\n',
        );
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('open <url>')
  .description('開啟指定網址（若 Daemon 未啟動會自動啟動）')
  .option('--wait-until <state>', '等待狀態：load | domcontentloaded | networkidle', 'load')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (url: string, opts: { waitUntil: WaitUntilState; json: boolean }) => {
    try {
      const data = await sendCommand<OpenData>(
        { action: 'open', url, waitUntil: opts.waitUntil },
        { autoStart: true },
      );
      if (opts.json) {
        printJson(data);
      } else {
        const statusStr = data.status !== null ? `HTTP ${data.status}` : 'N/A';
        process.stdout.write(
          [
            `已開啟: ${data.url} (${statusStr})`,
            `標題: ${data.title || '(無)'}`,
            `本次新增錯誤: console=${data.newConsoleErrors}, network=${data.newNetworkErrors}`,
          ].join('\n') + '\n',
        );
      }
    } catch (err) {
      handleError(err);
    }
  });

interface SnapshotCliOptions {
  interactive: boolean;
  scope?: string;
  viewport: boolean;
  limit: string;
  full: boolean;
  json: boolean;
}

program
  .command('snapshot')
  .description('萃取精簡頁面結構並為元素標註 @eN 編號')
  .option('-i, --interactive', '僅輸出可互動元素（最省 Token）', false)
  .option('--scope <target>', '只掃描指定區塊內的元素（CSS selector 或 @eN）')
  .option('--viewport', '只列出目前視窗可見範圍內的元素', false)
  .option('--limit <n>', '最多列出幾個元素（0 表示不限制）', String(DEFAULT_SNAPSHOT_LIMIT))
  .option('--full', '不截斷元素名稱、值與 href', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: SnapshotCliOptions) => {
    try {
      const request: { action: 'snapshot' } & SnapshotOptions = {
        action: 'snapshot',
        interactiveOnly: opts.interactive,
        viewportOnly: opts.viewport,
        limit: parseLimit(opts.limit, DEFAULT_SNAPSHOT_LIMIT),
      };
      if (opts.scope) request.scope = opts.scope;
      const data = await sendCommand<SnapshotData>(request);
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`${formatSnapshotText(data, { full: opts.full })}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('click <target>')
  .description('點擊指定元素（支援 @eN 編號或 CSS selector）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<ActionResultData>({ action: 'click', target });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`點擊 ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('fill <target> <value>')
  .description('在指定輸入框填入文字（支援 @eN 編號或 CSS selector）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, value: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<ActionResultData>({ action: 'fill', target, value });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`填寫 ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('select <target> <value>')
  .description('選擇下拉選單項目（支援 @eN 編號或 CSS selector）')
  .option('--by-label', '依顯示文字（label）而非 option value 選擇', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, value: string, opts: { byLabel: boolean; json: boolean }) => {
    try {
      const data = await sendCommand<ActionResultData>({
        action: 'select',
        target,
        value,
        byLabel: opts.byLabel,
      });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`選擇 ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('checkbox <target>')
  .description('勾選或取消勾選核取方塊／單選按鈕（支援 @eN 編號或 CSS selector）')
  .option('--uncheck', '改為取消勾選', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { uncheck: boolean; json: boolean }) => {
    try {
      const checked = !opts.uncheck;
      const data = await sendCommand<ActionResultData>({
        action: 'set-checked',
        target,
        checked,
      });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`${checked ? '勾選' : '取消勾選'} ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('hover <target>')
  .description('將滑鼠懸停於指定元素（支援 @eN 編號或 CSS selector）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<ActionResultData>({ action: 'hover', target });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`懸停 ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('upload <target> <files...>')
  .description('對檔案輸入框上傳一或多個檔案（支援 @eN 編號或 CSS selector）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, files: string[], opts: { json: boolean }) => {
    try {
      const resolvedFiles = files.map((filePath) => path.resolve(filePath));
      const data = await sendCommand<ActionResultData>({
        action: 'upload',
        target,
        files: resolvedFiles,
      });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`上傳檔案至 ${target} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('viewport [width] [height]')
  .description('設定瀏覽器視窗尺寸（例如 390 844、390x844，或使用 --mobile / --tablet / --desktop）')
  .option('--mobile', '切換為手機尺寸（390x844）', false)
  .option('--tablet', '切換為平板尺寸（768x1024）', false)
  .option('--desktop', '切換為桌機尺寸（1440x900）', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (
      width: string | undefined,
      height: string | undefined,
      opts: { mobile: boolean; tablet: boolean; desktop: boolean; json: boolean },
    ) => {
      try {
        const size = parseViewportArgs(width, height, {
          mobile: opts.mobile,
          tablet: opts.tablet,
          desktop: opts.desktop,
        });
        const data = await sendCommand<ViewportData>({
          action: 'viewport',
          width: size.width,
          height: size.height,
        });
        if (opts.json) {
          printJson(data);
        } else {
          process.stdout.write(`Viewport 已設定為 ${data.width}x${data.height}\n`);
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('press <key>')
  .description('送出鍵盤按鍵（例如 Enter、Escape、Tab）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (key: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<ActionResultData>({ action: 'press', key });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult(`按鍵 ${key} `, data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('wait [target]')
  .description('等待指定毫秒數、元素可見（@eN / selector）或文字出現')
  .option('--text <text>', '等待頁面上出現指定文字')
  .option('--timeout <ms>', '最長等待毫秒數', '15000')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string | undefined, opts: { text?: string; timeout: string; json: boolean }) => {
    try {
      const timeoutMs = Number(opts.timeout);
      if (Number.isNaN(timeoutMs) || timeoutMs <= 0) {
        throw new Error('--timeout 必須為正整數');
      }
      const payload: {
        action: 'wait';
        target?: string;
        text?: string;
        ms?: number;
        timeoutMs: number;
      } = { action: 'wait', timeoutMs };

      if (opts.text !== undefined) {
        payload.text = opts.text;
      } else if (target !== undefined) {
        if (/^\d+$/.test(target)) {
          payload.ms = Number(target);
        } else {
          payload.target = target;
        }
      } else {
        throw new Error('請指定等待毫秒數、元素目標或 --text <文字>');
      }

      const data = await sendCommand<ActionResultData>(payload, {
        timeoutMs: Math.max(timeoutMs + 5_000, 35_000),
      });
      if (opts.json) {
        printJson(data);
      } else {
        printActionResult('等待', data);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('eval <expression>')
  .description('在當前頁面執行 JavaScript 表達式或函式並回傳結果')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (expression: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<EvalData>({ action: 'eval', expression });
      if (opts.json) {
        printJson(data);
      } else if (typeof data.result === 'string') {
        process.stdout.write(`${data.result}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(data.result)}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('screenshot [path]')
  .description('對當前頁面截圖並輸出檔案路徑')
  .option('--full', '截取完整捲動頁面', false)
  .option('--mark', '在截圖上以紅圈標記最後一次互動（click/fill/hover 等）的位置', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (targetPath: string | undefined, opts: { full: boolean; mark: boolean; json: boolean }) => {
    try {
      const payload: { action: 'screenshot'; path?: string; fullPage: boolean; mark?: boolean } = {
        action: 'screenshot',
        fullPage: opts.full,
      };
      if (opts.mark) {
        payload.mark = true;
      }
      if (targetPath !== undefined) {
        payload.path = targetPath;
      }
      const data = await sendCommand<ScreenshotData>(payload);
      if (opts.json) {
        printJson(data);
      } else {
        const markNote =
          data.marked === undefined ? '' : data.marked ? ' (已標記最後互動位置)' : ' (未標記：尚無互動或頁面已變更)';
        process.stdout.write(`截圖已儲存: ${data.path}${markNote}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('console')
  .description('查看頁面 Console 訊息與 JS 例外')
  .option('--level <level>', '過濾等級：all | warn | error', 'all')
  .option('--limit <n>', '最多列出最近幾組（重複訊息合併計算；0 表示不限制）', String(DEFAULT_LOG_LIMIT))
  .option('--full', '輸出完整訊息與 stack，不合併重複項', false)
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { level: ConsoleFilterLevel; limit: string; full: boolean; clear: boolean; json: boolean }) => {
    try {
      const limit = parseLimit(opts.limit, DEFAULT_LOG_LIMIT);
      const entries = await sendCommand<ConsoleEntry[]>({
        action: 'console',
        level: opts.level,
        clear: opts.clear,
      });
      if (opts.json) {
        printJson(takeLast(entries, limit));
      } else if (entries.length === 0) {
        process.stdout.write('(無 Console 紀錄)\n');
      } else {
        writeLines(formatConsoleLines(entries, { limit, full: opts.full }));
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('network')
  .description('查看網路請求紀錄')
  .option('--failed', '只顯示失敗或 HTTP >= 400 的請求', false)
  .option('--limit <n>', '最多列出最近幾組（重複請求合併計算；0 表示不限制）', String(DEFAULT_LOG_LIMIT))
  .option('--full', '輸出完整 URL（含 query string），不合併重複項', false)
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { failed: boolean; limit: string; full: boolean; clear: boolean; json: boolean }) => {
    try {
      const limit = parseLimit(opts.limit, DEFAULT_LOG_LIMIT);
      const entries = await sendCommand<NetworkEntry[]>({
        action: 'network',
        failedOnly: opts.failed,
        clear: opts.clear,
      });
      if (opts.json) {
        printJson(takeLast(entries, limit));
      } else if (entries.length === 0) {
        process.stdout.write('(無網路請求紀錄)\n');
      } else {
        writeLines(formatNetworkLines(entries, { limit, full: opts.full }));
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('check')
  .description('一鍵健康檢查（Console 錯誤與失敗網路請求）')
  .option('--limit <n>', '每類錯誤最多列出最近幾組（0 表示不限制）', String(DEFAULT_LOG_LIMIT))
  .option('--full', '輸出完整訊息與 URL，不合併重複項', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { limit: string; full: boolean; json: boolean }) => {
    try {
      const limit = parseLimit(opts.limit, DEFAULT_LOG_LIMIT);
      const data = await sendCommand<CheckData>({ action: 'check' });
      if (opts.json) {
        const consoleErrors = takeLast(data.consoleErrors, limit);
        const networkErrors = takeLast(data.networkErrors, limit);
        printJson({
          ...data,
          consoleErrors,
          networkErrors,
          consoleErrorsTotal: data.consoleErrors.length,
          networkErrorsTotal: data.networkErrors.length,
        });
      } else {
        const badge = data.ok ? 'PASS' : 'FAIL';
        process.stdout.write(
          [
            `[${badge}] ${data.url}`,
            `標題: ${data.title || '(無)'}`,
            `Console 錯誤: ${data.consoleErrors.length}`,
            `Network 錯誤: ${data.networkErrors.length}`,
          ].join('\n') + '\n',
        );
        const formatOpts = { limit, full: opts.full };
        writeLines(formatConsoleLines(data.consoleErrors, formatOpts).map((line) => `  - ${line}`));
        writeLines(formatNetworkLines(data.networkErrors, formatOpts).map((line) => `  - ${line}`));
      }
      if (!data.ok) {
        process.exitCode = 1;
      }
    } catch (err) {
      handleError(err);
    }
  });

const eventsCmd = program
  .command('events')
  .description('監聽並查詢全域事件佇列（window.<name>.push）')
  .option('--queue <name>', '只顯示指定全域事件佇列名稱')
  .option('--event <name>', '只顯示指定事件名稱')
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { queue?: string; event?: string; clear: boolean; json: boolean }) => {
    try {
      const payload: { action: 'events'; queue?: string; eventName?: string; clear: boolean } = {
        action: 'events',
        clear: opts.clear,
      };
      if (opts.queue !== undefined) payload.queue = opts.queue;
      if (opts.event !== undefined) payload.eventName = opts.event;
      const entries = await sendCommand<QueueEventEntry[]>(payload);
      if (opts.json) {
        printJson(entries);
      } else if (entries.length === 0) {
        process.stdout.write('(無全域事件紀錄)\n');
      } else {
        for (const e of entries) {
          const ev = e.eventName ? ` (${e.eventName})` : '';
          process.stdout.write(`[${e.queue}${ev}] ${JSON.stringify(e.payload)}\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

eventsCmd
  .command('watch <names...>')
  .description('註冊要即時監聽的 window 全域事件陣列名稱（頁面跳轉前亦保留紀錄）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (names: string[], opts: { json: boolean }) => {
    try {
      const data = await sendCommand<WatchQueueData>(
        { action: 'watch-queue', names },
        { autoStart: true },
      );
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已啟用全域事件佇列監聽: ${data.queues.join(', ')}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('ga4')
  .description('查看並解析 GA4 /g/collect 網路請求事件')
  .option('--event <name>', '只顯示指定事件名稱（en 參數）')
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { event?: string; clear: boolean; json: boolean }) => {
    try {
      const payload: { action: 'ga4'; eventName?: string; clear: boolean } = {
        action: 'ga4',
        clear: opts.clear,
      };
      if (opts.event !== undefined) payload.eventName = opts.event;
      const entries = await sendCommand<Ga4EventEntry[]>(payload);
      if (opts.json) {
        printJson(entries);
      } else if (entries.length === 0) {
        process.stdout.write('(無 GA4 請求紀錄)\n');
      } else {
        for (const e of entries) {
          const tid = e.measurementId ? ` [${e.measurementId}]` : '';
          process.stdout.write(`[GA4${tid}] ${e.eventName} ${JSON.stringify(e.params)}\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

const interceptCmd = program
  .command('intercept')
  .description('設定與查看頁面跳轉／新分頁（popup）攔截');

interceptCmd
  .command('set')
  .description('設定導覽跳轉與新分頁攔截模式')
  .option('--navigation <mode>', '導覽攔截：off | all | external | URL pattern（子字串或 /regex/）')
  .option('--popup <mode>', '新分頁攔截：off | block | allow')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { navigation?: string; popup?: PopupInterceptMode; json: boolean }) => {
    try {
      if (opts.navigation === undefined && opts.popup === undefined) {
        throw new Error('請至少指定 --navigation 或 --popup');
      }
      const payload: {
        action: 'intercept-set';
        navigation?: string;
        popup?: PopupInterceptMode;
      } = { action: 'intercept-set' };
      if (opts.navigation !== undefined) payload.navigation = opts.navigation;
      if (opts.popup !== undefined) payload.popup = opts.popup;
      const data = await sendCommand<InterceptConfig>(payload, { autoStart: true });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已設定攔截規則: navigation=${data.navigation}, popup=${data.popup}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

interceptCmd
  .command('status')
  .description('查看目前的跳轉與新分頁攔截設定')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      const data = await sendCommand<InterceptConfig>({ action: 'intercept-status' });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`攔截規則: navigation=${data.navigation}, popup=${data.popup}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

interceptCmd
  .command('list')
  .description('查看已攔截或記錄到的跳轉與新分頁目標 URL')
  .option('--kind <kind>', '過濾類型：navigation | popup')
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { kind?: InterceptedKind; clear: boolean; json: boolean }) => {
    try {
      if (opts.kind !== undefined && opts.kind !== 'navigation' && opts.kind !== 'popup') {
        throw new Error('--kind 只允許 navigation 或 popup');
      }
      const payload: { action: 'intercept-list'; kind?: InterceptedKind; clear: boolean } = {
        action: 'intercept-list',
        clear: opts.clear,
      };
      if (opts.kind !== undefined) payload.kind = opts.kind;
      const entries = await sendCommand<InterceptedNavEntry[]>(payload);
      if (opts.json) {
        printJson(entries);
      } else if (entries.length === 0) {
        process.stdout.write('(無跳轉或新分頁攔截紀錄)\n');
      } else {
        for (const e of entries) {
          const state = e.blocked ? 'BLOCKED' : 'ALLOWED';
          process.stdout.write(`[${e.kind.toUpperCase()}:${state}] ${e.targetUrl} (from ${e.fromUrl})\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

interceptCmd
  .command('off')
  .description('關閉所有跳轉與新分頁攔截')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      const data = await sendCommand<InterceptConfig>({
        action: 'intercept-set',
        navigation: 'off',
        popup: 'off',
      });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write('已關閉所有跳轉與新分頁攔截\n');
      }
    } catch (err) {
      handleError(err);
    }
  });

const assertCmd = program
  .command('assert')
  .description('執行斷言驗證（不符合時回傳非 0 exit code）');

assertCmd
  .command('url <pattern>')
  .description('驗證目前頁面 URL 符合指定子字串或 /regex/')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (pattern: string, opts: { json: boolean }) => {
    await runAssertCli({ type: 'url', pattern }, opts.json);
  });

assertCmd
  .command('text <text>')
  .description('驗證頁面或指定元素包含指定文字')
  .option('--target <selector>', '限定檢查指定元素（@eN 或 CSS selector）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (text: string, opts: { target?: string; json: boolean }) => {
    const spec: Extract<AssertSpec, { type: 'text' }> = { type: 'text', text };
    if (opts.target !== undefined) spec.target = opts.target;
    await runAssertCli(spec, opts.json);
  });

assertCmd
  .command('visible <target>')
  .description('驗證指定元素為可見狀態')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { json: boolean }) => {
    await runAssertCli({ type: 'visible', target }, opts.json);
  });

assertCmd
  .command('hidden <target>')
  .description('驗證指定元素為隱藏或不存在狀態')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { json: boolean }) => {
    await runAssertCli({ type: 'hidden', target }, opts.json);
  });

assertCmd
  .command('value <target> <expected>')
  .description('驗證輸入框或下拉選單目前的值符合預期')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, expected: string, opts: { json: boolean }) => {
    await runAssertCli({ type: 'value', target, expected }, opts.json);
  });

assertCmd
  .command('no-errors')
  .description('驗證目前無任何 Console 或 Network 錯誤')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    await runAssertCli({ type: 'noErrors' }, opts.json);
  });

assertCmd
  .command('events')
  .description('驗證全域事件佇列紀錄符合條件')
  .option('--queue <name>', '限定全域事件佇列名稱')
  .option('--event <name>', '限定事件名稱')
  .option('--count <n>', '驗證符合筆數必須剛好為 n')
  .option('--match <json>', '部分比對 payload 欄位的 JSON 物件（字串支援 /regex/）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: { queue?: string; event?: string; count?: string; match?: string; json: boolean }) => {
      try {
        const spec: Extract<AssertSpec, { type: 'events' }> = { type: 'events' };
        if (opts.queue !== undefined) spec.queue = opts.queue;
        if (opts.event !== undefined) spec.event = opts.event;
        const count = parseOptionalCount(opts.count);
        if (count !== undefined) spec.count = count;
        const match = parseOptionalJsonMatch(opts.match);
        if (match !== undefined) spec.match = match;
        await runAssertCli(spec, opts.json);
      } catch (err) {
        handleError(err);
      }
    },
  );

assertCmd
  .command('ga4 <event>')
  .description('驗證 GA4 /g/collect 事件與參數符合條件')
  .option('--count <n>', '驗證符合筆數必須剛好為 n')
  .option('--match <json>', '部分比對 GA4 事件參數的 JSON 物件（字串支援 /regex/）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (event: string, opts: { count?: string; match?: string; json: boolean }) => {
    try {
      const spec: Extract<AssertSpec, { type: 'ga4' }> = { type: 'ga4', event };
      const count = parseOptionalCount(opts.count);
      if (count !== undefined) spec.count = count;
      const match = parseOptionalJsonMatch(opts.match);
      if (match !== undefined) spec.match = match;
      await runAssertCli(spec, opts.json);
    } catch (err) {
      handleError(err);
    }
  });

assertCmd
  .command('intercepted-url <pattern>')
  .description('驗證已攔截的導覽跳轉目標 URL 符合指定子字串或 /regex/')
  .option('--count <n>', '驗證符合筆數必須剛好為 n')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (pattern: string, opts: { count?: string; json: boolean }) => {
    try {
      const spec: Extract<AssertSpec, { type: 'interceptedUrl' }> = {
        type: 'interceptedUrl',
        pattern,
      };
      const count = parseOptionalCount(opts.count);
      if (count !== undefined) spec.count = count;
      await runAssertCli(spec, opts.json);
    } catch (err) {
      handleError(err);
    }
  });

assertCmd
  .command('popup-url <pattern>')
  .description('驗證已攔截的新分頁（popup）目標 URL 符合指定子字串或 /regex/')
  .option('--count <n>', '驗證符合筆數必須剛好為 n')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (pattern: string, opts: { count?: string; json: boolean }) => {
    try {
      const spec: Extract<AssertSpec, { type: 'popupUrl' }> = {
        type: 'popupUrl',
        pattern,
      };
      const count = parseOptionalCount(opts.count);
      if (count !== undefined) spec.count = count;
      await runAssertCli(spec, opts.json);
    } catch (err) {
      handleError(err);
    }
  });

function collectVarOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseVarPairs(pairs: string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`無效的 --var 參數 "${pair}"，格式應為 KEY=VALUE`);
    }
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1);
    vars[key] = val;
  }
  return vars;
}

program
  .command('run <script>')
  .description('執行 YAML 測試腳本（失敗時自動截圖並收集現場證據）')
  .option('--var <key=value>', '注入腳本變數（可重複指定，優先於環境變數）', collectVarOption, [])
  .option('--headed', '若 Daemon 尚未啟動，以有視窗模式啟動', false)
  .option('--no-evidence', '失敗時不自動截圖與收集現場摘要')
  .option('--json', '以 JSON 格式輸出執行報告', false)
  .action(
    async (
      scriptPath: string,
      opts: { var: string[]; headed: boolean; evidence: boolean; json: boolean },
    ) => {
      try {
        const resolvedPath = path.resolve(scriptPath);
        const content = await fs.readFile(resolvedPath, 'utf8');
        const cliVars = parseVarPairs(opts.var);
        const mergedEnv: Record<string, string | undefined> = { ...process.env, ...cliVars };
        const script = parseTestScript(content, mergedEnv, path.basename(resolvedPath));
        const report = await executeTestScript(script, {
          scriptDir: path.dirname(resolvedPath),
          headed: opts.headed,
          captureEvidenceOnFail: opts.evidence,
        });
        if (opts.json) {
          printJson(report);
        } else {
          process.stdout.write(`${formatRunReportText(report)}\n`);
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('doctor')
  .description('檢查執行環境：Node、瀏覽器來源、狀態目錄與 daemon')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      const report = await runDoctor();
      if (opts.json) {
        printJson(report);
      } else {
        process.stdout.write(`${formatDoctorText(report)}\n`);
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('install-browser')
  .description('下載 PlayPilot 使用的 Playwright Chromium（安裝至目前的瀏覽器目錄）')
  .option('--force', '即使已安裝也重新下載', false)
  .action(async (opts: { force: boolean }) => {
    try {
      process.stdout.write(`安裝目錄: ${getBrowsersPath()}\n`);
      const args = [getPlaywrightCliPath(), 'install', 'chromium'];
      if (opts.force) args.push('--force');
      const code = await new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });
        child.once('error', reject);
        child.once('exit', (exitCode) => resolve(exitCode ?? 1));
      });
      if (code !== 0) {
        throw new Error(`Chromium 安裝失敗（exit code ${code}），請確認網路連線後重試`);
      }
      process.stdout.write('Chromium 安裝完成，可執行 playpilot doctor 確認\n');
    } catch (err) {
      handleError(err);
    }
  });

const authCmd = program.command('auth').description('管理瀏覽器登入態（storageState）');

authCmd
  .command('save <name>')
  .description('將目前瀏覽器登入態儲存為指定名稱')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (name: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<AuthSaveData>({ action: 'auth-save', name });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已儲存登入態 "${data.name}" 至 ${data.path}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

authCmd
  .command('load <name>')
  .description('載入指定登入態（會重建瀏覽器 Context）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (name: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<AuthLoadData>({ action: 'auth-load', name }, { autoStart: true });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已載入登入態 "${data.name}"\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

authCmd
  .command('list')
  .description('列出已儲存的登入態名稱')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      const data = await sendCommand<AuthListData>({ action: 'auth-list' }, { autoStart: true });
      if (opts.json) {
        printJson(data);
      } else if (data.profiles.length === 0) {
        process.stdout.write('(尚未儲存任何登入態)\n');
      } else {
        for (const profile of data.profiles) {
          process.stdout.write(`${profile}\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

authCmd
  .command('delete <name>')
  .description('刪除指定登入態')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (name: string, opts: { json: boolean }) => {
    try {
      const data = await sendCommand<AuthDeleteData>({ action: 'auth-delete', name }, { autoStart: true });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已刪除登入態 "${data.name}"\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

await program.parseAsync(process.argv);
