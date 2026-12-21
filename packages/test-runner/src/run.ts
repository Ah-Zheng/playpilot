import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  assertNavigationUrlAllowed,
  assertTestTargetAllowed,
  BROWSER_ENV_VAR,
  getAuthFilePath,
  createTestNetLogDir,
  getStateDir,
  TEST_NETLOG_DIR_ENV_VAR,
  hasActiveOriginPolicy,
  loadSecurityPolicy,
  parseBrowserPreference,
  resolveLocale,
  type BrowserPreference,
  type ViewportData,
} from '@playpilot/shared';

export { initTestVault, type InitVaultOptions, type InitVaultResult } from './initVault.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export interface RunPlaywrightTestsOptions {
  targets: string[];
  auth?: string;
  baseUrl?: string;
  headed?: boolean;
  /** 是否在 headed 模式啟用假游標與點擊波紋（預設與 headed 相同） */
  cursor?: boolean;
  viewport?: ViewportData;
  mobile?: boolean;
  locale?: string;
  browser?: BrowserPreference;
  grep?: string;
  timeoutMs?: number;
  trace?: boolean;
  json?: boolean;
  /** 啟用 Chromium NetLog，每個 worker 寫一個檔案到 ~/.playpilot/netlog/test-<時間>/ */
  netlog?: boolean;
  /** 建立 NetLog 目錄後回呼（供 CLI 顯示路徑） */
  onNetLogDir?: (dir: string) => void;
}

function commonParentDir(dirs: string[]): string {
  const splitDirs = dirs.map((d) => path.resolve(d).split(path.sep));
  const first = splitDirs[0]!;
  let commonLen = first.length;
  for (let i = 1; i < splitDirs.length; i += 1) {
    const current = splitDirs[i]!;
    const limit = Math.min(commonLen, current.length);
    let j = 0;
    while (j < limit && first[j] === current[j]) {
      j += 1;
    }
    commonLen = j;
  }
  const joined = first.slice(0, commonLen).join(path.sep);
  return joined || path.sep;
}

