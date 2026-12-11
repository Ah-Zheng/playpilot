/**
 * 可攜包自我管理：playpilot update / uninstall。
 *
 * 只適用於 macOS 可攜包安裝（launcher 會設定 PLAYPILOT_PACKAGE_ROOT）。目錄結構：
 *   <installRoot>/versions/<包名>/   ← PLAYPILOT_PACKAGE_ROOT
 *   <installRoot>/current → versions/<包名>
 *   <installRoot>/install-info       ← install.sh 寫入的來源、版本型態、指令目錄
 * 實際的下載、驗證與替換交給包內的 get-playpilot.sh / install.sh，不在 Node 端重做一次。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const INSTALL_INFO_FILE = 'install-info';
export const PACKAGE_ROOT_ENV = 'PLAYPILOT_PACKAGE_ROOT';

const DEV_MODE_MESSAGE =
  '目前是原始碼／開發模式安裝，請在專案目錄執行 git pull && ./scripts/setup.sh 更新；此指令只適用於 macOS 可攜包';

export interface InstallInfo {
  source: string;
  variant: 'full' | 'lite';
  binDir: string;
}

export interface PortableInstall {
  packageRoot: string;
  installRoot: string;
  info: InstallInfo | null;
}

/** 解析 install-info（key=value，每行一筆）；variant 不合法時退回 lite。 */
export function parseInstallInfo(text: string): InstallInfo {
  const map = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const idx = line.indexOf('=');
    if (idx > 0) map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return {
    source: map.get('source') ?? '',
    variant: map.get('variant') === 'full' ? 'full' : 'lite',
    binDir: map.get('bin_dir') ?? '',
  };
}

/** 由 PLAYPILOT_PACKAGE_ROOT 推算安裝目錄；非可攜包安裝時拋出可行動的錯誤。 */
export async function resolvePortableInstall(env: NodeJS.ProcessEnv = process.env): Promise<PortableInstall> {
  const packageRoot = env[PACKAGE_ROOT_ENV];
  if (!packageRoot) {
    throw new Error(DEV_MODE_MESSAGE);
  }
  const versionsDir = path.dirname(packageRoot);
  if (path.basename(versionsDir) !== 'versions') {
    throw new Error(`無法辨識的可攜包位置 ${packageRoot}（預期位於 <安裝目錄>/versions/ 之下），請重新執行安裝腳本`);
  }
  const installRoot = path.dirname(versionsDir);
  let info: InstallInfo | null = null;
  try {
    info = parseInstallInfo(await fs.readFile(path.join(installRoot, INSTALL_INFO_FILE), 'utf8'));
  } catch {
    // 舊版安裝沒有 install-info，由呼叫端決定是否需要補參數
  }
  return { packageRoot, installRoot, info };
}

/**
 * 比較 x.y.z 版本號（忽略前綴 v，預發布標記視為小於正式版）。
 * 回傳 >0 表示 a 較新、<0 表示 b 較新、0 表示相同。
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '', pre = ''] = v.trim().replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

const VERSION_PATTERN = /^[A-Za-z0-9._-]+$/;

/** 讀取來源的 LATEST：只接受 HTTPS 網址或本機目錄（明文 HTTP 請改用 get-playpilot.sh 並自行 opt-in）。 */
export async function fetchLatestVersion(
  source: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  let text: string;
  if (/^https:\/\//i.test(source)) {
    const res = await fetchImpl(`${source.replace(/\/+$/, '')}/LATEST`, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`無法從 ${source} 讀取 LATEST（HTTP ${res.status}），請確認發佈來源`);
    }
    if (!res.url.toLowerCase().startsWith('https://')) {
      throw new Error(`發佈來源被重新導向至非 HTTPS 位址（${res.url}），已中止`);
    }
    text = await res.text();
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    throw new Error(
      `不支援的發佈來源 ${source}：update 只接受 https:// 或本機目錄；明文 HTTP 請改用 get-playpilot.sh --allow-insecure-http`,
    );
  } else {
    try {
      text = await fs.readFile(path.join(source, 'LATEST'), 'utf8');
    } catch {
      throw new Error(`無法讀取 ${path.join(source, 'LATEST')}，請確認共用資料夾已掛載`);
    }
  }
  const version = text.trim();
  if (!version || !VERSION_PATTERN.test(version) || version.includes('..')) {
    throw new Error(`來源的 LATEST 內容不合法：${JSON.stringify(version.slice(0, 40))}`);
  }
  return version;
}

export interface UpdatePlanInput {
  install: PortableInstall;
  currentVersion: string;
  latestVersion: string;
  source: string;
  force: boolean;
  assumeYes: boolean;
}

export interface UpdatePlan {
  needed: boolean;
  /** get-playpilot.sh 的完整路徑與參數 */
  script: string;
  args: string[];
  env: Record<string, string>;
}

/** 組出更新要執行的 get-playpilot.sh 指令；needed=false 時不需要更新。 */
export function buildUpdatePlan(input: UpdatePlanInput): UpdatePlan {
  const { install, currentVersion, latestVersion, source, force, assumeYes } = input;
  const variant = install.info?.variant ?? 'lite';
  const args = ['--from', source, '--version', latestVersion, `--${variant}`];
  if (assumeYes) args.push('--yes');
  const env: Record<string, string> = { PLAYPILOT_INSTALL_DIR: install.installRoot };
  if (install.info?.binDir) env['PLAYPILOT_BIN_DIR'] = install.info.binDir;
  return {
    needed: force || compareVersions(latestVersion, currentVersion) > 0,
    script: path.join(install.packageRoot, 'get-playpilot.sh'),
    args,
    env,
  };
}

/** 決定更新來源：--from 優先，其次為安裝時記錄的來源。 */
export function resolveUpdateSource(install: PortableInstall, fromOption: string | undefined): string {
  const source = fromOption?.trim() || install.info?.source || '';
  if (!source) {
    throw new Error('找不到安裝來源記錄（可能是手動解壓安裝），請加上 --from <發佈網址或共用資料夾>');
  }
  return source;
}

export interface UninstallPlan {
  script: string;
  args: string[];
  env: Record<string, string>;
}

export function buildUninstallPlan(install: PortableInstall): UninstallPlan {
  const env: Record<string, string> = { PLAYPILOT_INSTALL_DIR: install.installRoot };
  if (install.info?.binDir) env['PLAYPILOT_BIN_DIR'] = install.info.binDir;
  return { script: path.join(install.packageRoot, 'install.sh'), args: ['--uninstall'], env };
}

export async function assertScriptExists(script: string, hint: string): Promise<void> {
  try {
    await fs.access(script);
  } catch {
    throw new Error(`找不到 ${script}。${hint}`);
  }
}

/** 以 bash 執行腳本並繼承終端機，回傳 exit code。 */
export function runScript(script: string, args: string[], env: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [script, ...args], { stdio: 'inherit', env: { ...process.env, ...env } });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}
