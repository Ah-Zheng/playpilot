import path from 'node:path';
import { ensureDaemon, sendCommand } from '../client.js';
import type {
  AssertResult,
  ConsoleEntry,
  Ga4EventEntry,
  InterceptedNavEntry,
  NetworkEntry,
  QueueEventEntry,
  ScreenshotData,
  StatusData,
} from '../protocol.js';
import type {
  ClearTarget,
  FailureEvidence,
  RunReport,
  StepReport,
  TestScript,
  TestStep,
} from './schema.js';

export interface ExecuteScriptOptions {
  scriptDir: string;
  headed?: boolean;
  captureEvidenceOnFail?: boolean;
}

function describeStep(step: TestStep): string {
  switch (step.type) {
    case 'open':
      return `open ${step.url}`;
    case 'click':
      return `click ${step.target}`;
    case 'fill':
      return `fill ${step.target}`;
    case 'select':
      return `select ${step.target} = ${step.value}`;
    case 'check':
      return `check ${step.target}`;
    case 'uncheck':
      return `uncheck ${step.target}`;
    case 'hover':
      return `hover ${step.target}`;
    case 'upload':
      return `upload ${step.target} (${step.files.length} file${step.files.length > 1 ? 's' : ''})`;
    case 'press':
      return `press ${step.key}`;
    case 'viewport':
      return `viewport ${step.width}x${step.height}`;
    case 'wait':
      if (step.ms !== undefined) return `wait ${step.ms}ms`;
      if (step.text !== undefined) return `wait --text "${step.text}"`;
      return `wait ${step.target ?? ''}`.trim();
    case 'watchQueues':
      return `watchQueues [${step.names.join(', ')}]`;
    case 'intercept':
      return `intercept navigation=${step.navigation ?? '(keep)'}, popup=${step.popup ?? '(keep)'}`;
    case 'clear':
      return `clear [${step.targets.join(', ')}]`;
    case 'screenshot':
      return step.path ? `screenshot ${step.path}` : 'screenshot';
    case 'assert':
      return `assert (${step.specs.map((s) => s.type).join(', ')})`;
  }
}

async function runClearTargets(targets: ClearTarget[]): Promise<void> {
  const expanded = targets.includes('all')
    ? (['console', 'network', 'events', 'ga4', 'navigations'] as const)
    : targets;

  for (const target of expanded) {
    switch (target) {
      case 'console':
        await sendCommand({ action: 'console', level: 'all', clear: true });
        break;
      case 'network':
        await sendCommand({ action: 'network', failedOnly: false, clear: true });
        break;
      case 'events':
        await sendCommand({ action: 'events', clear: true });
        break;
      case 'ga4':
        await sendCommand({ action: 'ga4', clear: true });
        break;
      case 'navigations':
        await sendCommand({ action: 'intercept-list', clear: true });
        break;
    }
  }
}

async function captureFailureEvidence(): Promise<FailureEvidence> {
  const evidence: FailureEvidence = {
    consoleErrors: [],
    networkErrors: [],
    recentEvents: [],
    recentGa4: [],
    recentNavs: [],
  };

  try {
    const status = await sendCommand<StatusData>({ action: 'status' });
    evidence.url = status.url;
    evidence.title = status.title;
  } catch {
    // 忽略狀態讀取失敗
  }

  try {
    const shot = await sendCommand<ScreenshotData>({ action: 'screenshot', fullPage: false, mark: true });
    evidence.screenshotPath = shot.path;
  } catch {
    // 忽略截圖失敗
  }

  try {
    const consoleEntries = await sendCommand<ConsoleEntry[]>({
      action: 'console',
      level: 'error',
      clear: false,
    });
    evidence.consoleErrors = consoleEntries
      .slice(-5)
      .map((e) => ({ level: e.level, text: e.text }));
  } catch {
    // ignore
  }

  try {
    const netEntries = await sendCommand<NetworkEntry[]>({
      action: 'network',
      failedOnly: true,
      clear: false,
    });
    evidence.networkErrors = netEntries.slice(-5).map((e) => {
      const item: { method: string; url: string; status?: number; failureText?: string } = {
        method: e.method,
        url: e.url,
      };
      if (e.status !== undefined) item.status = e.status;
      if (e.failureText !== undefined) item.failureText = e.failureText;
      return item;
    });
  } catch {
    // ignore
  }

  try {
    const events = await sendCommand<QueueEventEntry[]>({ action: 'events', clear: false });
    evidence.recentEvents = events.slice(-5).map((e) => {
      const item: { queue: string; eventName?: string; payload: unknown } = {
        queue: e.queue,
        payload: e.payload,
      };
      if (e.eventName !== undefined) item.eventName = e.eventName;
      return item;
    });
  } catch {
    // ignore
  }

  try {
    const ga4 = await sendCommand<Ga4EventEntry[]>({ action: 'ga4', clear: false });
    evidence.recentGa4 = ga4.slice(-5).map((e) => ({
      eventName: e.eventName,
      params: e.params,
    }));
  } catch {
    // ignore
  }

  try {
    const navs = await sendCommand<InterceptedNavEntry[]>({
      action: 'intercept-list',
      clear: false,
    });
    evidence.recentNavs = navs.slice(-5).map((e) => ({
      kind: e.kind,
      targetUrl: e.targetUrl,
      blocked: e.blocked,
    }));
  } catch {
    // ignore
  }

  return evidence;
}

