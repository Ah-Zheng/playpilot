import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyClaudeSettings,
  formatApplyClaudeSettingsText,
  inspectClaudeConfig,
  inspectManagedSettings,
  mergeClaudeSettings,
} from '../packages/cli/src/claudeConfig.js';
import { isSandboxErrorText } from '../packages/cli/src/client.js';

describe('claudeConfig 與沙箱偵測', () => {
  let tmpDir: string;
  let fakeHome: string;
  let fakeProject: string;
  let fakeStateDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-claude-cfg-'));
    fakeHome = path.join(tmpDir, 'home');
    fakeProject = path.join(tmpDir, 'project');
    fakeStateDir = path.join(fakeHome, '.playpilot');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeProject, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('mergeClaudeSettings 保留既有設定、只增量補齊缺漏且不重複', () => {
    const existing = {
      theme: 'dark',
      sandbox: {
        enabled: true,
        excludedCommands: ['docker *', 'playpilot *'],
        network: {
          allowUnixSockets: ['~/.ssh/agent.sock'],
        },
      },
      permissions: {
        allow: ['Bash(git *)'],
      },
    };

    const first = mergeClaudeSettings(existing, { stateDir: fakeStateDir, homeDir: fakeHome });
    expect(first.changed).toBe(true);
    expect(first.added.excludedCommands).toEqual(['pp *']);
    expect(first.added.allowUnixSockets).toEqual(['~/.playpilot/daemon.sock']);
    expect(first.added.permissionsAllow).toEqual([
      'Bash(playpilot *)',
      'Bash(pp *)',
      'Read(~/.playpilot/screenshots/**)',
      'Read(~/.playpilot/test-results/**)',
      'Read(~/.playpilot/perf/**)',
    ]);
    expect(first.added.permissionsDeny).toEqual(['Read(~/.playpilot/auth/**)']);
    expect(first.merged['theme']).toBe('dark');
    expect((first.merged['sandbox'] as Record<string, unknown>)['enabled']).toBe(true);

    // 冪等：再合併一次不應有變動
    const second = mergeClaudeSettings(first.merged, { stateDir: fakeStateDir, homeDir: fakeHome });
    expect(second.changed).toBe(false);
    expect(second.added.excludedCommands).toEqual([]);
    expect(second.added.permissionsAllow).toEqual([]);
    expect(second.added.permissionsDeny).toEqual([]);
    expect(second.added.allowUnixSockets).toEqual([]);
  });

  it('applyClaudeSettings 支援 --dry-run 不寫入檔案', async () => {
    const result = await applyClaudeSettings({
      scope: 'user',
      dryRun: true,
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });

    expect(result.changed).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.backupPath).toBeNull();
    await expect(fs.access(result.settingsPath)).rejects.toThrow();
    expect(formatApplyClaudeSettingsText(result)).toContain('[dry-run] 將更新');
  });

  it('applyClaudeSettings 會備份既有 settings.json 並寫入合併後的合法 JSON', async () => {
    const claudeDir = path.join(fakeHome, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'sonnet' }, null, 2), 'utf8');

    const result = await applyClaudeSettings({
      scope: 'user',
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });

    expect(result.changed).toBe(true);
    expect(result.backupPath).toBe(`${settingsPath}.playpilot.bak`);

    const backup = JSON.parse(await fs.readFile(result.backupPath!, 'utf8')) as Record<string, unknown>;
    expect(backup).toEqual({ model: 'sonnet' });

    const written = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(written['model']).toBe('sonnet');
    expect((written['sandbox'] as Record<string, unknown>)['excludedCommands']).toEqual(['playpilot *', 'pp *']);
  });

  it('applyClaudeSettings 支援 project scope 寫入 .claude/settings.local.json', async () => {
    const result = await applyClaudeSettings({
      scope: 'project',
      cwd: fakeProject,
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });

    expect(result.settingsPath).toBe(path.join(fakeProject, '.claude', 'settings.local.json'));
    expect(result.changed).toBe(true);
    const written = JSON.parse(await fs.readFile(result.settingsPath, 'utf8')) as Record<string, unknown>;
    expect((written['permissions'] as Record<string, unknown>)['deny']).toEqual(['Read(~/.playpilot/auth/**)']);
  });

  it('applyClaudeSettings 遇到損毀的 JSON 會拒絕覆寫並回報明確錯誤', async () => {
    const claudeDir = path.join(fakeHome, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(settingsPath, '{ invalid json', 'utf8');

    await expect(
      applyClaudeSettings({
        scope: 'user',
        homeDir: fakeHome,
        stateDir: fakeStateDir,
        managedPath: path.join(tmpDir, 'no-managed.json'),
      }),
    ).rejects.toThrow(/JSON 格式錯誤/);
  });

  it('inspectManagedSettings 偵測組織鎖定的 sandbox 設定並給出警告', async () => {
    const managedPath = path.join(tmpDir, 'managed-settings.json');
    await fs.writeFile(
      managedPath,
      JSON.stringify({
        sandbox: {
          enabled: true,
          allowUnsandboxedCommands: false,
          excludedCommands: ['docker *'],
        },
      }),
      'utf8',
    );

    const inspection = await inspectManagedSettings(managedPath);
    expect(inspection.exists).toBe(true);
    expect(inspection.warnings.length).toBe(2);
    expect(inspection.warnings[0]).toContain('allowUnsandboxedCommands=false');
    expect(inspection.warnings[1]).toContain('playpilot *');
  });

  it('inspectClaudeConfig 在 ~/.claude 不存在與設定完整時回報正確狀態', async () => {
    const missing = await inspectClaudeConfig({
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });
    expect(missing.claudeDirExists).toBe(false);

    await applyClaudeSettings({
      scope: 'user',
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });

    const configured = await inspectClaudeConfig({
      homeDir: fakeHome,
      stateDir: fakeStateDir,
      managedPath: path.join(tmpDir, 'no-managed.json'),
    });
    expect(configured.claudeDirExists).toBe(true);
    expect(configured.settingsExists).toBe(true);
    expect(configured.missingExcludedCommands).toEqual([]);
    expect(configured.missingPermissionsAllow).toEqual([]);
    expect(configured.missingPermissionsDeny).toEqual([]);
    expect(configured.missingAllowUnixSockets).toEqual([]);
  });

  it('isSandboxErrorText 能辨識 macOS Seatbelt 沙箱錯誤特徵', () => {
    expect(isSandboxErrorText('FATAL:base/mac/mac_util.mm Operation not permitted')).toBe(true);
    expect(isSandboxErrorText('MachPortRendezvousServer: Permission denied (1100)')).toBe(true);
    expect(isSandboxErrorText('ProcessSingleton: Failed to bind()')).toBe(true);
    expect(isSandboxErrorText('connect EPERM /Users/me/.playpilot/daemon.sock')).toBe(true);
    expect(isSandboxErrorText('找不到可用瀏覽器')).toBe(false);
  });
});
