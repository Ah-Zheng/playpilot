import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getStateDir } from './protocol.js';

export type ClaudeConfigScope = 'user' | 'project';

export interface ClaudeRequiredEntries {
  excludedCommands: string[];
  allowUnixSockets: string[];
  permissionsAllow: string[];
  permissionsAsk: string[];
  permissionsDeny: string[];
}

export interface ClaudeMergeResult {
  merged: Record<string, unknown>;
  added: ClaudeRequiredEntries;
  removedLegacyWildcards: string[];
  changed: boolean;
}

export interface ApplyClaudeSettingsOptions {
  scope?: ClaudeConfigScope;
  dryRun?: boolean;
  cwd?: string;
  homeDir?: string;
  stateDir?: string;
  managedPath?: string;
}

export interface ApplyClaudeSettingsResult {
  scope: ClaudeConfigScope;
  settingsPath: string;
  backupPath: string | null;
  dryRun: boolean;
  changed: boolean;
  added: ClaudeRequiredEntries;
  removedLegacyWildcards: string[];
  managedWarnings: string[];
}

export interface ManagedSettingsInspection {
  exists: boolean;
  path: string;
  warnings: string[];
  error?: string;
}

export interface ClaudeConfigInspection {
  claudeDirExists: boolean;
  settingsPath: string;
  settingsExists: boolean;
  missingExcludedCommands: string[];
  missingPermissionsAllow: string[];
  missingPermissionsAsk: string[];
  missingPermissionsDeny: string[];
  missingAllowUnixSockets: string[];
  legacyWildcardsPresent: string[];
  parseError?: string;
  managed: ManagedSettingsInspection;
}

const CLI_BIN_ALIASES = ['playpilot', 'pp'] as const;

/** 預設整個 CLI 放行（結尾的「 *」也會匹配不帶參數的呼叫），只有 ASK_GATED_PATTERNS 需要確認 */
const BROAD_PATTERNS = ['*'] as const;

/**
 * 涉及執行任意程式碼、寫入／刪除憑證與設定，或變更安裝的敏感子指令（須經使用者確認）。
 * Claude Code 依 deny -> ask -> allow 評估，ask 優先於萬用 allow；新增敏感子指令時務必加入此清單。
 */
const ASK_GATED_PATTERNS = [
  'test *',
  'eval *',
  'setup-claude*',
  'install-browser*',
  'update*',
  'uninstall*',
  'auth save *',
  'auth delete *',
] as const;

/** 0.12.0（含）以前逐條寫入的子指令規則，已由萬用規則涵蓋；僅用於合併時清除，不需再新增項目 */
const LEGACY_ITEMIZED_PATTERNS = [
  'start *',
  'stop',
  'stop *',
  'status',
  'status *',
  'open *',
  'snapshot',
  'snapshot *',
  'click *',
  'fill *',
  'select *',
  'checkbox *',
  'hover *',
  'upload *',
  'viewport *',
  'press *',
  'wait *',
  'screenshot',
  'screenshot *',
  'console',
  'console *',
  'network',
  'network *',
  'check',
  'check *',
  'events',
  'events *',
  'ga4',
  'ga4 *',
  'clear',
  'clear *',
  'intercept *',
  'perf *',
  'doctor',
  'doctor *',
  'auth list',
  'auth list *',
  'auth load *',
] as const;

/** 0.12.0（含）以前額外逐條寫入 excludedCommands 的敏感子指令 */
const LEGACY_ITEMIZED_EXCLUDED_PATTERNS = [
  'test *',
  'eval *',
  'install-browser*',
  'auth save *',
  'auth delete *',
] as const;

const LEGACY_EXCLUDED: ReadonlySet<string> = new Set([
  ...expandCliPatterns([...LEGACY_ITEMIZED_PATTERNS, ...LEGACY_ITEMIZED_EXCLUDED_PATTERNS], false),
  ...CLI_BIN_ALIASES.map((bin) => `${bin}:*`),
]);

const LEGACY_ALLOW: ReadonlySet<string> = new Set([
  ...expandCliPatterns(LEGACY_ITEMIZED_PATTERNS, true),
  ...CLI_BIN_ALIASES.map((bin) => `Bash(${bin}:*)`),
]);

/** 舊版寫入的 Write(...) 路徑規則；Claude Code 以 Edit(...) 涵蓋所有寫檔工具，改由 Edit 規則取代 */
function getLegacyDenyRules(stateDir: string = getStateDir(), homeDir: string = os.homedir()): Set<string> {
  const base = toTildePath(stateDir, homeDir);
  return new Set([`Write(${base}/policy.json)`]);
}