export async function executeTestScript(
  script: TestScript,
  options: ExecuteScriptOptions,
): Promise<RunReport> {
  const startedAt = Date.now();
  const captureEvidence = options.captureEvidenceOnFail ?? true;

  // 確保 Daemon 已啟動
  const startOpts: { headed?: boolean; authProfile?: string } = {};
  if (options.headed !== undefined) startOpts.headed = options.headed;
  if (script.auth !== undefined) startOpts.authProfile = script.auth;
  const { started } = await ensureDaemon(startOpts);

  // 若 Daemon 原本已在執行中且腳本指定 auth，重新載入指定登入態
  if (!started && script.auth) {
    await sendCommand({ action: 'auth-load', name: script.auth });
  }

  // 套用頂層設定（若未指定 intercept 則重置為 off，避免前次腳本殘留）
  if (script.viewport) {
    await sendCommand({
      action: 'viewport',
      width: script.viewport.width,
      height: script.viewport.height,
    });
  }
  if (script.watchQueues && script.watchQueues.length > 0) {
    await sendCommand({ action: 'watch-queue', names: script.watchQueues });
  }
  await sendCommand({
    action: 'intercept-set',
    navigation: script.intercept?.navigation ?? 'off',
    popup: script.intercept?.popup ?? 'off',
  });

  const stepReports: StepReport[] = [];
  let failedStep: StepReport | undefined;

  for (let i = 0; i < script.steps.length; i += 1) {
    const step = script.steps[i]!;
    const stepStart = Date.now();
    const label = describeStep(step);

    try {
      let details: unknown;
      switch (step.type) {
        case 'open': {
          const payload: { action: 'open'; url: string; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' } = {
            action: 'open',
            url: step.url,
          };
          if (step.waitUntil !== undefined) payload.waitUntil = step.waitUntil;
          details = await sendCommand(payload);
          break;
        }
        case 'click':
          details = await sendCommand({ action: 'click', target: step.target });
          break;
        case 'fill':
          details = await sendCommand({ action: 'fill', target: step.target, value: step.value });
          break;
        case 'select': {
          const payload: { action: 'select'; target: string; value: string; byLabel?: boolean } = {
            action: 'select',
            target: step.target,
            value: step.value,
          };
          if (step.byLabel !== undefined) payload.byLabel = step.byLabel;
          details = await sendCommand(payload);
          break;
        }
        case 'check':
          details = await sendCommand({ action: 'set-checked', target: step.target, checked: true });
          break;
        case 'uncheck':
          details = await sendCommand({ action: 'set-checked', target: step.target, checked: false });
          break;
        case 'hover':
          details = await sendCommand({ action: 'hover', target: step.target });
          break;
        case 'upload': {
          const resolvedFiles = step.files.map((f) => path.resolve(options.scriptDir, f));
          details = await sendCommand({ action: 'upload', target: step.target, files: resolvedFiles });
          break;
        }
        case 'press':
          details = await sendCommand({ action: 'press', key: step.key });
          break;
        case 'viewport':
          details = await sendCommand({ action: 'viewport', width: step.width, height: step.height });
          break;
        case 'wait': {
          const payload: {
            action: 'wait';
            target?: string;
            text?: string;
            ms?: number;
            timeoutMs?: number;
          } = { action: 'wait' };
          if (step.target !== undefined) payload.target = step.target;
          if (step.text !== undefined) payload.text = step.text;
          if (step.ms !== undefined) payload.ms = step.ms;
          if (step.timeoutMs !== undefined) payload.timeoutMs = step.timeoutMs;
          const cmdTimeout = Math.max((step.timeoutMs ?? 15_000) + 5_000, 35_000);
          details = await sendCommand(payload, { timeoutMs: cmdTimeout });
          break;
        }
        case 'watchQueues':
          details = await sendCommand({ action: 'watch-queue', names: step.names });
          break;
        case 'intercept': {
          const payload: {
            action: 'intercept-set';
            navigation?: string;
            popup?: 'off' | 'block' | 'allow';
          } = { action: 'intercept-set' };
          if (step.navigation !== undefined) payload.navigation = step.navigation;
          if (step.popup !== undefined) payload.popup = step.popup;
          details = await sendCommand(payload);
          break;
        }
        case 'clear':
          await runClearTargets(step.targets);
          break;
        case 'screenshot': {
          const payload: { action: 'screenshot'; path?: string; fullPage?: boolean; mark?: boolean } = {
            action: 'screenshot',
          };
          if (step.path !== undefined) {
            payload.path = path.resolve(options.scriptDir, step.path);
          }
          if (step.fullPage !== undefined) payload.fullPage = step.fullPage;
          if (step.mark !== undefined) payload.mark = step.mark;
          details = await sendCommand(payload);
          break;
        }
        case 'assert': {
          const results: AssertResult[] = [];
          const failures: AssertResult[] = [];
          for (const spec of step.specs) {
            const res = await sendCommand<AssertResult>({ action: 'assert', spec });
            results.push(res);
            if (!res.ok) failures.push(res);
          }
          details = results;
          if (failures.length > 0) {
            const summary = failures.map((f) => f.message).join('；');
            const report: StepReport = {
              index: i + 1,
              type: step.type,
              label,
              ok: false,
              durationMs: Date.now() - stepStart,
              error: summary,
              details: results,
            };
            stepReports.push(report);
            failedStep = report;
            break;
          }
          break;
        }
      }

      if (failedStep) {
        break;
      }

      stepReports.push({
        index: i + 1,
        type: step.type,
        label,
        ok: true,
        durationMs: Date.now() - stepStart,
        ...(details !== undefined ? { details } : {}),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const report: StepReport = {
        index: i + 1,
        type: step.type,
        label,
        ok: false,
        durationMs: Date.now() - stepStart,
        error: message,
      };
      stepReports.push(report);
      failedStep = report;
      break;
    }
  }

  const ok = failedStep === undefined;
  const report: RunReport = {
    name: script.name,
    ok,
    durationMs: Date.now() - startedAt,
    passedSteps: stepReports.filter((s) => s.ok).length,
    totalSteps: script.steps.length,
    steps: stepReports,
  };

  if (failedStep) {
    report.failedStep = failedStep;
    if (captureEvidence) {
      report.evidence = await captureFailureEvidence();
    }
  }

  return report;
}

export function formatRunReportText(report: RunReport): string {
  const badge = report.ok ? 'PASS' : 'FAIL';
  const lines: string[] = [
    `[${badge}] ${report.name} (${report.passedSteps}/${report.totalSteps} steps, ${report.durationMs}ms)`,
  ];

  for (const step of report.steps) {
    const icon = step.ok ? '✓' : '✗';
    lines.push(`  ${icon} #${step.index} ${step.label} (${step.durationMs}ms)`);
    if (!step.ok && step.error) {
      lines.push(`    錯誤: ${step.error}`);
    }
  }

  if (!report.ok && report.evidence) {
    const ev = report.evidence;
    lines.push('--- 失敗現場留證 ---');
    if (ev.url) lines.push(`  URL: ${ev.url}`);
    if (ev.screenshotPath) lines.push(`  截圖: ${ev.screenshotPath}`);
    if (ev.consoleErrors.length > 0) {
      lines.push(`  Console 錯誤 (${ev.consoleErrors.length}):`);
      for (const c of ev.consoleErrors) {
        lines.push(`    - [${c.level}] ${c.text}`);
      }
    }
    if (ev.networkErrors.length > 0) {
      lines.push(`  Network 錯誤 (${ev.networkErrors.length}):`);
      for (const n of ev.networkErrors) {
        const code = n.status !== undefined ? String(n.status) : (n.failureText ?? 'FAILED');
        lines.push(`    - [${code}] ${n.method} ${n.url}`);
      }
    }
    if (ev.recentEvents.length > 0) {
      lines.push(`  最近全域事件 (${ev.recentEvents.length}):`);
      for (const e of ev.recentEvents) {
        lines.push(`    - [${e.queue}] ${JSON.stringify(e.payload)}`);
      }
    }
    if (ev.recentGa4.length > 0) {
      lines.push(`  最近 GA4 事件 (${ev.recentGa4.length}):`);
      for (const g of ev.recentGa4) {
        lines.push(`    - ${g.eventName} ${JSON.stringify(g.params)}`);
      }
    }
    if (ev.recentNavs.length > 0) {
      lines.push(`  最近跳轉／分頁攔截 (${ev.recentNavs.length}):`);
      for (const n of ev.recentNavs) {
        lines.push(`    - [${n.kind}:${n.blocked ? 'BLOCKED' : 'ALLOWED'}] ${n.targetUrl}`);
      }
    }
  }

  return lines.join('\n');
}
