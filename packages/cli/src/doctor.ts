import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { isDaemonRunning } from './client.js';
import { inspectClaudeConfig, summarizeRules } from './claudeConfig.js';
import {
  BROWSER_ENV_VAR,
  formatPolicyLayers,
  getLaunchCandidates,
  loadSecurityPolicy,
  parseBrowserPreference,
  type BrowserPreference,
  type BrowserSource,
} from '@playpilot/shared';
import { getStateDir } from './protocol.js';

const require = createRequire(import.meta.url);

export type CheckLevel = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  node: string;
  platform: string;
  packageRoot: string | null;
  browsersPath: string;
  browserPreference: string;
  resolvedBrowser: BrowserSource | null;
  checks: DoctorCheck[];
}

export function getPlayPilotVersion(): string {
  const pkg = require('../package.json') as { version?: string };
  return pkg.version ?? 'unknown';
}

/** 依偏好與各來源可用性，推算 daemon 實際會使用的瀏覽器（沒有可用來源回傳 null）。 */
export function pickAvailableBrowser(
  preference: BrowserPreference,
  available: Record<BrowserSource, boolean>,
): BrowserSource | null {
  return getLaunchCandidates(preference).find((source) => available[source]) ?? null;
}

/** 系統瀏覽器常見安裝路徑（macOS 為主，附 Linux 常見路徑）。 */
export function systemBrowserPaths(source: 'chrome' | 'msedge', home = os.homedir()): string[] {
  if (source === 'chrome') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/opt/google/chrome/chrome',
    ];
  }
  return [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    path.join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    '/opt/microsoft/msedge/msedge',
  ];
}

async function firstExisting(paths: string[]): Promise<string | null> {
  for (const candidate of paths) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // 繼續找下一個
    }
  }
  return null;
}

/** Playwright 管理的引擎（firefox／webkit）執行檔路徑；未安裝或無法取得時回傳 null。 */
async function playwrightExecutable(engine: { executablePath(): string }): Promise<string | null> {
  try {
    return await firstExisting([engine.executablePath()]);
  } catch {
    return null;
  }
}

export function getBrowsersPath(): string {
  const fromEnv = process.env['PLAYWRIGHT_BROWSERS_PATH'];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return os.platform() === 'darwin'
    ? path.join(os.homedir(), 'Library/Caches/ms-playwright')
    : path.join(os.homedir(), '.cache/ms-playwright');
}

/** Playwright CLI 路徑（用於 install-browser），與目前載入的 playwright 版本一致。 */
export function getPlaywrightCliPath(): string {
  return path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
}

export interface RunDoctorOptions {
  homeDir?: string;
  managedPath?: string;
}