function expandCliPatterns(patterns: readonly string[], wrapBash: boolean): string[] {
  const out: string[] = [];
  for (const pat of patterns) {
    for (const bin of CLI_BIN_ALIASES) {
      const cmd = `${bin} ${pat}`;
      out.push(wrapBash ? `Bash(${cmd})` : cmd);
    }
  }
  return out;
}

export function getManagedSettingsPath(platform: NodeJS.Platform = os.platform()): string {
  if (platform === 'darwin') {
    return '/Library/Application Support/ClaudeCode/managed-settings.json';
  }
  if (platform === 'win32') {
    return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  }
  return '/etc/claude-code/managed-settings.json';
}

export function getClaudeSettingsPath(
  scope: ClaudeConfigScope,
  cwd: string = process.cwd(),
  homeDir: string = os.homedir(),
): string {
  if (scope === 'project') {
    return path.join(cwd, '.claude', 'settings.local.json');
  }
  return path.join(homeDir, '.claude', 'settings.json');
}

function toTildePath(targetPath: string, homeDir: string): string {
  const normalizedHome = path.resolve(homeDir);
  const normalizedTarget = path.resolve(targetPath);
  if (normalizedTarget === normalizedHome) {
    return '~';
  }
  if (normalizedTarget.startsWith(`${normalizedHome}${path.sep}`)) {
    const rel = normalizedTarget.slice(normalizedHome.length + 1).split(path.sep).join('/');
    return `~/${rel}`;
  }
  return normalizedTarget.split(path.sep).join('/');
}

