import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDaemonRunning, sendCommand } from '../src/client.js';
import { startDaemonServer, type RunningDaemon } from '../src/daemon/server.js';
import {
  parseViewportArgs,
  validateAuthName,
  validateQueueName,
  type AssertResult,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ConsoleEntry,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedNavEntry,
  type OpenData,
  type QueueEventEntry,
  type ScreenshotData,
  type SnapshotData,
  type StatusData,
  type ViewportData,
  type WatchQueueData,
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

  it('limits snapshot output by scope, viewport, and limit', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const html = encodeURIComponent(`<!doctype html>
      <html>
        <head><title>Scope Page</title></head>
        <body style="margin:0">
          <nav id="nav"><a href="/a">A</a><a href="/b">B</a></nav>
          <main id="main"><button>M1</button><button>M2</button><button>M3</button></main>
          <div style="height:5000px"></div>
          <button id="far">Far</button>
        </body>
      </html>`);
    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });

    const all = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true });
    expect(all.total).toBe(6);
    expect(all.elements).toHaveLength(6);

    const limited = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true, limit: 2 });
    expect(limited.total).toBe(6);
    expect(limited.elements.map((e) => e.ref)).toEqual(['@e1', '@e2']);

    const unlimited = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true, limit: 0 });
    expect(unlimited.total).toBe(6);
    expect(unlimited.elements).toHaveLength(6);

    const scoped = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true, scope: '#main' });
    expect(scoped.elements.map((e) => e.name)).toEqual(['M1', 'M2', 'M3']);

    const navSnap = await sendCommand<SnapshotData>({ action: 'snapshot', scope: '#nav' });
    expect(navSnap.elements).toHaveLength(2);

    const inView = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true, viewportOnly: true });
    expect(inView.elements.some((e) => e.name === 'Far')).toBe(false);
    expect(inView.total).toBe(5);

    await expect(sendCommand({ action: 'snapshot', scope: '#missing' })).rejects.toThrow(/找不到 scope/);
    await expect(sendCommand({ action: 'snapshot', scope: '##invalid' })).rejects.toThrow(/不是合法的 CSS selector/);
  }, 30_000);

  it('supports @eN as snapshot scope', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });
    const html = encodeURIComponent(
      '<!doctype html><html><body><div role="tab" tabindex="0"><button>Inner</button></div><button>Outer</button></body></html>',
    );
    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });
    const first = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true });
    const tab = first.elements.find((e) => e.role === 'tab');
    expect(tab).toBeDefined();
    const scoped = await sendCommand<SnapshotData>({ action: 'snapshot', interactiveOnly: true, scope: tab!.ref });
    expect(scoped.elements.map((e) => e.name)).toEqual(['Inner']);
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

  it('supports select, set-checked, hover, upload, and viewport commands', async () => {
    expect(parseViewportArgs('390', '844')).toEqual({ width: 390, height: 844 });
    expect(parseViewportArgs('768x1024')).toEqual({ width: 768, height: 1024 });
    expect(parseViewportArgs(undefined, undefined, { mobile: true })).toEqual({ width: 390, height: 844 });
    expect(parseViewportArgs(undefined, undefined, { tablet: true })).toEqual({ width: 768, height: 1024 });
    expect(parseViewportArgs(undefined, undefined, { desktop: true })).toEqual({ width: 1440, height: 900 });
    expect(() => parseViewportArgs(undefined, undefined, { mobile: true, desktop: true })).toThrow();
    expect(() => parseViewportArgs('0', '800')).toThrow();
    expect(() => parseViewportArgs('abc', '800')).toThrow();

    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const html = encodeURIComponent(`<!doctype html>
      <html>
        <head><title>M1 Controls</title></head>
        <body>
          <select id="size">
            <option value="s">Small</option>
            <option value="m">Medium</option>
            <option value="l">Large</option>
          </select>
          <input id="agree" type="checkbox" />
          <div id="hover-box" style="width:120px;height:40px;">Hover Me</div>
          <span id="hover-state">idle</span>
          <input id="file-input" type="file" multiple />
          <script>
            document.getElementById('hover-box').addEventListener('mouseenter', () => {
              document.getElementById('hover-state').textContent = 'hovered';
            });
          </script>
        </body>
      </html>`);

    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });

    // select by value & by label
    await sendCommand({ action: 'select', target: '#size', value: 'm' });
    let val = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('size').value",
    });
    expect(val.result).toBe('m');

    await sendCommand({ action: 'select', target: '#size', value: 'Large', byLabel: true });
    val = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('size').value",
    });
    expect(val.result).toBe('l');

    // set-checked true / false
    await sendCommand({ action: 'set-checked', target: '#agree', checked: true });
    let checked = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('agree').checked",
    });
    expect(checked.result).toBe(true);

    await sendCommand({ action: 'set-checked', target: '#agree', checked: false });
    checked = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('agree').checked",
    });
    expect(checked.result).toBe(false);

    // hover
    await sendCommand({ action: 'hover', target: '#hover-box' });
    const hoverState = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('hover-state').textContent",
    });
    expect(hoverState.result).toBe('hovered');

    // upload
    const sampleFile = path.join(tmpHome, 'upload-demo.txt');
    await fs.writeFile(sampleFile, 'hello playpilot', 'utf8');
    await sendCommand({ action: 'upload', target: '#file-input', files: [sampleFile] });
    const uploadedNames = await sendCommand<EvalData>({
      action: 'eval',
      expression: "Array.from(document.getElementById('file-input').files).map((f) => f.name)",
    });
    expect(uploadedNames.result).toEqual(['upload-demo.txt']);

    await expect(
      sendCommand({ action: 'upload', target: '#file-input', files: [path.join(tmpHome, 'missing.txt')] }),
    ).rejects.toThrow('找不到欲上傳的檔案');

    // viewport
    const vp = await sendCommand<ViewportData>({ action: 'viewport', width: 390, height: 844 });
    expect(vp).toEqual({ width: 390, height: 844 });
    const status = await sendCommand<StatusData>({ action: 'status' });
    expect(status.viewport).toEqual({ width: 390, height: 844 });
    const innerWidth = await sendCommand<EvalData>({
      action: 'eval',
      expression: 'window.innerWidth',
    });
    expect(innerWidth.result).toBe(390);
  }, 30_000);

  it('captures watched global queue pushes across navigation and parses GA4 /g/collect', async () => {
    expect(() => validateQueueName('bad;alert(1)')).toThrow();
    expect(validateQueueName('demoQueue_1')).toBe('demoQueue_1');

    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/next') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Next Page</title></head><body><h1>Arrived</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Queue Test</title></head>
          <body>
            <button id="go">Go Next</button>
            <script>
              window.demoQueue = window.demoQueue || [];
              window.demoQueue.push({ event: 'page_view', step: 1 });

              // 模擬第三方 SDK 覆寫 push
              const origPush = window.demoQueue.push;
              window.demoQueue.push = function(...args) {
                return origPush.apply(this, args);
              };
              window.demoQueue.push({ event: 'sdk_ready', step: 2 });

              document.getElementById('go').addEventListener('click', () => {
                window.demoQueue.push({ event: 'before_redirect', item: 'sku-99' });
                fetch('/g/collect?v=2&tid=G-TEST999&en=begin_checkout&ep.currency=TWD&epn.value=990', {
                  method: 'POST',
                  keepalive: true,
                });
                window.location.href = '/next';
              });
            </script>
          </body>
        </html>`);
    });

    const port = await new Promise<number>((resolve) => {
      testServer!.listen(0, '127.0.0.1', () => {
        const addr = testServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });
    const watchRes = await sendCommand<WatchQueueData>({
      action: 'watch-queue',
      names: ['demoQueue'],
    });
    expect(watchRes.queues).toEqual(['demoQueue']);

    await sendCommand<OpenData>({ action: 'open', url: `http://127.0.0.1:${port}/` });
    await sendCommand({ action: 'click', target: '#go' });
    await sendCommand({ action: 'wait', text: 'Arrived' });

    const events = await sendCommand<QueueEventEntry[]>({
      action: 'events',
      queue: 'demoQueue',
    });
    const eventNames = events.map((e) => e.eventName);
    expect(eventNames).toEqual(['page_view', 'sdk_ready', 'before_redirect']);
    expect(events[2]?.payload).toEqual({ event: 'before_redirect', item: 'sku-99' });

    const ga4Events = await sendCommand<Ga4EventEntry[]>({
      action: 'ga4',
      eventName: 'begin_checkout',
    });
    expect(ga4Events).toHaveLength(1);
    expect(ga4Events[0]).toMatchObject({
      measurementId: 'G-TEST999',
      eventName: 'begin_checkout',
      params: { currency: 'TWD', value: 990 },
    });
  }, 30_000);

  it('intercepts navigation redirects and popups without reporting false network errors', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/checkout')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Checkout Page</body></html>');
        return;
      }
      if (req.url?.startsWith('/promo')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Promo Popup</body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Intercept Home</title></head>
          <body>
            <a id="go-checkout" href="/checkout?plan=pro">Go Checkout</a>
            <a id="open-promo" href="/promo?src=cta" target="_blank">Open Promo</a>
          </body>
        </html>`);
    });

    const port = await new Promise<number>((resolve) => {
      testServer!.listen(0, '127.0.0.1', () => {
        const addr = testServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const homeUrl = `http://127.0.0.1:${port}/`;
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const cfg = await sendCommand<InterceptConfig>({
      action: 'intercept-set',
      navigation: '/checkout',
      popup: 'block',
    });
    expect(cfg).toEqual({ navigation: '/checkout', popup: 'block' });

    await sendCommand<OpenData>({ action: 'open', url: homeUrl });

    // 點擊導覽連結應被攔截，停留在原頁
    await sendCommand({ action: 'click', target: '#go-checkout' });
    await sendCommand({ action: 'wait', ms: 150 });
    const statusAfterNav = await sendCommand<StatusData>({ action: 'status' });
    expect(statusAfterNav.url).toBe(homeUrl);

    const navList = await sendCommand<InterceptedNavEntry[]>({
      action: 'intercept-list',
      kind: 'navigation',
    });
    expect(navList).toHaveLength(1);
    expect(navList[0]?.targetUrl).toContain('/checkout?plan=pro');
    expect(navList[0]?.blocked).toBe(true);

    // 主動攔截的跳轉不應造成 check 誤報 network error
    const checkRes = await sendCommand<CheckData>({ action: 'check' });
    expect(checkRes.ok).toBe(true);
    expect(checkRes.networkErrors).toHaveLength(0);

    // 點擊 target="_blank" 連結應被攔截並記錄目標 URL
    await sendCommand({ action: 'click', target: '#open-promo' });
    await sendCommand({ action: 'wait', ms: 200 });

    const popupList = await sendCommand<InterceptedNavEntry[]>({
      action: 'intercept-list',
      kind: 'popup',
    });
    expect(popupList).toHaveLength(1);
    expect(popupList[0]?.targetUrl).toContain('/promo?src=cta');
    expect(popupList[0]?.blocked).toBe(true);
  }, 30_000);

  it('evaluates all shared assertion types via assert command', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Assert Page</title></head>
          <body>
            <h1 id="heading">結帳確認</h1>
            <input id="coupon" value="VIP2026" />
            <div id="secret-banner" style="display:none">Hidden</div>
            <a id="pay-link" href="/pay/order-88">前往付款</a>
            <a id="help-link" href="/help" target="_blank">說明</a>
            <script>
              window.appQueue = [];
              window.appQueue.push({ event: 'begin_checkout', currency: 'TWD', value: 500 });
              fetch('/g/collect?v=2&tid=G-ASSERT1&en=begin_checkout&ep.currency=TWD&epn.value=500');
            </script>
          </body>
        </html>`);
    });

    const port = await new Promise<number>((resolve) => {
      testServer!.listen(0, '127.0.0.1', () => {
        const addr = testServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const url = `http://127.0.0.1:${port}/checkout`;
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });
    await sendCommand({ action: 'watch-queue', names: ['appQueue'] });
    await sendCommand({ action: 'intercept-set', navigation: '/pay/', popup: 'block' });
    await sendCommand<OpenData>({ action: 'open', url });
    await sendCommand({ action: 'click', target: '#pay-link' });
    await sendCommand({ action: 'click', target: '#help-link' });
    await sendCommand({ action: 'wait', ms: 200 });

    const rUrl = await sendCommand<AssertResult>({ action: 'assert', spec: { type: 'url', pattern: '/checkout' } });
    expect(rUrl.ok).toBe(true);

    const rUrlFail = await sendCommand<AssertResult>({ action: 'assert', spec: { type: 'url', pattern: '/cart' } });
    expect(rUrlFail.ok).toBe(false);

    const rText = await sendCommand<AssertResult>({ action: 'assert', spec: { type: 'text', text: '結帳確認' } });
    expect(rText.ok).toBe(true);

    const rTextTarget = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'text', text: '結帳', target: '#heading' },
    });
    expect(rTextTarget.ok).toBe(true);

    const rVisible = await sendCommand<AssertResult>({ action: 'assert', spec: { type: 'visible', target: '#heading' } });
    expect(rVisible.ok).toBe(true);

    const rHidden = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'hidden', target: '#secret-banner' },
    });
    expect(rHidden.ok).toBe(true);

    const rValue = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'value', target: '#coupon', expected: 'VIP2026' },
    });
    expect(rValue.ok).toBe(true);

    const rNoErrors = await sendCommand<AssertResult>({ action: 'assert', spec: { type: 'noErrors' } });
    expect(rNoErrors.ok).toBe(true);

    const rEvents = await sendCommand<AssertResult>({
      action: 'assert',
      spec: {
        type: 'events',
        queue: 'appQueue',
        event: 'begin_checkout',
        count: 1,
        match: { currency: 'TWD', value: 500 },
      },
    });
    expect(rEvents.ok).toBe(true);

    const rEventsFail = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'events', queue: 'appQueue', event: 'begin_checkout', count: 2 },
    });
    expect(rEventsFail.ok).toBe(false);

    const rGa4 = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'ga4', event: 'begin_checkout', count: 1, match: { currency: 'TWD', value: 500 } },
    });
    expect(rGa4.ok).toBe(true);

    const rNav = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'interceptedUrl', pattern: '/pay/order-88', count: 1 },
    });
    expect(rNav.ok).toBe(true);

    const rPopup = await sendCommand<AssertResult>({
      action: 'assert',
      spec: { type: 'popupUrl', pattern: '/help', count: 1 },
    });
    expect(rPopup.ok).toBe(true);
  }, 30_000);

  it('shows a non-blocking fake cursor and keeps it out of snapshot and screenshots', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0, cursor: true });

    const status = await sendCommand<StatusData>({ action: 'status' });
    expect(status.cursor).toBe(true);

    const html = encodeURIComponent(`<!doctype html>
      <html>
        <head><title>Cursor Page</title></head>
        <body style="height:3000px">
          <button id="btn" style="margin-top:1500px">Add</button>
          <span id="count">0</span>
          <script>
            document.getElementById('btn').addEventListener('click', () => {
              const el = document.getElementById('count');
              el.textContent = String(Number(el.textContent) + 1);
            });
          </script>
        </body>
      </html>`);
    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });

    // 第二次點擊時游標已停在按鈕上，若覆蓋層攔截指標事件，Playwright 會判定無法點擊
    await sendCommand({ action: 'click', target: '#btn' });
    await sendCommand({ action: 'click', target: '#btn' });
    const count = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.getElementById('count').textContent",
    });
    expect(count.result).toBe('2');

    const overlay = await sendCommand<EvalData>({
      action: 'eval',
      expression:
        "(() => { const el = document.querySelector('playpilot-cursor'); return el ? el.getAttribute('aria-hidden') + '|' + getComputedStyle(el).pointerEvents : null; })()",
    });
    expect(overlay.result).toBe('true|none');

    const snap = await sendCommand<SnapshotData>({ action: 'snapshot' });
    expect(snap.elements.map((e) => e.tag)).toEqual(['button']);

    const plain = await sendCommand<ScreenshotData>({ action: 'screenshot' });
    expect(plain.marked).toBeUndefined();

    const marked = await sendCommand<ScreenshotData>({ action: 'screenshot', mark: true, fullPage: true });
    expect(marked.marked).toBe(true);
    const markedStat = await fs.stat(marked.path);
    expect(markedStat.size).toBeGreaterThan(0);
    const leftover = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.querySelectorAll('playpilot-marker').length",
    });
    expect(leftover.result).toBe(0);

    // 換頁後最後互動位置失效，不應標記
    await sendCommand<OpenData>({ action: 'open', url: 'data:text/html,<title>Next</title><p>next</p>' });
    const afterNav = await sendCommand<ScreenshotData>({ action: 'screenshot', mark: true });
    expect(afterNav.marked).toBe(false);
  }, 30_000);

  it('does not render the fake cursor in headless mode by default but still supports --mark', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const status = await sendCommand<StatusData>({ action: 'status' });
    expect(status.cursor).toBe(false);

    await sendCommand<OpenData>({
      action: 'open',
      url: `data:text/html,${encodeURIComponent('<title>T</title><button id="b">B</button>')}`,
    });
    await sendCommand({ action: 'click', target: '#b' });
    const overlay = await sendCommand<EvalData>({
      action: 'eval',
      expression: "document.querySelector('playpilot-cursor') === null",
    });
    expect(overlay.result).toBe(true);

    const shot = await sendCommand<ScreenshotData>({ action: 'screenshot', mark: true });
    expect(shot.marked).toBe(true);
  }, 30_000);
});
