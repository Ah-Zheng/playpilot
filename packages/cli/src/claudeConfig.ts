import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getStateDir } from './protocol.js';

export type ClaudeConfigScope = 'user' | 'project';

export interface ClaudeRequiredEntries {
  excludedCommands: string[];
  allowUnixSockets: string[];
  permissionsAllow: string[];
  permissionsDeny: string[];
}

export interface ClaudeMergeResult {
  merged: Record<string, unknown>;
  added: ClaudeRequiredEntries;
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
  missingPermissionsDeny: string[];
  missingAllowUnixSockets: string[];
  parseError?: string;
  managed: ManagedSettingsInspection;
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
    excludedCommands: ['playpilot *', 'pp *'],
    allowUnixSockets: [`${base}/daemon.sock`],
    permissionsAllow: [
      'Bash(playpilot *)',
      'Bash(pp *)',
      `Read(${base}/screenshots/**)`,
      `Read(${base}/test-results/**)`,
      `Read(${base}/perf/**)`,
    ],
    permissionsDeny: [`Read(${base}/auth/**)`],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function appendMissing(existing: unknown, required: string[]): { next: string[]; added: string[] } {
  const current = getStringArray(existing);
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
  return { next, added };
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

  const excluded = appendMissing(sandbox['excludedCommands'], required.excludedCommands);
  const sockets = appendMissing(network['allowUnixSockets'], required.allowUnixSockets);
  const allow = appendMissing(permissions['allow'], required.permissionsAllow);
  const deny = appendMissing(permissions['deny'], required.permissionsDeny);

  sandbox['excludedCommands'] = excluded.next;
  network['allowUnixSockets'] = sockets.next;
  sandbox['network'] = network;
  permissions['allow'] = allow.next;
  permissions['deny'] = deny.next;

  merged['sandbox'] = sandbox;
  merged['permissions'] = permissions;

  const added: ClaudeRequiredEntries = {
    excludedCommands: excluded.added,
    allowUnixSockets: sockets.added,
    permissionsAllow: allow.added,
    permissionsDeny: deny.added,
  };
  const changed =
    added.excludedCommands.length > 0 ||
    added.allowUnixSockets.length > 0 ||
    added.permissionsAllow.length > 0 ||
    added.permissionsDeny.length > 0;

  return { merged, added, changed };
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
      const missing = ['playpilot *', 'pp *'].filter((cmd) => !managedExcluded.includes(cmd));
      if (missing.length > 0) {
        warnings.push(
          `組織 managed-settings.json 定義了 sandbox.excludedCommands，但未包含 ${missing.join('、')}；若組織政策覆寫個人設定，需請 IT 協助加入白名單`,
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

  if (!claudeDirExists) {
    return {
      claudeDirExists: false,
      settingsPath,
      settingsExists: false,
      missingExcludedCommands: required.excludedCommands,
      missingPermissionsAllow: required.permissionsAllow,
      missingPermissionsDeny: required.permissionsDeny,
      missingAllowUnixSockets: required.allowUnixSockets,
      managed,
    };
  }

  let raw: string;
  try {
    raw = await fs.readFile(settingsPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        claudeDirExists: true,
        settingsPath,
        settingsExists: false,
        missingExcludedCommands: required.excludedCommands,
        missingPermissionsAllow: required.permissionsAllow,
        missingPermissionsDeny: required.permissionsDeny,
        missingAllowUnixSockets: required.allowUnixSockets,
        managed,
      };
    }
    return {
      claudeDirExists: true,
      settingsPath,
      settingsExists: true,
      missingExcludedCommands: required.excludedCommands,
      missingPermissionsAllow: required.permissionsAllow,
      missingPermissionsDeny: required.permissionsDeny,
      missingAllowUnixSockets: required.allowUnixSockets,
      parseError: `無法讀取 ${settingsPath}: ${(err as Error).message}`,
      managed,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    return {
      claudeDirExists: true,
      settingsPath,
      settingsExists: true,
      missingExcludedCommands: required.excludedCommands,
      missingPermissionsAllow: required.permissionsAllow,
      missingPermissionsDeny: required.permissionsDeny,
      missingAllowUnixSockets: required.allowUnixSockets,
      parseError: `${settingsPath} JSON 格式錯誤: ${(err as Error).message}`,
      managed,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      claudeDirExists: true,
      settingsPath,
      settingsExists: true,
      missingExcludedCommands: required.excludedCommands,
      missingPermissionsAllow: required.permissionsAllow,
      missingPermissionsDeny: required.permissionsDeny,
      missingAllowUnixSockets: required.allowUnixSockets,
      parseError: `${settingsPath} 根節點必須是 JSON 物件`,
      managed,
    };
  }

  const { added } = mergeClaudeSettings(parsed, { stateDir, homeDir });
  return {
    claudeDirExists: true,
    settingsPath,
    settingsExists: true,
    missingExcludedCommands: added.excludedCommands,
    missingPermissionsAllow: added.permissionsAllow,
    missingPermissionsDeny: added.permissionsDeny,
    missingAllowUnixSockets: added.allowUnixSockets,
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

  const { merged, added, changed } = mergeClaudeSettings(existing, { stateDir, homeDir });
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
    const tmpPath = `${settingsPath}.playpilot.tmp.${process.pid}`;
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, settingsPath);
  }

  return {
    scope,
    settingsPath,
    backupPath,
    dryRun,
    changed,
    added,
    managedWarnings,
  };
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
    if (result.added.excludedCommands.length > 0) {
      lines.push(`  + sandbox.excludedCommands: ${result.added.excludedCommands.join(', ')}`);
    }
    if (result.added.allowUnixSockets.length > 0) {
      lines.push(`  + sandbox.network.allowUnixSockets: ${result.added.allowUnixSockets.join(', ')}`);
    }
    if (result.added.permissionsAllow.length > 0) {
      lines.push(`  + permissions.allow: ${result.added.permissionsAllow.join(', ')}`);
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