export function getRequiredClaudeEntries(
  stateDir: string = getStateDir(),
  homeDir: string = os.homedir(),
): ClaudeRequiredEntries {
  const base = toTildePath(stateDir, homeDir);
  return {
    excludedCommands: expandCliPatterns(BROAD_PATTERNS, false),
    allowUnixSockets: [`${base}/daemon.sock`],
    permissionsAllow: [
      ...expandCliPatterns(BROAD_PATTERNS, true),
      `Read(${base}/screenshots/**)`,
      `Read(${base}/test-results/**)`,
      `Read(${base}/perf/**)`,
    ],
    permissionsAsk: expandCliPatterns(ASK_GATED_PATTERNS, true),
    permissionsDeny: [
      `Read(${base}/auth/**)`,
      `Read(${base}/policy.json)`,
      // Edit 規則涵蓋所有寫檔工具（Edit、Write、NotebookEdit），不需另列 Write
      `Edit(${base}/policy.json)`,
      `Read(${base}/perf/**/trace.json)`,
      `Read(${base}/test-results/**/*.zip)`,
    ],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function mergeListWithUpgrade(
  existing: unknown,
  required: string[],
  legacyToRetire?: ReadonlySet<string>,
): { next: string[]; added: string[]; removed: string[] } {
  const rawCurrent = getStringArray(existing);
  const removed: string[] = [];
  const requiredSet = new Set(required);
  const seenRequired = new Set<string>();
  const current = rawCurrent.filter((item) => {
    // 只整併 PlayPilot 自己的規則：過時的舊規則與重複項；使用者的其他規則原樣保留
    if (legacyToRetire?.has(item) || seenRequired.has(item)) {
      removed.push(item);
      return false;
    }
    if (requiredSet.has(item)) seenRequired.add(item);
    return true;
  });
  const currentSet = new Set(current);
  const added: string[] = [];
  const next = [...current];
  for (const item of required) {
    if (!currentSet.has(item)) {
      currentSet.add(item);
      next.push(item);
      added.push(item);
    }
  }
  return { next, added, removed };
}

export function mergeClaudeSettings(
  existing: Record<string, unknown>,
  options: { stateDir?: string; homeDir?: string } = {},
): ClaudeMergeResult {
  const required = getRequiredClaudeEntries(options.stateDir, options.homeDir);
  const merged = structuredClone(existing);

  const sandbox = isPlainObject(merged['sandbox']) ? { ...merged['sandbox'] } : {};
  const network = isPlainObject(sandbox['network']) ? { ...sandbox['network'] } : {};
  const permissions = isPlainObject(merged['permissions']) ? { ...merged['permissions'] } : {};

  const excluded = mergeListWithUpgrade(
    sandbox['excludedCommands'],
    required.excludedCommands,
    LEGACY_EXCLUDED,
  );
  const sockets = mergeListWithUpgrade(network['allowUnixSockets'], required.allowUnixSockets);
  const allow = mergeListWithUpgrade(
    permissions['allow'],
    required.permissionsAllow,
    LEGACY_ALLOW,
  );
  const ask = mergeListWithUpgrade(permissions['ask'], required.permissionsAsk);
  const deny = mergeListWithUpgrade(
    permissions['deny'],
    required.permissionsDeny,
    getLegacyDenyRules(options.stateDir, options.homeDir),
  );

  sandbox['excludedCommands'] = excluded.next;
  network['allowUnixSockets'] = sockets.next;
  sandbox['network'] = network;
  permissions['allow'] = allow.next;
  permissions['ask'] = ask.next;
  permissions['deny'] = deny.next;

  merged['sandbox'] = sandbox;
  merged['permissions'] = permissions;

  const added: ClaudeRequiredEntries = {
    excludedCommands: excluded.added,
    allowUnixSockets: sockets.added,
    permissionsAllow: allow.added,
    permissionsAsk: ask.added,
    permissionsDeny: deny.added,
  };
  const removedLegacyWildcards = [...excluded.removed, ...allow.removed, ...deny.removed];
  const changed =
    removedLegacyWildcards.length > 0 ||
    added.excludedCommands.length > 0 ||
    added.allowUnixSockets.length > 0 ||
    added.permissionsAllow.length > 0 ||
    added.permissionsAsk.length > 0 ||
    added.permissionsDeny.length > 0;

  return { merged, added, removedLegacyWildcards, changed };
}

export async function inspectManagedSettings(
  managedPath: string = getManagedSettingsPath(),
): Promise<ManagedSettingsInspection> {
  let raw: string;
  try {
    raw = await fs.readFile(managedPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, path: managedPath, warnings: [] };
    }
    return {
      exists: true,
      path: managedPath,
      warnings: [],
      error: `無法讀取組織設定檔 ${managedPath}: ${(err as Error).message}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return {
      exists: true,
      path: managedPath,
      warnings: [],
      error: `組織設定檔 ${managedPath} 不是合法 JSON: ${(err as Error).message}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return { exists: true, path: managedPath, warnings: [] };
  }

  const warnings: string[] = [];
  const sandbox = isPlainObject(parsed['sandbox']) ? parsed['sandbox'] : null;
  if (sandbox) {
    if (sandbox['allowUnsandboxedCommands'] === false) {
      warnings.push(
        '組織 managed-settings.json 設定了 sandbox.allowUnsandboxedCommands=false（無法透過逃生艙臨時關閉沙箱，請確認 excludedCommands 是否生效）',
      );
    }
    if (Array.isArray(sandbox['excludedCommands'])) {
      const managedExcluded = getStringArray(sandbox['excludedCommands']);
      const hasAnyPlayPilot = managedExcluded.some(
        (cmd) => cmd.startsWith('playpilot ') || cmd.startsWith('pp '),
      );
      if (!hasAnyPlayPilot) {
        warnings.push(
          `組織 managed-settings.json 定義了 sandbox.excludedCommands，但未包含 PlayPilot 指令規則；若組織政策覆寫個人設定，需請 IT 協助加入白名單`,
        );
      }
    }
  }

  return { exists: true, path: managedPath, warnings };
}

export async function inspectClaudeConfig(
  options: { homeDir?: string; stateDir?: string; managedPath?: string } = {},
): Promise<ClaudeConfigInspection> {
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const claudeDir = path.join(homeDir, '.claude');
  const settingsPath = getClaudeSettingsPath('user', process.cwd(), homeDir);
  const managed = await inspectManagedSettings(options.managedPath);
  const required = getRequiredClaudeEntries(stateDir, homeDir);

  let claudeDirExists = false;
  try {
    const stat = await fs.stat(claudeDir);
    claudeDirExists = stat.isDirectory();
  } catch {
    claudeDirExists = false;
  }

  const buildUnparsedInspection = (
    dirExists: boolean,
    settingsExists: boolean,
    parseError?: string,
  ): ClaudeConfigInspection => {
    const base: ClaudeConfigInspection = {
      claudeDirExists: dirExists,
      settingsPath,
      settingsExists,
      missingExcludedCommands: required.excludedCommands,
      missingPermissionsAllow: required.permissionsAllow,
      missingPermissionsAsk: required.permissionsAsk,
      missingPermissionsDeny: required.permissionsDeny,
      missingAllowUnixSockets: required.allowUnixSockets,
      legacyWildcardsPresent: [],
      managed,
    };
    if (parseError !== undefined) {
      base.parseError = parseError;
    }
    return base;
  };

  if (!claudeDirExists) {
    return buildUnparsedInspection(false, false);
  }

  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return buildUnparsedInspection(true, false);
    }
    return buildUnparsedInspection(true, true, `無法讀取 ${settingsPath}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return buildUnparsedInspection(true, true, `${settingsPath} JSON 格式錯誤: ${(err as Error).message}`);
  }

  if (!isPlainObject(parsed)) {
    return buildUnparsedInspection(true, true, `${settingsPath} 根節點必須是 JSON 物件`);
  }

  const { added, removedLegacyWildcards } = mergeClaudeSettings(parsed, { stateDir, homeDir });
  return {
    claudeDirExists: true,
    settingsPath,
    settingsExists: true,
    missingExcludedCommands: added.excludedCommands,
    missingPermissionsAllow: added.permissionsAllow,
    missingPermissionsAsk: added.permissionsAsk,
    missingPermissionsDeny: added.permissionsDeny,
    missingAllowUnixSockets: added.allowUnixSockets,
    legacyWildcardsPresent: removedLegacyWildcards,
    managed,
  };
}

export async function applyClaudeSettings(
  options: ApplyClaudeSettingsOptions = {},
): Promise<ApplyClaudeSettingsResult> {
  const scope = options.scope ?? 'user';
  const dryRun = options.dryRun ?? false;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const settingsPath = getClaudeSettingsPath(scope, cwd, homeDir);

  let existing: Record<string, unknown> = {};
  let fileExisted = false;
  let existingRaw = '';

  try {
    existingRaw = await fs.readFile(settingsPath, 'utf8');
    fileExisted = true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(
        `無法存取 ${settingsPath}（${code}）。Claude Code 設定檔受保護，請在一般終端機（非 AI 沙箱內）執行 playpilot setup-claude。`,
      );
    }
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  if (fileExisted && existingRaw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch (err: unknown) {
      throw new Error(`無法解析 ${settingsPath}（JSON 格式錯誤）：${(err as Error).message}。為避免覆蓋原檔，已中止寫入。`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${settingsPath} 根節點必須是 JSON 物件，已中止寫入。`);
    }
    existing = parsed;
  }

  const { merged, added, removedLegacyWildcards, changed } = mergeClaudeSettings(existing, {
    stateDir,
    homeDir,
  });
  const managed = await inspectManagedSettings(options.managedPath);
  const managedWarnings = [...managed.warnings];
  if (managed.error) {
    managedWarnings.push(managed.error);
  }

  let backupPath: string | null = null;
  if (!dryRun && changed) {
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    if (fileExisted) {
      backupPath = `${settingsPath}.playpilot.bak`;
      await fs.writeFile(backupPath, existingRaw, { mode: 0o600 });
    }
    const content = `${JSON.stringify(merged, null, 2)}\n`;
    const tmpPath = `${settingsPath}.playpilot.tmp.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, settingsPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  return {
    scope,
    settingsPath,
    backupPath,
    dryRun,
    changed,
    added,
    removedLegacyWildcards,
    managedWarnings,
  };
}

/** 規則過多時只列前幾項，避免輸出洗版 */
export function summarizeRules(rules: readonly string[], limit = 4): string {
  if (rules.length <= limit) return rules.join(', ');
  return `${rules.slice(0, limit).join(', ')} 等 ${rules.length} 項`;
}

export function formatApplyClaudeSettingsText(result: ApplyClaudeSettingsResult): string {
  const lines: string[] = [];
  if (!result.changed) {
    lines.push(`Claude Code 設定已是最新，無需變更：${result.settingsPath}`);
  } else {
    const verb = result.dryRun ? '[dry-run] 將更新' : '已更新';
    lines.push(`${verb} Claude Code 設定：${result.settingsPath}`);
    if (result.backupPath) {
      lines.push(`原檔備份：${result.backupPath}`);
    }
    if (result.removedLegacyWildcards.length > 0) {
      lines.push(`  - 移除過時或重複的舊規則: ${summarizeRules(result.removedLegacyWildcards)}`);
    }
    if (result.added.excludedCommands.length > 0) {
      lines.push(`  + sandbox.excludedCommands: ${result.added.excludedCommands.join(', ')}`);
    }
    if (result.added.allowUnixSockets.length > 0) {
      lines.push(`  + sandbox.network.allowUnixSockets: ${result.added.allowUnixSockets.join(', ')}`);
    }
    if (result.added.permissionsAllow.length > 0) {
      lines.push(`  + permissions.allow: ${result.added.permissionsAllow.join(', ')}`);
    }
    if (result.added.permissionsAsk.length > 0) {
      lines.push(`  + permissions.ask: ${result.added.permissionsAsk.join(', ')}`);
    }
    if (result.added.permissionsDeny.length > 0) {
      lines.push(`  + permissions.deny: ${result.added.permissionsDeny.join(', ')}`);
    }
    if (!result.dryRun) {
      lines.push('請重新啟動 Claude Code 以套用最新設定。');
    }
  }

  for (const warning of result.managedWarnings) {
    lines.push(`[WARN] ${warning}`);
  }

  return lines.join('\n');
}
