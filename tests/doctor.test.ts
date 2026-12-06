import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDaemonArgs, readDaemonError } from '../packages/cli/src/client.js';
import { parseCliArgs, parseDaemonRequestLine } from '../packages/cli/src/daemon/server.js';
import { formatDoctorText, getBrowsersPath, runDoctor, type DoctorReport } from '../packages/cli/src/doctor.js';
import { resolveFillInputValue } from '../packages/cli/src/input.js';
import { getDaemonErrorPath } from '../packages/cli/src/protocol.js';

describe('doctor / client / server CLI helpers', () => {
  let tmpHome: string;
  const origHome = process.env['PLAYPILOT_HOME'];
  const origBrowser = process.env['PLAYPILOT_BROWSER'];
  const origBrowsersPath = process.env['PLAYWRIGHT_BROWSERS_PATH'];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-doctor-'));
    process.env['PLAYPILOT_HOME'] = tmpHome;
    delete process.env['PLAYPILOT_BROWSER'];
    delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
  });

  afterEach(async () => {
    if (origHome === undefined) delete process.env['PLAYPILOT_HOME'];
    else process.env['PLAYPILOT_HOME'] = origHome;
    if (origBrowser === undefined) delete process.env['PLAYPILOT_BROWSER'];
    else process.env['PLAYPILOT_BROWSER'] = origBrowser;
    if (origBrowsersPath === undefined) delete process.env['PLAYWRIGHT_BROWSERS_PATH'];
    else process.env['PLAYWRIGHT_BROWSERS_PATH'] = origBrowsersPath;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('getBrowsersPath 優先採用 PLAYWRIGHT_BROWSERS_PATH，否則回傳平台預設路徑', () => {
    expect(getBrowsersPath()).toContain('ms-playwright');
    process.env['PLAYWRIGHT_BROWSERS_PATH'] = '/custom/pw-browsers';
    expect(getBrowsersPath()).toBe('/custom/pw-browsers');
  });

  it('runDoctor 在 PLAYPILOT_BROWSER 非法時回報 error 且不偽報 auto', async () => {
    process.env['PLAYPILOT_BROWSER'] = 'firefox';
    await fs.chmod(tmpHome, 0o755);

    const report = await runDoctor();
    expect(report.ok).toBe(false);
    expect(report.browserPreference).toBe('firefox');
    expect(report.resolvedBrowser).toBeNull();
    expect(report.checks.some((c) => c.name === 'PLAYPILOT_BROWSER' && c.level === 'error')).toBe(true);
    expect(report.checks.some((c) => c.name === 'browser')).toBe(false);
    expect(report.checks.some((c) => c.name === 'state dir' && c.level === 'warn')).toBe(true);
  });

  it('formatDoctorText 呈現版本、安裝型態與各檢核徽章', () => {
    const sample: DoctorReport = {
      ok: false,
      version: '0.1.0',
      node: 'v26.0.0',
      platform: 'darwin-arm64',
      packageRoot: null,
      browsersPath: '/tmp/pw',
      browserPreference: 'auto',
      resolvedBrowser: 'chrome',
      checks: [
        { name: 'node', level: 'ok', detail: 'v26.0.0' },
        { name: 'state dir', level: 'warn', detail: '權限過寬' },
        { name: 'browser', level: 'error', detail: '找不到' },
      ],
    };
    const text = formatDoctorText(sample);
    expect(text).toContain('PlayPilot 0.1.0 (darwin-arm64)');
    expect(text).toContain('原始碼／開發模式');
    expect(text).toContain('[OK]   node: v26.0.0');
    expect(text).toContain('[WARN] state dir: 權限過寬');
    expect(text).toContain('[FAIL] browser: 找不到');
  });

  it('buildDaemonArgs 與 parseCliArgs 正確往返傳遞選項', () => {
    const args = buildDaemonArgs('/app/server.js', {
      headed: true,
      idleMinutes: 5,
      authProfile: 'work',
      browser: 'chrome',
      cursor: false,
    });
    expect(args).toEqual([
      '/app/server.js',
      '--headed',
      '--idle-timeout',
      '300000',
      '--auth',
      'work',
      '--browser',
      'chrome',
      '--no-cursor',
    ]);

    const parsed = parseCliArgs(args.slice(1));
    expect(parsed).toEqual({
      headed: true,
      idleTimeoutMs: 300_000,
      authProfile: 'work',
      browser: 'chrome',
      cursor: false,
    });
  });

  it('readDaemonError 讀出 daemon 啟動失敗錯誤檔內容', async () => {
    await fs.writeFile(getDaemonErrorPath(), '找不到可用瀏覽器\n', { mode: 0o600 });
    expect(await readDaemonError()).toBe('找不到可用瀏覽器');
  });

  it('runDoctor 在 ~/.claude 存在但缺少設定時回報 warn，並提示 playpilot setup-claude', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-home-'));
    try {
      await fs.mkdir(path.join(fakeHome, '.claude'), { recursive: true });
      await fs.writeFile(path.join(fakeHome, '.claude', 'settings.json'), '{}', 'utf8');

      const report = await runDoctor({
        homeDir: fakeHome,
        managedPath: path.join(fakeHome, 'no-managed.json'),
      });
      const claudeCheck = report.checks.find((c) => c.name === 'claude settings');
      expect(claudeCheck).toBeDefined();
      expect(claudeCheck?.level).toBe('warn');
      expect(claudeCheck?.detail).toContain('playpilot setup-claude');
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it('parseDaemonRequestLine 拒絕非物件 JSON、null 與缺少 id/action 的畸形請求', () => {
    expect(parseDaemonRequestLine('{bad')).toBeNull();
    expect(parseDaemonRequestLine('null')).toBeNull();
    expect(parseDaemonRequestLine('[]')).toBeNull();
    expect(parseDaemonRequestLine('123')).toBeNull();
    expect(parseDaemonRequestLine('{"action":"status"}')).toBeNull();
    expect(parseDaemonRequestLine('{"id":"1"}')).toBeNull();

    expect(parseDaemonRequestLine('{"id":"req-1","action":"status"}')).toEqual({
      id: 'req-1',
      action: 'status',
    });
  });

  it('resolveFillInputValue 強制 --from-env 使用 PLAYPILOT_INPUT_ 前綴並限制 --stdin 大小', async () => {
    await expect(resolveFillInputValue('direct', { stdin: false })).resolves.toBe('direct');
    await expect(resolveFillInputValue(undefined, { stdin: false })).rejects.toThrow(/請提供要填入/);
    await expect(resolveFillInputValue('a', { fromEnv: 'PLAYPILOT_INPUT_X', stdin: false })).rejects.toThrow(
      /只能擇一/,
    );
    await expect(
      resolveFillInputValue(undefined, { fromEnv: 'ANTHROPIC_API_KEY', stdin: false }, { env: { ANTHROPIC_API_KEY: 'sk-1' } }),
    ).rejects.toThrow(/PLAYPILOT_INPUT_/);
    await expect(
      resolveFillInputValue(
        undefined,
        { fromEnv: 'PLAYPILOT_INPUT_TOKEN', stdin: false },
        { env: { PLAYPILOT_INPUT_TOKEN: 'safe-token' } },
      ),
    ).resolves.toBe('safe-token');

    async function* mockStream(chunks: string[]): AsyncGenerator<string> {
      for (const c of chunks) yield c;
    }
    await expect(
      resolveFillInputValue(undefined, { stdin: true }, { stdin: mockStream(['hello world\n']) }),
    ).resolves.toBe('hello world');
    await expect(
      resolveFillInputValue(undefined, { stdin: true }, { stdin: mockStream(['123456']), maxBytes: 4 }),
    ).rejects.toThrow(/超過上限/);
  });
});
