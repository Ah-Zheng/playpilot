#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  BROWSER_PREFERENCES,
  buildDefaultScreenshotPath,
  CLEAR_TARGETS,
  filterNetLogRequests,
  parseBrowserPreference,
  parsePerfPreset,
  PERF_PRESETS,
  readNetLogFiles,
  resolveNetLogTargets,
  SCREENSHOT_DIR_ENV_VAR,
  type BrowserPreference,
  type ClearTarget,
} from '@playpilot/shared';
import { initTestVault, runPlaywrightTests } from '@playpilot/test/runner';
import { Command } from 'commander';
import { ensureDaemon, isDaemonRunning, sendCommand, type StartDaemonOptions } from './client.js';
import { formatSnapshotText } from './daemon/snapshot.js';
import {
  DEFAULT_LOG_LIMIT,
  DEFAULT_SNAPSHOT_LIMIT,
  formatConsoleLines,
  formatGa4JsonEntries,
  formatNetLogLines,
  formatNetworkLines,
  formatNetworkTimelineLines,
  parseLimit,
  takeLast,
} from './format.js';
import { formatPerfText } from './perf/format.js';
import { runPerfAudit, type PerfAuditOptions } from './perf/runner.js';
import { formatDoctorText, getBrowsersPath, getPlayPilotVersion, getPlaywrightCliPath, runDoctor } from './doctor.js';
import { resolveFillInputValue, SAFE_FILL_ENV_PREFIX } from './input.js';
import {
  assertScriptExists,
  buildUninstallPlan,
  buildUpdatePlan,
  compareVersions,
  fetchLatestVersion,
  resolvePortableInstall,
  resolveUpdateSource,
  runScript,
} from './selfManage.js';
import {
  applyClaudeSettings,
  formatApplyClaudeSettingsText,
  type ClaudeConfigScope,
} from './claudeConfig.js';
import {
  parseViewportArgs,
  type ActionResultData,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ClearData,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type MarkData,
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
  const lines = [
    `${verb}完成`,
    `URL: ${data.url}`,
    `本次新增錯誤: console=${data.newConsoleErrors}, network=${data.newNetworkErrors}`,
  ];
  if (data.screenshotBefore) {
    const markNote =
      data.screenshotBefore.marked === undefined
        ? ''
        : data.screenshotBefore.marked
          ? ' (已標記目標位置)'
          : ' (未標記)';
    lines.push(`點擊前截圖: ${data.screenshotBefore.path}${markNote}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

program
  .command('start')
  .description('啟動背景瀏覽器 Daemon')
  .option('--headed', '以有視窗模式啟動（適合手動登入或除錯）', false)
  .option('--idle-minutes <minutes>', '無操作自動關閉分鐘數（0 表示不自動關閉）', '15')
  .option('--auth <name>', '啟動時自動載入已儲存的登入態')
  .option('--browser <source>', `瀏覽器來源：${BROWSER_PREFERENCES.join(' | ')}（預設讀 PLAYPILOT_BROWSER，否則 auto）`)
  .option('--mobile', '以完整手機裝置模擬啟動（390x844、isMobile、hasTouch、直向）', false)
  .option('--locale <tag>', '指定瀏覽器語系（例如 zh-TW、en-US；未指定時讀取 PLAYPILOT_LOCALE）')
  .option('--no-cursor', 'headed 模式不顯示假游標與點擊波紋')
  .option('--netlog', '啟用 Chromium NetLog（寫入 ~/.playpilot/netlog/），可觀測頁面卸載時送出的請求（僅 Chromium 系列）', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: {
      headed: boolean;
      idleMinutes: string;
      auth?: string;
      browser?: string;
      mobile: boolean;
      locale?: string;
      cursor: boolean;
      netlog: boolean;
      json: boolean;
    }) => {
    try {
      const idleMinutes = Number(opts.idleMinutes);
      if (Number.isNaN(idleMinutes) || idleMinutes < 0) {
        throw new Error('--idle-minutes 必須為大於等於 0 的數字');
      }
      const startOpts: StartDaemonOptions = {
        headed: opts.headed,
        idleMinutes,
        cursor: opts.cursor,
        mobile: opts.mobile,
        netlog: opts.netlog,
      };
      if (opts.auth !== undefined) {
        startOpts.authProfile = opts.auth;
      }
      if (opts.browser !== undefined) {
        startOpts.browser = parseBrowserPreference(opts.browser);
      }
      if (opts.locale !== undefined) {
        startOpts.locale = opts.locale;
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
        if (status.netlog) {
          process.stdout.write(`NetLog: ${status.netlog}\n`);
        }
      }
      if (opts.netlog && !status.netlog) {
        process.stderr.write('注意：Daemon 已在執行且未啟用 NetLog，請先 playpilot stop 再以 --netlog 啟動\n');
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
            ...(status.netlog ? [`NetLog: ${status.netlog}`] : []),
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
  .option('--screenshot-before <path>', '點擊前截圖並儲存至指定路徑（避免點擊後版面位移導致標記過時）')
  .option('--mark', '搭配 --screenshot-before 使用：在目標元素位置畫上紅圈標記', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (target: string, opts: { screenshotBefore?: string; mark: boolean; json: boolean }) => {
    try {
      const payload: { action: 'click'; target: string; screenshotBefore?: string; mark?: boolean } = {
        action: 'click',
        target,
      };
      if (opts.screenshotBefore !== undefined) {
        payload.screenshotBefore = path.resolve(opts.screenshotBefore);
        if (opts.mark) {
          payload.mark = true;
        }
      }
      const data = await sendCommand<ActionResultData>(payload);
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
  .command('fill <target> [value]')
  .description(
    `在指定輸入框填入文字（支援 @eN / CSS selector，敏感值可用 --from-env ${SAFE_FILL_ENV_PREFIX}* 或 --stdin）`,
  )
  .option(
    '--from-env <var>',
    `從 ${SAFE_FILL_ENV_PREFIX}* 環境變數讀取要填入的值（避免機密出現在程序參數且防止讀取任意系統密鑰）`,
  )
  .option('--stdin', '從標準輸入讀取要填入的值（自動去除結尾單一換行，上限 1MB）', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (
      target: string,
      directValue: string | undefined,
      opts: { fromEnv?: string; stdin: boolean; json: boolean },
    ) => {
      try {
        const value = await resolveFillInputValue(directValue, opts);
        const data = await sendCommand<ActionResultData>({ action: 'fill', target, value });
        if (opts.json) {
          printJson(data);
        } else {
          printActionResult(`填寫 ${target} `, data);
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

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
        const vpPayload: { action: 'viewport'; width: number; height: number; mobile?: boolean } = {
          action: 'viewport',
          width: size.width,
          height: size.height,
        };
        if (opts.mobile) {
          vpPayload.mobile = true;
        } else if (opts.desktop) {
          vpPayload.mobile = false;
        }
        const data = await sendCommand<ViewportData>(vpPayload);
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
  .option('--mark-target <target>', '在截圖上以紅圈標記指定目標元素（@eN / CSS selector）的即時位置')
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (
      targetPath: string | undefined,
      opts: { full: boolean; mark: boolean; markTarget?: string; json: boolean },
    ) => {
      try {
        const payload: {
          action: 'screenshot';
          path?: string;
          fullPage: boolean;
          mark?: boolean;
          markTarget?: string;
        } = {
          action: 'screenshot',
          fullPage: opts.full,
        };
        if (opts.markTarget !== undefined) {
          payload.mark = true;
          payload.markTarget = opts.markTarget;
        } else if (opts.mark) {
          payload.mark = true;
        }
        if (targetPath !== undefined) {
          payload.path = path.resolve(targetPath);
        } else {
          const envScreenshotDir = process.env[SCREENSHOT_DIR_ENV_VAR]?.trim();
          if (envScreenshotDir) {
            payload.path = buildDefaultScreenshotPath(path.resolve(envScreenshotDir));
          }
        }
        const data = await sendCommand<ScreenshotData>(payload);
        if (opts.json) {
          printJson(data);
        } else {
          const markLabel =
            opts.markTarget !== undefined ? `已標記 ${opts.markTarget}` : '已標記最後互動位置';
          const markNote =
            data.marked === undefined
              ? ''
              : data.marked
                ? ` (${markLabel})`
                : ' (未標記：尚無互動或頁面已變更)';
          process.stdout.write(`截圖已儲存: ${data.path}${markNote}\n`);
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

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
  .option('--api', '只顯示 API 請求（fetch / xhr，排除靜態資源與 OPTIONS preflight）', false)
  .option('--first-party', '只顯示與目前頁面同站的請求', false)
  .option('--filter <pattern>', '只顯示 URL 符合子字串或 /regex/ 的請求（可重複指定，符合任一即顯示）', collectOption, [])
  .option('--ignore <pattern>', '排除符合子字串或 /regex/ 的請求（可重複指定）', collectOption, [])
  .option('--timeline', '以時間軸模式依發起順序與操作步驟分段顯示（不合併重複項，預設不限制筆數）', false)
  .option('--limit <n>', '最多列出最近幾組／幾筆（0 表示不限制；一般模式預設 20，--timeline 預設 0）')
  .option('--full', '輸出完整 URL（含 query string），不合併重複項', false)
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: {
      failed: boolean;
      api: boolean;
      firstParty: boolean;
      filter: string[];
      ignore: string[];
      timeline: boolean;
      limit?: string;
      full: boolean;
      clear: boolean;
      json: boolean;
    }) => {
      try {
        const defaultLimit = opts.timeline ? 0 : DEFAULT_LOG_LIMIT;
        const limit = parseLimit(opts.limit, defaultLimit);
        const payload: {
          action: 'network';
          failedOnly: boolean;
          apiOnly?: boolean;
          firstParty?: boolean;
          filter?: string[];
          ignore?: string[];
          timeline?: boolean;
          clear: boolean;
        } = {
          action: 'network',
          failedOnly: opts.failed,
          clear: opts.clear,
        };
        if (opts.api) payload.apiOnly = true;
        if (opts.firstParty) payload.firstParty = true;
        if (opts.filter.length > 0) payload.filter = opts.filter;
        if (opts.ignore.length > 0) payload.ignore = opts.ignore;
        if (opts.timeline) payload.timeline = true;

        const entries = await sendCommand<NetworkEntry[]>(payload);
        if (opts.json) {
          printJson(takeLast(entries, limit));
        } else if (entries.length === 0) {
          process.stdout.write('(無網路請求紀錄)\n');
        } else if (opts.timeline) {
          writeLines(formatNetworkTimelineLines(entries, { limit, full: opts.full }));
        } else {
          writeLines(formatNetworkLines(entries, { limit, full: opts.full }));
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('netlog')
  .description('解析 Chromium NetLog（需以 start --netlog 或 test --netlog 啟用），可看到頁面卸載時送出的 beacon／keepalive')
  .option('--filter <pattern>', '只顯示 URL 符合子字串或 /regex/ 的請求（例如 g/collect）')
  .option('--file <path>', '指定 ~/.playpilot/netlog/ 內的檔案或目錄（預設為目前 Daemon 的 NetLog）')
  .option('--limit <n>', '最多列出最近幾筆（0 表示不限制）', String(DEFAULT_LOG_LIMIT))
  .option('--full', '輸出完整 URL（含 query string）', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: { filter?: string; file?: string; limit: string; full: boolean; json: boolean }) => {
      try {
        const limit = parseLimit(opts.limit, DEFAULT_LOG_LIMIT);
        let files: string[];
        if (opts.file !== undefined) {
          files = await resolveNetLogTargets(opts.file);
        } else {
          const status = (await isDaemonRunning()) ? await sendCommand<StatusData>({ action: 'status' }) : null;
          if (!status?.netlog) {
            throw new Error(
              '目前 Daemon 未啟用 NetLog：請以 playpilot start --netlog 啟動，或以 --file 指定 ~/.playpilot/netlog/ 內的檔案',
            );
          }
          files = [status.netlog];
        }
        const requests = filterNetLogRequests(await readNetLogFiles(files), opts.filter);
        if (opts.json) {
          printJson(takeLast(requests, limit));
        } else if (requests.length === 0) {
          process.stdout.write('(無符合的 NetLog 請求紀錄)\n');
        } else {
          writeLines(formatNetLogLines(requests, { limit, full: opts.full }));
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('mark [label]')
  .description('設定或清除目前的操作步驟標記（用於為後續 API 請求分段）')
  .option('--clear', '清除手動標記，恢復由互動指令自動標記', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (label: string | undefined, opts: { clear: boolean; json: boolean }) => {
    try {
      const trimmed = label?.trim();
      if (!opts.clear && (!trimmed || trimmed.length === 0)) {
        throw new Error('請指定標記名稱，或使用 --clear 清除手動標記');
      }
      const payload: { action: 'mark'; label?: string } = { action: 'mark' };
      if (!opts.clear && trimmed) {
        payload.label = trimmed;
      }
      const data = await sendCommand<MarkData>(payload);
      if (opts.json) {
        printJson(data);
      } else if (opts.clear) {
        process.stdout.write('已清除手動步驟標記\n');
      } else {
        process.stdout.write(`已標記步驟: ${data.label}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('check')
  .description('一鍵健康檢查（Console 錯誤與失敗網路請求）')
  .option('--ignore <pattern>', '排除符合子字串或 /regex/ 的錯誤（可重複指定）', collectOption, [])
  .option('--first-party', '只檢查與當前頁面同 origin 的網路錯誤', false)
  .option('--limit <n>', '每類錯誤最多列出最近幾組（0 表示不限制）', String(DEFAULT_LOG_LIMIT))
  .option('--full', '輸出完整訊息與 URL，不合併重複項', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { ignore: string[]; firstParty: boolean; limit: string; full: boolean; json: boolean }) => {
    try {
      const limit = parseLimit(opts.limit, DEFAULT_LOG_LIMIT);
      const payload: { action: 'check'; ignore?: string[]; firstParty?: boolean } = { action: 'check' };
      if (opts.ignore.length > 0) payload.ignore = opts.ignore;
      if (opts.firstParty) payload.firstParty = true;
      const data = await sendCommand<CheckData>(payload);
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
        const headerLines = [
          `[${badge}] ${data.url}`,
          `標題: ${data.title || '(無)'}`,
          `Console 錯誤: ${data.consoleErrors.length}`,
          `Network 錯誤: ${data.networkErrors.length}`,
        ];
        if ((data.ignoredConsoleErrors ?? 0) > 0 || (data.ignoredNetworkErrors ?? 0) > 0) {
          headerLines.push(
            `已忽略: console=${data.ignoredConsoleErrors ?? 0}, network=${data.ignoredNetworkErrors ?? 0}`,
          );
        }
        process.stdout.write(headerLines.join('\n') + '\n');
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
  .description('查看並解析 GA4 /g/collect 事件（網路層＋頁面內攔截；同網域整頁跳轉前卸載送出的事件也會補回）')
  .option('--event <name>', '只顯示指定事件名稱（en 參數）')
  .option('--wait-for <n>', '等待符合條件的 GA4 事件達到至少 N 筆（適用於批次延遲送出）')
  .option('--timeout <ms>', '搭配 --wait-for 的最長等待毫秒數', '15000')
  .option('--full', '搭配 --json 時保留完整 /g/collect URL（預設省略以節省 Token）', false)
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (opts: {
      event?: string;
      waitFor?: string;
      timeout: string;
      full: boolean;
      clear: boolean;
      json: boolean;
    }) => {
      try {
        const payload: {
          action: 'ga4';
          eventName?: string;
          clear: boolean;
          waitFor?: number;
          timeoutMs?: number;
        } = {
          action: 'ga4',
          clear: opts.clear,
        };
        if (opts.event !== undefined) payload.eventName = opts.event;
        let ipcTimeoutMs: number | undefined;
        if (opts.waitFor !== undefined) {
          const count = Number(opts.waitFor);
          if (!Number.isInteger(count) || count <= 0) {
            throw new Error('--wait-for 必須為正整數');
          }
          const timeoutMs = Number(opts.timeout);
          if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
            throw new Error('--timeout 必須為正整數毫秒');
          }
          payload.waitFor = count;
          payload.timeoutMs = timeoutMs;
          ipcTimeoutMs = Math.max(timeoutMs + 5_000, 35_000);
        }
        const entries = await sendCommand<Ga4EventEntry[]>(
          payload,
          ipcTimeoutMs !== undefined ? { timeoutMs: ipcTimeoutMs } : {},
        );
        if (opts.json) {
          printJson(formatGa4JsonEntries(entries, opts.full));
        } else if (entries.length === 0) {
          process.stdout.write('(無 GA4 請求紀錄)\n');
        } else {
          for (const e of entries) {
            const tid = e.measurementId ? ` [${e.measurementId}]` : '';
            const via = e.source ? ` (${e.source}${e.transport ? `/${e.transport}` : ''})` : '';
            process.stdout.write(`[GA4${tid}] ${e.eventName} ${JSON.stringify(e.params)}${via}\n`);
          }
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('clear [targets...]')
  .description(`清空指定或全部已收集紀錄而不輸出（可選：${CLEAR_TARGETS.join(' | ')} | all）`)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (rawTargets: string[], opts: { json: boolean }) => {
    try {
      const validTargets = new Set<string>(CLEAR_TARGETS);
      const parsedTargets: ClearTarget[] = [];
      let clearAll = rawTargets.length === 0;
      for (const raw of rawTargets) {
        const normalized = raw.trim().toLowerCase();
        if (normalized === 'all') {
          clearAll = true;
          continue;
        }
        if (!validTargets.has(normalized)) {
          throw new Error(
            `不支援的清空目標 "${raw}"，可用項目：${CLEAR_TARGETS.join(', ')}, all`,
          );
        }
        parsedTargets.push(normalized as ClearTarget);
      }
      const payload: { action: 'clear'; targets?: ClearTarget[] } = { action: 'clear' };
      if (!clearAll) {
        payload.targets = parsedTargets;
      }
      const data = await sendCommand<ClearData>(payload);
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`已清空紀錄: ${data.cleared.join(', ')}\n`);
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

const testCmd = program
  .command('test [targets...]')
  .description('以 Playwright Test 執行外部知識庫 .spec.ts 腳本（零目標專案依賴）')
  .option('--auth <name>', '載入 ~/.playpilot/auth/<name>.json 作為登入態')
  .option('--base-url <url>', '設定測試的 baseURL（亦可透過 BASE_URL 環境變數）')
  .option('--headed', '以有視窗模式執行測試', false)
  .option('--no-cursor', 'headed 模式不顯示假游標與點擊波紋')
  .option('--viewport <WxH>', '設定裝置尺寸（例如 390x844）')
  .option('--mobile', '以完整手機裝置模擬執行（390x844、isMobile、hasTouch、直向）', false)
  .option('--locale <tag>', '指定瀏覽器語系（例如 zh-TW、en-US；未指定時讀取 PLAYPILOT_LOCALE）')
  .option('--browser <source>', `指定瀏覽器來源（${BROWSER_PREFERENCES.join(' | ')}）`)
  .option('--grep <pattern>', '只執行標題符合 pattern 的測試')
  .option('--timeout <ms>', '單一測試逾時毫秒數')
  .option('--trace', '失敗時保留 Playwright trace', false)
  .option('--netlog', '啟用 Chromium NetLog（每個 worker 一個檔案，寫入 ~/.playpilot/netlog/test-<時間>/，僅 Chromium 系列）', false)
  .option('--json', '以精簡 JSON 格式輸出測試報告', false)
  .action(
    async (
      targets: string[],
      opts: {
        auth?: string;
        baseUrl?: string;
        headed: boolean;
        cursor: boolean;
        viewport?: string;
        mobile: boolean;
        locale?: string;
        browser?: string;
        grep?: string;
        timeout?: string;
        trace: boolean;
        netlog: boolean;
        json: boolean;
      },
    ) => {
      try {
        if (!targets || targets.length === 0) {
          throw new Error('請指定要執行的 .spec.ts 檔案或目錄（例如 pp test ~/test-vault/checkout.spec.ts）');
        }
        const runOpts: Parameters<typeof runPlaywrightTests>[0] = {
          targets,
          headed: opts.headed,
          cursor: opts.headed && opts.cursor,
          mobile: opts.mobile,
          trace: opts.trace,
          json: opts.json,
        };
        if (opts.netlog) {
          runOpts.netlog = true;
          // 寫 stderr，避免污染 --json 的 stdout
          runOpts.onNetLogDir = (dir) => process.stderr.write(`NetLog: ${dir} （可用 playpilot netlog --file 解析）\n`);
        }
        if (opts.auth !== undefined) runOpts.auth = opts.auth;
        if (opts.baseUrl !== undefined) runOpts.baseUrl = opts.baseUrl;
        if (opts.viewport !== undefined) {
          runOpts.viewport = parseViewportArgs(opts.viewport);
        }
        if (opts.locale !== undefined) runOpts.locale = opts.locale;
        if (opts.browser !== undefined) {
          runOpts.browser = parseBrowserPreference(opts.browser);
        }
        if (opts.grep !== undefined) runOpts.grep = opts.grep;
        if (opts.timeout !== undefined) {
          const ms = Number(opts.timeout);
          if (!Number.isInteger(ms) || ms <= 0) {
            throw new Error('--timeout 必須為正整數毫秒');
          }
          runOpts.timeoutMs = ms;
        }
        const exitCode = await runPlaywrightTests(runOpts);
        if (exitCode !== 0) {
          process.exitCode = exitCode;
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

testCmd
  .command('init <dir>')
  .description('在外部測試知識庫建立極簡 tsconfig.json，提供 @playpilot/test 型別提示（無需 node_modules）')
  .option('--force', '若已存在 tsconfig.json 則覆寫', false)
  .action(async (dir: string, opts: { force: boolean }) => {
    try {
      const result = await initTestVault(dir, { force: opts.force });
      process.stdout.write(`已初始化測試知識庫型別設定: ${result.tsconfigPath}\n`);
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('perf <url>')
  .description('獨立啟動乾淨瀏覽器採集網頁載入效能（CWV、LCP 歸因、Navigation、Resources、Long Tasks）')
  .option('--preset <mode>', `裝置與節流預設檔：${PERF_PRESETS.join(' | ')}`, 'desktop')
  .option('--runs <n>', '重複量測次數（1-20；>1 時自動取中位數並附各次明細）', '1')
  .option('--wait-until <state>', '等待狀態：load | domcontentloaded | networkidle', 'load')
  .option('--settle-ms <ms>', '達 waitUntil 後額外等待毫秒數，以收齊晚出現的 LCP 與 CLS', '1500')
  .option('--timeout <ms>', '單次導覽逾時毫秒數', '30000')
  .option('--top <n>', '瓶頸資源清單（最慢／最大／第三方網域／Long Tasks）各列前 N 筆', '10')
  .option('--auth <name>', '載入已儲存的登入態（~/.playpilot/auth/<name>.json）')
  .option('--browser <source>', `瀏覽器來源：${BROWSER_PREFERENCES.join(' | ')}（預設讀 PLAYPILOT_BROWSER，否則 auto）`)
  .option('--coverage', '啟用 JS / CSS Coverage，分析未使用程式碼比例（會微幅增加量測開銷）', false)
  .option('--filmstrip', '擷取載入過程關鍵影格截圖並存於 ~/.playpilot/perf/', false)
  .option('--trace', '錄製 Chrome Performance Trace (.json) 並存於 ~/.playpilot/perf/', false)
  .option('--full', '純文字輸出時不截斷長 URL', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(
    async (
      url: string,
      opts: {
        preset: string;
        runs: string;
        waitUntil: string;
        settleMs: string;
        timeout: string;
        top: string;
        auth?: string;
        browser?: string;
        coverage: boolean;
        filmstrip: boolean;
        trace: boolean;
        full: boolean;
        json: boolean;
      },
    ) => {
      try {
        const waitUntil = opts.waitUntil as WaitUntilState;
        if (waitUntil !== 'load' && waitUntil !== 'domcontentloaded' && waitUntil !== 'networkidle') {
          throw new Error('--wait-until 只允許 load | domcontentloaded | networkidle');
        }
        const runs = Number(opts.runs);
        const settleMs = Number(opts.settleMs);
        const timeoutMs = Number(opts.timeout);
        const top = Number(opts.top);
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
          throw new Error('--timeout 必須為正整數毫秒');
        }
        const auditOpts: PerfAuditOptions = {
          url,
          preset: parsePerfPreset(opts.preset),
          runs,
          waitUntil,
          settleMs,
          timeoutMs,
          top,
          coverage: opts.coverage,
          filmstrip: opts.filmstrip,
          trace: opts.trace,
        };
        if (opts.auth !== undefined) {
          auditOpts.authProfile = opts.auth;
        }
        if (opts.browser !== undefined) {
          auditOpts.browser = parseBrowserPreference(opts.browser);
        }
        const report = await runPerfAudit(auditOpts);
        if (opts.json) {
          printJson(report);
        } else {
          process.stdout.write(`${formatPerfText(report, { full: opts.full })}\n`);
        }
      } catch (err) {
        handleError(err);
      }
    },
  );

program
  .command('doctor')
  .description('檢查執行環境：Node、瀏覽器來源、狀態目錄、daemon 與 Claude Code 設定')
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
  .command('setup-claude')
  .description('自動在 Claude Code 設定檔補齊 PlayPilot 所需的沙箱排除與權限設定')
  .option('--scope <scope>', '寫入範圍：user（~/.claude/settings.json）或 project（.claude/settings.local.json）', 'user')
  .option('--dry-run', '僅預覽將新增的設定，不實際寫入檔案', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { scope: string; dryRun: boolean; json: boolean }) => {
    try {
      if (opts.scope !== 'user' && opts.scope !== 'project') {
        throw new Error('--scope 只允許 user 或 project');
      }
      const result = await applyClaudeSettings({
        scope: opts.scope as ClaudeConfigScope,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        printJson(result);
      } else {
        process.stdout.write(`${formatApplyClaudeSettingsText(result)}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('install-browser')
  .description('下載 PlayPilot 使用的 Playwright 瀏覽器（chromium｜firefox｜webkit｜all，預設 chromium）')
  .argument('[engine]', '要安裝的引擎：chromium | firefox | webkit（Safari 引擎）| all', 'chromium')
  .option('--force', '即使已安裝也重新下載', false)
  .action(async (engine: string, opts: { force: boolean }) => {
    try {
      const engines = engine === 'all' ? ['chromium', 'firefox', 'webkit'] : [engine];
      const unsupported = engines.filter((name) => !['chromium', 'firefox', 'webkit'].includes(name));
      if (unsupported.length > 0) {
        throw new Error(`不支援的引擎 "${engine}"，可用值：chromium | firefox | webkit | all`);
      }
      process.stdout.write(`安裝目錄: ${getBrowsersPath()}\n`);
      const args = [getPlaywrightCliPath(), 'install', ...engines];
      if (opts.force) args.push('--force');
      const code = await new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });
        child.once('error', reject);
        child.once('exit', (exitCode) => resolve(exitCode ?? 1));
      });
      if (code !== 0) {
        throw new Error(`${engines.join('、')} 安裝失敗（exit code ${code}），請確認網路連線後重試`);
      }
      process.stdout.write(`${engines.join('、')} 安裝完成，可執行 playpilot doctor 確認\n`);
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('update')
  .description('更新 macOS 可攜包至發佈來源的最新版（沿用安裝時的來源與 lite/full 版本）')
  .option('--check', '只檢查是否有新版，不安裝', false)
  .option('--from <source>', '發佈來源（HTTPS 網址或共用資料夾），預設沿用安裝時的來源')
  .option('--force', '即使已是最新版也重新安裝', false)
  .option('-y, --yes', '安裝過程不詢問，全部採用建議值', false)
  .option('--json', '以 JSON 格式輸出（僅搭配 --check）', false)
  .action(async (opts: { check: boolean; from?: string; force: boolean; yes: boolean; json: boolean }) => {
    try {
      const install = await resolvePortableInstall();
      const source = resolveUpdateSource(install, opts.from);
      const current = getPlayPilotVersion();
      const latest = await fetchLatestVersion(source);
      const plan = buildUpdatePlan({
        install,
        currentVersion: current,
        latestVersion: latest,
        source,
        force: opts.force,
        assumeYes: opts.yes,
      });
      const updateAvailable = compareVersions(latest, current) > 0;
      if (opts.check) {
        if (opts.json) {
          printJson({ current, latest, updateAvailable, source });
        } else {
          process.stdout.write(
            updateAvailable
              ? `有新版可用：${current} → ${latest}，執行 playpilot update 更新\n`
              : `已是最新版（${current}）\n`,
          );
        }
        return;
      }
      if (!plan.needed) {
        process.stdout.write(`已是最新版（${current}），要重新安裝請加 --force\n`);
        return;
      }
      await assertScriptExists(
        plan.script,
        '此版本的可攜包未內附 get-playpilot.sh，請重跑一次一鍵安裝指令升級，之後即可使用 playpilot update',
      );
      process.stdout.write(`==> 更新 PlayPilot ${current} → ${latest}\n`);
      const code = await runScript(plan.script, plan.args, plan.env);
      if (code !== 0) {
        throw new Error(`更新失敗（exit code ${code}），目前版本 ${current} 未受影響時可直接重試`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('uninstall')
  .description('移除 macOS 可攜包（保留 ~/.playpilot 內的狀態與登入態）')
  .option('-y, --yes', '不詢問直接移除', false)
  .action(async (opts: { yes: boolean }) => {
    try {
      const install = await resolvePortableInstall();
      const plan = buildUninstallPlan(install);
      await assertScriptExists(plan.script, `可改為手動刪除 ${install.installRoot} 與 ~/.local/bin 下的 playpilot / pp 連結`);
      if (!opts.yes) {
        if (!process.stdin.isTTY) {
          throw new Error('非互動環境請加上 --yes 確認移除');
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = await rl.question(`確定要移除 ${install.installRoot} 的 PlayPilot 嗎？[y/N] `);
        rl.close();
        if (!/^y(es)?$/i.test(answer.trim())) {
          process.stdout.write('已取消\n');
          return;
        }
      }
      const code = await runScript(plan.script, plan.args, plan.env);
      if (code !== 0) {
        throw new Error(`移除失敗（exit code ${code}）`);
      }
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
