import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDaemonRunning, sendCommand } from '../src/client.js';
import { startDaemonServer, type RunningDaemon } from '../src/daemon/server.js';
import {
  validateAuthName,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ConsoleEntry,
  type EvalData,
  type OpenData,
  type ScreenshotData,
  type SnapshotData,
  type StatusData,
} from '../src/protocol.js';

describe('PlayPilot daemon integration', () => {
  let tmpHome = '';
  let daemon: RunningDaemon | null = null;
  let testServer: http.Server | null = null;
  const originalHome = process.env['PLAYPILOT_HOME'];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-test-'));
    process.env['PLAYPILOT_HOME'] = tmpHome;
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.shutdown();
      daemon = null;
    }
    if (testServer) {
      await new Promise<void>((resolve) => testServer?.close(() => resolve()));
      testServer = null;
    }
    if (originalHome === undefined) {
      delete process.env['PLAYPILOT_HOME'];
    } else {
      process.env['PLAYPILOT_HOME'] = originalHome;
    }
    if (tmpHome) {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('starts daemon, opens a page, captures console errors, takes screenshot, and cleans up', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });
    expect(await isDaemonRunning()).toBe(true);

    const status = await sendCommand<StatusData>({ action: 'status' });
    expect(status.running).toBe(true);
    expect(status.headed).toBe(false);

    const html = encodeURIComponent(
      '<!doctype html><html><head><title>PlayPilot Test</title></head><body><h1>Hello PlayPilot</h1><script>console.error("test-error-boom")</script></body></html>',
    );
    const openRes = await sendCommand<OpenData>({
      action: 'open',
      url: `data:text/html,${html}`,
    });
    expect(openRes.title).toBe('PlayPilot Test');
    expect(openRes.newConsoleErrors).toBeGreaterThanOrEqual(1);

    const consoleErrors = await sendCommand<ConsoleEntry[]>({
      action: 'console',
      level: 'error',
    });
    expect(consoleErrors.some((entry) => entry.text.includes('test-error-boom'))).toBe(true);

    const checkRes = await sendCommand<CheckData>({ action: 'check' });
    expect(checkRes.ok).toBe(false);
    expect(checkRes.consoleErrors.length).toBeGreaterThanOrEqual(1);

    const shot = await sendCommand<ScreenshotData>({ action: 'screenshot' });
    const stat = await fs.stat(shot.path);
    expect(stat.size).toBeGreaterThan(0);

    await daemon.shutdown();
    daemon = null;
    expect(await isDaemonRunning()).toBe(false);
  }, 30_000);

  it('supports snapshot @eN refs, fill, click, wait, press, and eval', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const html = encodeURIComponent(`<!doctype html>
      <html>
        <head><title>Form Page</title></head>
        <body>
          <h1>登入表單</h1>
          <label for="user">使用者名稱</label>
          <input id="user" type="text" />
          <input id="secret" type="password" value="super-secret" />
          <button id="submit">送出</button>
          <p id="result"></p>
          <script>
            document.getElementById('submit').addEventListener('click', () => {
              const name = document.getElementById('user').value;
              document.getElementById('result').textContent = '歡迎 ' + name;
            });
          </script>
        </body>
      </html>`);

    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });

    const snap = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true });
    expect(snap.elements.length).toBe(3);

    const userInput = snap.elements.find((e) => e.name === '使用者名稱');
    const secretInput = snap.elements.find((e) => e.inputType === 'password');
    const submitBtn = snap.elements.find((e) => e.role === 'button' && e.name === '送出');

    expect(userInput).toBeDefined();
    expect(secretInput?.value).toBeUndefined();
    expect(submitBtn).toBeDefined();

    await sendCommand({ action: 'fill', target: userInput!.ref, value: 'AhZheng' });
    await sendCommand({ action: 'click', target: submitBtn!.ref });
    await sendCommand({ action: 'wait', text: '歡迎 AhZheng' });
    await sendCommand({ action: 'press', key: 'Escape' });

    const evalRes = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('result')?.textContent",
    });
    expect(evalRes.result).toBe('歡迎 AhZheng');
  }, 30_000);

  it('saves, loads, lists, and deletes auth storageState safely', async () => {
    expect(() => validateAuthName('../escape')).toThrow();
    expect(validateAuthName('work_stage-1')).toBe('work_stage-1');

    testServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Auth Test</title></head><body>OK</body></html>');
    });

    const port = await new Promise<number>((resolve) => {
      testServer!.listen(0, '127.0.0.1', () => {
        const addr = testServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const url = `http://127.0.0.1:${port}/`;
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });
    await sendCommand<OpenData>({ action: 'open', url });

    await sendCommand<EvalData>({
      action: 'eval',
      expression: "(() => { localStorage.setItem('pp_key', 'persisted'); document.cookie = 'pp_cookie=yes; path=/'; return true; })",
    });

    const saved = await sendCommand<AuthSaveData>({ action: 'auth-save', name: 'demo' });
    expect(saved.name).toBe('demo');
    const stat = await fs.stat(saved.path);
    expect(stat.mode & 0o777).toBe(0o600);

    const list1 = await sendCommand<AuthListData>({ action: 'auth-list' });
    expect(list1.profiles).toEqual(['demo']);

    const loaded = await sendCommand<AuthLoadData>({ action: 'auth-load', name: 'demo' });
    expect(loaded.loaded).toBe(true);

    await sendCommand<OpenData>({ action: 'open', url });
    const restored = await sendCommand<EvalData>({
      action: 'eval',
      expression: "(() => ({ ls: localStorage.getItem('pp_key'), cookie: document.cookie }))",
    });
    expect(restored.result).toEqual({ ls: 'persisted', cookie: 'pp_cookie=yes' });

    const deleted = await sendCommand<AuthDeleteData>({ action: 'auth-delete', name: 'demo' });
    expect(deleted.deleted).toBe(true);

    const list2 = await sendCommand<AuthListData>({ action: 'auth-list' });
    expect(list2.profiles).toEqual([]);
  }, 30_000);
});