function collectNodePaths(): string[] {
  const candidates: string[] = [];
  let cursor = __dirname;
  for (let i = 0; i < 6; i += 1) {
    const nm = path.join(cursor, 'node_modules');
    if (fs.existsSync(nm)) {
      candidates.push(nm);
    }
    // Monorepo 開發環境：packages/cli/node_modules 含有 @playpilot/test 的 workspace 連結
    const cliNm = path.join(cursor, 'packages', 'cli', 'node_modules');
    if (fs.existsSync(cliNm)) {
      candidates.push(cliNm);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const existing = process.env['NODE_PATH'];
  if (existing) {
    candidates.push(...existing.split(path.delimiter).filter((p) => p.length > 0));
  }
  return Array.from(new Set(candidates));
}

export interface BrowserTarget {
  /** Playwright 引擎；undefined 表示 Chromium */
  browserName?: 'firefox' | 'webkit';
  /** 系統 Chrome／Edge channel（僅 Chromium） */
  channel?: 'chrome' | 'msedge';
}

export function resolveBrowserTarget(preference: BrowserPreference): BrowserTarget {
  if (preference === 'firefox' || preference === 'webkit') {
    return { browserName: preference };
  }
  const channel = resolveBrowserChannel(preference);
  return channel === undefined ? {} : { channel };
}

function resolveBrowserChannel(preference: BrowserPreference): 'chrome' | 'msedge' | undefined {
  if (preference === 'chrome' || preference === 'msedge') {
    return preference;
  }
  if (preference === 'bundled' || preference === 'firefox' || preference === 'webkit') {
    return undefined;
  }
  // auto：優先使用 Playwright 管理的 Chromium，找不到時退回系統 Chrome / Edge
  try {
    const bundledPath = chromium.executablePath();
    if (bundledPath && fs.existsSync(bundledPath)) {
      return undefined;
    }
  } catch {
    // 繼續檢查系統瀏覽器
  }
  if (process.platform === 'darwin') {
    if (fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
      return 'chrome';
    }
    if (fs.existsSync('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')) {
      return 'msedge';
    }
  }
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function runPlaywrightTests(options: RunPlaywrightTestsOptions): Promise<number> {
  if (options.targets.length === 0) {
    throw new Error('請至少指定一個測試檔案或目錄');
  }

  const securityPolicy = await loadSecurityPolicy();
  const resolvedTargets: Array<{ absPath: string; dir: string; isDir: boolean }> = [];
  for (const raw of options.targets) {
    const absPath = path.resolve(raw);
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(absPath);
    } catch {
      throw new Error(`找不到測試目標: ${raw}`);
    }
    const realPath = await assertTestTargetAllowed(absPath, securityPolicy);
    const isDir = stat.isDirectory();
    resolvedTargets.push({
      absPath: realPath,
      dir: isDir ? realPath : path.dirname(realPath),
      isDir,
    });
  }

  const envBaseUrl =
    process.env['BASE_URL'] && process.env['BASE_URL'] !== '/' ? process.env['BASE_URL'] : undefined;
  const effectiveBaseUrl = options.baseUrl ?? envBaseUrl;
  if (effectiveBaseUrl !== undefined && effectiveBaseUrl.trim().length > 0) {
    assertNavigationUrlAllowed(effectiveBaseUrl.trim(), securityPolicy);
  }

  const testDir = commonParentDir(resolvedTargets.map((t) => t.dir));
  const filterArgs: string[] = [];
  for (const target of resolvedTargets) {
    if (target.isDir && target.absPath === testDir) {
      continue;
    }
    const rel = path.relative(testDir, target.absPath).split(path.sep).join('/');
    if (rel.length > 0) {
      const escaped = escapeRegex(rel);
      filterArgs.push(target.isDir ? `(?:^|/)${escaped}(?:/|$)` : `(?:^|/)${escaped}$`);
    }
  }

  let storageStatePath: string | undefined;
  if (options.auth) {
    storageStatePath = getAuthFilePath(options.auth);
    try {
      await fsp.access(storageStatePath);
    } catch {
      throw new Error(
        `找不到登入態 "${options.auth}"（${storageStatePath}）。請先使用 \`pp auth save ${options.auth}\` 儲存登入態。`,
      );
    }
  }

  const browserPref =
    options.browser ?? parseBrowserPreference(process.env[BROWSER_ENV_VAR]);
  const browserTarget = resolveBrowserTarget(browserPref);
  if (options.netlog && browserTarget.browserName !== undefined) {
    throw new Error(
      `NetLog 僅支援 Chromium 系列瀏覽器（目前為 ${browserTarget.browserName}），請移除 --netlog 或改用 --browser bundled | chrome | msedge`,
    );
  }

  const playwrightCli = require.resolve('@playwright/test/cli');
  const configPath = path.join(__dirname, 'config.js');
  const nodePaths = collectNodePaths();

  const outputDir = path.join(getStateDir(), 'test-results');
  await fsp.mkdir(outputDir, { recursive: true, mode: 0o700 });
  await fsp.chmod(outputDir, 0o700);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_PATH: nodePaths.join(path.delimiter),
    PLAYPILOT_TEST_DIR: testDir,
    PLAYPILOT_TEST_OUTPUT_DIR: outputDir,
    PLAYPILOT_TEST_HEADED: options.headed ? '1' : '0',
    PLAYPILOT_TEST_CURSOR: (options.cursor ?? options.headed) ? '1' : '0',
    PLAYPILOT_TEST_TRACE: options.trace ? '1' : '0',
    PLAYPILOT_TEST_JSON: options.json ? '1' : '0',
    PLAYPILOT_TEST_BLOCK_SW: hasActiveOriginPolicy(securityPolicy) ? '1' : '0',
  };

  if (options.baseUrl !== undefined) {
    env['PLAYPILOT_TEST_BASE_URL'] = options.baseUrl;
  }
  if (storageStatePath !== undefined) {
    env['PLAYPILOT_TEST_STORAGE_STATE'] = storageStatePath;
  }
  if (options.viewport !== undefined) {
    env['PLAYPILOT_TEST_VIEWPORT'] = JSON.stringify(options.viewport);
  }
  if (options.mobile) {
    env['PLAYPILOT_TEST_MOBILE'] = '1';
  }
  const effectiveLocale = resolveLocale(options.locale);
  if (effectiveLocale !== undefined) {
    env['PLAYPILOT_TEST_LOCALE'] = effectiveLocale;
  }
  // 清除外部殘留值，只以本次 --browser 解析結果為準
  delete env['PLAYPILOT_TEST_BROWSER_CHANNEL'];
  delete env['PLAYPILOT_TEST_BROWSER_NAME'];
  if (browserTarget.channel !== undefined) {
    env['PLAYPILOT_TEST_BROWSER_CHANNEL'] = browserTarget.channel;
  }
  if (browserTarget.browserName !== undefined) {
    env['PLAYPILOT_TEST_BROWSER_NAME'] = browserTarget.browserName;
  }
  if (options.timeoutMs !== undefined) {
    env['PLAYPILOT_TEST_TIMEOUT_MS'] = String(options.timeoutMs);
  }
  // 只有明確指定 --netlog 才啟用，不沿用外部殘留的環境變數
  delete env[TEST_NETLOG_DIR_ENV_VAR];
  if (options.netlog) {
    const netlogDir = await createTestNetLogDir();
    env[TEST_NETLOG_DIR_ENV_VAR] = netlogDir;
    options.onNetLogDir?.(netlogDir);
  }

  const cliArgs = ['test', '--config', configPath];
  if (options.grep) {
    cliArgs.push('--grep', options.grep);
  }
  cliArgs.push(...filterArgs);

  return new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, [playwrightCli, ...cliArgs], {
      stdio: 'inherit',
      env,
      cwd: testDir,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}
