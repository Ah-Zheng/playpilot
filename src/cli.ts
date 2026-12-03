#!/usr/bin/env node
import { Command } from 'commander';
import { ensureDaemon, isDaemonRunning, sendCommand } from './client.js';
import { formatSnapshotText } from './daemon/snapshot.js';
import type {
  ActionResultData,
  AuthDeleteData,
  AuthListData,
  AuthLoadData,
  AuthSaveData,
  CheckData,
  ConsoleEntry,
  ConsoleFilterLevel,
  EvalData,
  NetworkEntry,
  OpenData,
  ScreenshotData,
  SnapshotData,
  StatusData,
  WaitUntilState,
} from './protocol.js';

const program = new Command();

program
  .name('playpilot')
  .description('輕量 Playwright 本機瀏覽器控制與網頁檢測 CLI')
  .version('0.1.0');

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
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

program
  .command('start')
  .description('啟動背景瀏覽器 Daemon')
  .option('--headed', '以有視窗模式啟動（適合手動登入或除錯）', false)
  .option('--idle-minutes <minutes>', '無操作自動關閉分鐘數（0 表示不自動關閉）', '15')
  .option('--auth <name>', '啟動時自動載入已儲存的登入態')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { headed: boolean; idleMinutes: string; auth?: string; json: boolean }) => {
    try {
      const idleMinutes = Number(opts.idleMinutes);
      if (Number.isNaN(idleMinutes) || idleMinutes < 0) {
        throw new Error('--idle-minutes 必須為大於等於 0 的數字');
      }
      const startOpts: { headed: boolean; idleMinutes: number; authProfile?: string } = {
        headed: opts.headed,
        idleMinutes,
      };
      if (opts.auth !== undefined) {
        startOpts.authProfile = opts.auth;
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
  });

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
            `狀態: 執行中 (PID: ${status.pid}, mode: ${status.headed ? 'headed' : 'headless'})`,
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

program
  .command('snapshot')
  .description('萃取精簡頁面結構並為元素標註 @eN 編號')
  .option('-i, --interactive', '僅輸出可互動元素（最省 Token）', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { interactive: boolean; json: boolean }) => {
    try {
      const data = await sendCommand<SnapshotData>({
        action: 'snapshot',
        interactiveOnly: opts.interactive,
      });
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`${formatSnapshotText(data)}\n`);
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
        process.stdout.write(`${JSON.stringify(data.result, null, 2)}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('screenshot [path]')
  .description('對當前頁面截圖並輸出檔案路徑')
  .option('--full', '截取完整捲動頁面', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (targetPath: string | undefined, opts: { full: boolean; json: boolean }) => {
    try {
      const payload: { action: 'screenshot'; path?: string; fullPage: boolean } = {
        action: 'screenshot',
        fullPage: opts.full,
      };
      if (targetPath !== undefined) {
        payload.path = targetPath;
      }
      const data = await sendCommand<ScreenshotData>(payload);
      if (opts.json) {
        printJson(data);
      } else {
        process.stdout.write(`截圖已儲存: ${data.path}\n`);
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('console')
  .description('查看頁面 Console 訊息與 JS 例外')
  .option('--level <level>', '過濾等級：all | warn | error', 'all')
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { level: ConsoleFilterLevel; clear: boolean; json: boolean }) => {
    try {
      const entries = await sendCommand<ConsoleEntry[]>({
        action: 'console',
        level: opts.level,
        clear: opts.clear,
      });
      if (opts.json) {
        printJson(entries);
      } else if (entries.length === 0) {
        process.stdout.write('(無 Console 紀錄)\n');
      } else {
        for (const e of entries) {
          const loc = e.location ? ` (${e.location})` : '';
          process.stdout.write(`[${e.level.toUpperCase()}] ${e.text}${loc}\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('network')
  .description('查看網路請求紀錄')
  .option('--failed', '只顯示失敗或 HTTP >= 400 的請求', false)
  .option('--clear', '讀取後清空紀錄', false)
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { failed: boolean; clear: boolean; json: boolean }) => {
    try {
      const entries = await sendCommand<NetworkEntry[]>({
        action: 'network',
        failedOnly: opts.failed,
        clear: opts.clear,
      });
      if (opts.json) {
        printJson(entries);
      } else if (entries.length === 0) {
        process.stdout.write('(無網路請求紀錄)\n');
      } else {
        for (const e of entries) {
          const status = e.status !== undefined ? String(e.status) : `FAILED(${e.failureText ?? 'unknown'})`;
          process.stdout.write(`[${status}] ${e.method} ${e.url}\n`);
        }
      }
    } catch (err) {
      handleError(err);
    }
  });

program
  .command('check')
  .description('一鍵健康檢查（Console 錯誤與失敗網路請求）')
  .option('--json', '以 JSON 格式輸出', false)
  .action(async (opts: { json: boolean }) => {
    try {
      const data = await sendCommand<CheckData>({ action: 'check' });
      if (opts.json) {
        printJson(data);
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
        for (const err of data.consoleErrors) {
          process.stdout.write(`  - [CONSOLE:${err.level}] ${err.text}\n`);
        }
        for (const netErr of data.networkErrors) {
          const code = netErr.status !== undefined ? String(netErr.status) : (netErr.failureText ?? 'FAILED');
          process.stdout.write(`  - [NET:${code}] ${netErr.method} ${netErr.url}\n`);
        }
      }
      if (!data.ok) {
        process.exitCode = 1;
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