export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  const rawBrowserEnv = process.env[BROWSER_ENV_VAR];
  let preference: BrowserPreference | null = null;
  let browserPreferenceDisplay: string = 'auto';
  try {
    preference = parseBrowserPreference(rawBrowserEnv);
    browserPreferenceDisplay = preference;
  } catch (err) {
    browserPreferenceDisplay = rawBrowserEnv ?? '';
    checks.push({ name: BROWSER_ENV_VAR, level: 'error', detail: (err as Error).message });
  }

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node',
    level: nodeMajor >= 26 ? 'ok' : 'warn',
    detail: `${process.version} (${process.execPath})${nodeMajor >= 26 ? '' : '，建議使用 Node 26+'}`,
  });

  const bundledPath = chromium.executablePath();
  const bundledFound = (await firstExisting([bundledPath])) !== null;
  checks.push({
    name: 'bundled chromium',
    level: bundledFound ? 'ok' : 'warn',
    detail: bundledFound ? bundledPath : `未安裝（可執行 playpilot install-browser）`,
  });

  const chromePath = await firstExisting(systemBrowserPaths('chrome'));
  const edgePath = await firstExisting(systemBrowserPaths('msedge'));
  checks.push({ name: 'system chrome', level: chromePath ? 'ok' : 'warn', detail: chromePath ?? '未偵測到' });
  checks.push({ name: 'system msedge', level: edgePath ? 'ok' : 'warn', detail: edgePath ?? '未偵測到' });

  const firefoxPath = await playwrightExecutable(firefox);
  checks.push({
    name: 'playwright firefox',
    level: firefoxPath ? 'ok' : 'warn',
    detail: firefoxPath ?? '未安裝（可執行 playpilot install-browser firefox，使用 --browser firefox）',
  });
  const webkitPath = await playwrightExecutable(webkit);
  checks.push({
    name: 'playwright webkit',
    level: webkitPath ? 'ok' : 'warn',
    detail: webkitPath ?? '未安裝（可執行 playpilot install-browser webkit，Safari 引擎，使用 --browser webkit）',
  });

  const resolvedBrowser = preference
    ? pickAvailableBrowser(preference, {
        bundled: bundledFound,
        chrome: chromePath !== null,
        msedge: edgePath !== null,
        firefox: firefoxPath !== null,
        webkit: webkitPath !== null,
      })
    : null;
  if (preference) {
    checks.push({
      name: 'browser',
      level: resolvedBrowser ? 'ok' : 'error',
      detail: resolvedBrowser
        ? `將使用 ${resolvedBrowser}（偏好：${preference}）`
        : preference === 'firefox' || preference === 'webkit'
          ? `偏好 ${preference} 尚未安裝，請執行 playpilot install-browser ${preference}`
          : `偏好 ${preference} 沒有可用瀏覽器，請執行 playpilot install-browser 或安裝 Google Chrome`,
    });
  }

  const stateDir = getStateDir();
  try {
    const stat = await fs.stat(stateDir);
    const loose = (stat.mode & 0o077) !== 0;
    checks.push({
      name: 'state dir',
      level: loose ? 'warn' : 'ok',
      detail: loose ? `${stateDir} 權限過寬（建議 chmod 700）` : stateDir,
    });
  } catch {
    checks.push({ name: 'state dir', level: 'ok', detail: `${stateDir}（尚未建立，首次啟動時建立）` });
  }

  checks.push({
    name: 'daemon',
    level: 'ok',
    detail: (await isDaemonRunning()) ? '執行中' : '未啟動',
  });

  try {
    const policyOpts: { stateDir?: string; homeDir?: string } = { stateDir };
    if (options.homeDir !== undefined) policyOpts.homeDir = options.homeDir;
    const policy = await loadSecurityPolicy(policyOpts);
    const originsSummary = formatPolicyLayers(policy.originLayers, policy.allowedOrigins);
    const uploadSummary = formatPolicyLayers(policy.uploadRootLayers, policy.uploadRoots);
    const testSummary = formatPolicyLayers(policy.testRootLayers, policy.allowedTestRoots);
    const parts: string[] = [];
    parts.push(
      originsSummary
        ? `allowedOrigins=${originsSummary}`
        : 'allowedOrigins=未限制（可用 ~/.playpilot/policy.json 或 PLAYPILOT_ALLOWED_ORIGINS 限縮網域）',
    );
    if (uploadSummary) {
      parts.push(`uploadRoots=${uploadSummary}`);
    } else {
      parts.push('upload=已啟用敏感路徑黑名單');
    }
    if (testSummary) {
      parts.push(`allowedTestRoots=${testSummary}`);
    }
    if (policy.disableEval) {
      parts.push('eval=已停用');
    }
    checks.push({
      name: 'security policy',
      level: 'ok',
      detail: parts.join('；'),
    });
  } catch (err: unknown) {
    checks.push({
      name: 'security policy',
      level: 'error',
      detail: (err as Error).message,
    });
  }

  const claudeInspectOpts: { homeDir?: string; stateDir?: string; managedPath?: string } = { stateDir };
  if (options.homeDir !== undefined) claudeInspectOpts.homeDir = options.homeDir;
  if (options.managedPath !== undefined) claudeInspectOpts.managedPath = options.managedPath;
  const claude = await inspectClaudeConfig(claudeInspectOpts);

  if (!claude.claudeDirExists) {
    checks.push({
      name: 'claude settings',
      level: 'ok',
      detail: '未偵測到 ~/.claude（若未使用 Claude Code 可略過）',
    });
  } else if (claude.parseError) {
    checks.push({
      name: 'claude settings',
      level: 'warn',
      detail: claude.parseError,
    });
  } else if (!claude.settingsExists) {
    checks.push({
      name: 'claude settings',
      level: 'warn',
      detail: `尚未建立 ${claude.settingsPath}（建議執行 playpilot setup-claude 補齊沙箱排除與權限設定）`,
    });
  } else {
    const missingGroups: string[] = [];
    if (claude.legacyWildcardsPresent.length > 0) {
      missingGroups.push(`含有過時或重複的舊版規則 ${summarizeRules(claude.legacyWildcardsPresent)}`);
    }
    if (claude.missingExcludedCommands.length > 0) {
      missingGroups.push(`sandbox.excludedCommands 缺少 ${claude.missingExcludedCommands.length} 項規則`);
    }
    if (claude.missingPermissionsAllow.length > 0) {
      missingGroups.push(`permissions.allow 缺少 ${claude.missingPermissionsAllow.length} 項規則`);
    }
    if (claude.missingPermissionsAsk.length > 0) {
      missingGroups.push(`permissions.ask 缺少 ${claude.missingPermissionsAsk.join(', ')}`);
    }
    if (claude.missingAllowUnixSockets.length > 0) {
      missingGroups.push(`sandbox.network.allowUnixSockets 缺少 ${claude.missingAllowUnixSockets.join(', ')}`);
    }
    if (claude.missingPermissionsDeny.length > 0) {
      missingGroups.push(`permissions.deny 缺少 ${claude.missingPermissionsDeny.join(', ')}`);
    }
    if (missingGroups.length > 0) {
      checks.push({
        name: 'claude settings',
        level: 'warn',
        detail: `${missingGroups.join('；')}（可執行 playpilot setup-claude 自動補齊）`,
      });
    } else {
      checks.push({
        name: 'claude settings',
        level: 'ok',
        detail: `${claude.settingsPath} 已設定沙箱排除與權限`,
      });
    }
  }

  if (claude.managed.exists) {
    if (claude.managed.error) {
      checks.push({ name: 'claude managed', level: 'warn', detail: claude.managed.error });
    } else if (claude.managed.warnings.length > 0) {
      checks.push({
        name: 'claude managed',
        level: 'warn',
        detail: claude.managed.warnings.join('；'),
      });
    } else {
      checks.push({
        name: 'claude managed',
        level: 'ok',
        detail: `已偵測到 ${claude.managed.path}，未見與 PlayPilot 衝突的沙箱鎖定`,
      });
    }
  }

  return {
    ok: checks.every((c) => c.level !== 'error'),
    version: getPlayPilotVersion(),
    node: process.version,
    platform: `${os.platform()}-${os.arch()}`,
    packageRoot: process.env['PLAYPILOT_PACKAGE_ROOT'] ?? null,
    browsersPath: getBrowsersPath(),
    browserPreference: browserPreferenceDisplay,
    resolvedBrowser,
    checks,
  };
}

export function formatDoctorText(report: DoctorReport): string {
  const badge: Record<CheckLevel, string> = { ok: '[OK]  ', warn: '[WARN]', error: '[FAIL]' };
  const lines = [
    `PlayPilot ${report.version} (${report.platform})`,
    `安裝型態: ${report.packageRoot ? `可攜包 ${report.packageRoot}` : '原始碼／開發模式'}`,
    `瀏覽器目錄: ${report.browsersPath}`,
    ...report.checks.map((c) => `${badge[c.level]} ${c.name}: ${c.detail}`),
  ];
  return lines.join('\n');
}
