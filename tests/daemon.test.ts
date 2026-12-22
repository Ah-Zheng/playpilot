import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDaemonRunning, sendCommand } from '../packages/cli/src/client.js';
import { startDaemonServer, type DaemonOptions, type RunningDaemon } from '../packages/cli/src/daemon/server.js';
import {
  parseViewportArgs,
  validateAuthName,
  validateQueueName,
  type ActionResultData,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ClearData,
  type ConsoleEntry,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedNavEntry,
  type MarkData,
  type NetworkEntry,
  type OpenData,
  type QueueEventEntry,
  type ScreenshotData,
  type SnapshotData,
  type StatusData,
  type ViewportData,
  type WatchQueueData,
} from '../packages/cli/src/protocol.js';
import { filterNetLogRequests, readNetLogFile, type NetLogRequest } from '../packages/shared/src/netlog.js';

describe('PlayPilot daemon integration', () => {
  let tmpHome = '';
  let daemon: RunningDaemon | null = null;
  let testServer: http.Server | null = null;
  const originalHome = process.env['PLAYPILOT_HOME'];

  /** 以暫存目錄取代使用者家目錄載入政策，避免本機 ~/.playpilot/policy.json 影響測試（系統受管政策仍套用） */
  const startTestDaemon = (options: DaemonOptions): Promise<RunningDaemon> =>
    startDaemonServer({ ...options, securityPolicyOptions: { homeDir: tmpHome } });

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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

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
    expect(secretInput?.name).toBe('');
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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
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

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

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

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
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
    // 網路層與頁面內攔截都看到同一筆請求時只保留一筆，並標記來源
    expect(ga4Events[0]?.source).toMatch(/^(both|network|inpage)$/);
  }, 30_000);

  it('recovers GA4 sendBeacon events fired on pagehide across same-origin full-page navigation', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        req.resume();
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/landing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Landing</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <body>
            <button id="claim">Claim</button>
            <script>
              const params = new URLSearchParams(location.search);
              window.addEventListener('pagehide', () => {
                // 模擬 gtag 批次送出：事件名稱只在 body，URL 沒有 en
                navigator.sendBeacon(
                  '/g/collect?v=2&tid=G-UNLOAD&run=' + params.get('run'),
                  'en=member_center&ep.action=claim\\nen=page_exit&epn.step=2',
                );
              });
              document.getElementById('claim').addEventListener('click', () => {
                window.location.href = params.get('to');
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

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

    // 同源整頁跳轉：卸載時送出的請求 Playwright 網路層看不到，由頁面內 sessionStorage 暫存於下一頁補回
    const sameTo = encodeURIComponent(`http://127.0.0.1:${port}/landing`);
    await sendCommand<OpenData>({ action: 'open', url: `http://127.0.0.1:${port}/?run=same&to=${sameTo}` });
    await sendCommand({ action: 'click', target: '#claim' });
    await sendCommand({ action: 'wait', text: 'Landing' });

    const recovered = await sendCommand<Ga4EventEntry[]>({ action: 'ga4', waitFor: 2, timeoutMs: 5_000 });
    expect(recovered.map((e) => e.eventName)).toEqual(['member_center', 'page_exit']);
    expect(recovered[0]).toMatchObject({
      measurementId: 'G-UNLOAD',
      params: { action: 'claim' },
      transport: 'beacon',
    });
    expect(recovered.every((e) => e.source === 'inpage' || e.source === 'both')).toBe(true);
    // 即時 binding 與 sessionStorage 補送會重複送達，不可重複計數
    await new Promise((r) => setTimeout(r, 500));
    expect(await sendCommand<Ga4EventEntry[]>({ action: 'ga4' })).toHaveLength(2);
  }, 30_000);

  it('records cross-origin pagehide beacons in NetLog when started with netlog', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        req.resume();
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/landing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><h1>Landing</h1></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <body>
            <button id="claim">Claim</button>
            <script>
              const params = new URLSearchParams(location.search);
              window.addEventListener('pagehide', () => {
                navigator.sendBeacon('/g/collect?v=2&tid=G-NETLOG&en=page_exit', 'en=member_center');
              });
              document.getElementById('claim').addEventListener('click', () => {
                window.location.href = params.get('to');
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

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0, netlog: true });
    const status = await sendCommand<StatusData>({ action: 'status' });
    expect(status.netlog).toBeTruthy();
    const netlogPath = status.netlog!;
    expect(path.dirname(netlogPath)).toBe(path.join(tmpHome, 'netlog'));
    expect((await fs.stat(netlogPath)).mode & 0o777).toBe(0o600);

    // 跨網域整頁跳轉：Playwright 網路層與頁面內暫存都拿不到，只有 NetLog 看得到
    const crossTo = encodeURIComponent(`http://localhost:${port}/landing`);
    await sendCommand<OpenData>({ action: 'open', url: `http://127.0.0.1:${port}/?to=${crossTo}` });
    await sendCommand({ action: 'click', target: '#claim' });
    await sendCommand({ action: 'wait', text: 'Landing' });

    let hits: NetLogRequest[] = [];
    for (let i = 0; i < 30 && !hits.some((h) => h.status === 204); i += 1) {
      hits = filterNetLogRequests(await readNetLogFile(netlogPath), 'g/collect');
      if (!hits.some((h) => h.status === 204)) {
        // Chromium 會累積一批事件才寫檔，頁面閒置時尾端事件會留在記憶體；以額外請求推動寫出
        await sendCommand({ action: 'eval', expression: "fetch('/landing').then((r) => r.status)" });
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: 'POST', status: 204, uploadBytes: 'en=member_center'.length });
    expect(hits[0]?.url).toContain('tid=G-NETLOG');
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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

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

  it('shows a non-blocking fake cursor and keeps it out of snapshot and screenshots', async () => {
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0, cursor: true });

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
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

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

  it('enforces allowedOrigins, upload sensitive-path guard, and disableEval in daemon', async () => {
    const origAllowed = process.env['PLAYPILOT_ALLOWED_ORIGINS'];
    const origDisableEval = process.env['PLAYPILOT_DISABLE_EVAL'];
    process.env['PLAYPILOT_ALLOWED_ORIGINS'] = '127.0.0.1';
    process.env['PLAYPILOT_DISABLE_EVAL'] = '1';

    try {
      testServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Sec</title></head><body><input id="f" type="file" /></body></html>');
      });
      const port = await new Promise<number>((resolve) => {
        testServer!.listen(0, '127.0.0.1', () => {
          const addr = testServer!.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });

      // 白名單內的 127.0.0.1 可開啟
      const okOpen = await sendCommand<OpenData>({ action: 'open', url: `http://127.0.0.1:${port}/` });
      expect(okOpen.title).toBe('Sec');

      // 白名單外的網域直接封鎖
      await expect(sendCommand({ action: 'open', url: 'https://example.com/' })).rejects.toThrow(
        /安全政策已封鎖目標網址/,
      );

      // disableEval 生效
      await expect(sendCommand({ action: 'eval', expression: '1 + 1' })).rejects.toThrow(/eval 指令已被安全政策停用/);

      // 敏感檔 .env 上傳被拒
      const envFile = path.join(tmpHome, '.env');
      await fs.writeFile(envFile, 'SECRET=1', 'utf8');
      await expect(sendCommand({ action: 'upload', target: '#f', files: [envFile] })).rejects.toThrow(
        /疑似機密檔案/,
      );

      // 啟用安全政策時禁止以 open data: 繞過，且禁止 screenshot 覆寫非圖片或敏感路徑
      await expect(
        sendCommand({ action: 'open', url: 'data:text/html,<script>alert(1)</script>' }),
      ).rejects.toThrow(/安全政策已禁止開啟 data:\/blob: 網址/);
      await expect(
        sendCommand({ action: 'screenshot', path: path.join(tmpHome, 'policy.json') }),
      ).rejects.toThrow(/副檔名/);
    } finally {
      if (origAllowed === undefined) delete process.env['PLAYPILOT_ALLOWED_ORIGINS'];
      else process.env['PLAYPILOT_ALLOWED_ORIGINS'] = origAllowed;
      if (origDisableEval === undefined) delete process.env['PLAYPILOT_DISABLE_EVAL'];
      else process.env['PLAYPILOT_DISABLE_EVAL'] = origDisableEval;
    }
  }, 30_000);

  it('clears specific or all collected logs silently via clear action', async () => {
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
    await sendCommand<WatchQueueData>({ action: 'watch-queue', names: ['dataLayer'] });

    const html = encodeURIComponent(
      '<!doctype html><html><body><script>console.error("err-1"); window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: "e1" });</script></body></html>',
    );
    await sendCommand<OpenData>({ action: 'open', url: `data:text/html,${html}` });

    expect((await sendCommand<ConsoleEntry[]>({ action: 'console', level: 'error' })).length).toBeGreaterThanOrEqual(1);
    expect((await sendCommand<QueueEventEntry[]>({ action: 'events' })).length).toBe(1);

    // 只清空 console，不影響 events
    const partial = await sendCommand<ClearData>({ action: 'clear', targets: ['console'] });
    expect(partial.cleared).toEqual(['console']);
    expect(await sendCommand<ConsoleEntry[]>({ action: 'console', level: 'error' })).toEqual([]);
    expect((await sendCommand<QueueEventEntry[]>({ action: 'events' })).length).toBe(1);

    // 不指定 targets 時清空全部
    const all = await sendCommand<ClearData>({ action: 'clear' });
    expect(all.cleared).toEqual(['events', 'ga4', 'intercepted', 'console', 'network']);
    expect(await sendCommand<QueueEventEntry[]>({ action: 'events' })).toEqual([]);
  }, 30_000);

  it('respects PLAYPILOT_SCREENSHOT_DIR for default screenshot output and enforces security guard', async () => {
    const origShotDir = process.env['PLAYPILOT_SCREENSHOT_DIR'];
    const customDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-shots-'));
    process.env['PLAYPILOT_SCREENSHOT_DIR'] = customDir;

    try {
      daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
      await sendCommand<OpenData>({
        action: 'open',
        url: 'data:text/html,<!doctype html><html><body><h1>Shot</h1></body></html>',
      });

      const shot = await sendCommand<ScreenshotData>({ action: 'screenshot' });
      expect(path.dirname(shot.path)).toBe(await fs.realpath(customDir));
      expect((await fs.stat(shot.path)).size).toBeGreaterThan(0);

      // 設為敏感目錄（~/.playpilot/auth）時應被安全護欄阻擋
      process.env['PLAYPILOT_SCREENSHOT_DIR'] = path.join(tmpHome, 'auth');
      await expect(sendCommand<ScreenshotData>({ action: 'screenshot' })).rejects.toThrow(/安全護欄/);
    } finally {
      if (origShotDir === undefined) delete process.env['PLAYPILOT_SCREENSHOT_DIR'];
      else process.env['PLAYPILOT_SCREENSHOT_DIR'] = origShotDir;
      await fs.rm(customDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('supports screenshot --mark-target and click --screenshot-before with mark', async () => {
    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
    const html = encodeURIComponent(`<!doctype html>
      <html>
        <body>
          <button id="drawer-btn" style="margin-top:40px">開啟抽屜</button>
          <p id="status">closed</p>
          <script>
            document.getElementById('drawer-btn').addEventListener('click', () => {
              document.getElementById('drawer-btn').style.marginTop = '300px';
              document.getElementById('status').textContent = 'opened';
            });
          </script>
        </body>
      </html>`);
    await sendCommand<OpenData>({ action: 'open', url: `data:text/html;charset=utf-8,${html}` });

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-mark-'));
    try {
      const targetShotPath = path.join(outDir, 'mark-target.png');
      const targetShot = await sendCommand<ScreenshotData>({
        action: 'screenshot',
        path: targetShotPath,
        markTarget: '#drawer-btn',
      });
      expect(targetShot.marked).toBe(true);
      expect((await fs.stat(targetShot.path)).size).toBeGreaterThan(0);

      const beforeShotPath = path.join(outDir, 'before-click.png');
      const clickRes = await sendCommand<ActionResultData>({
        action: 'click',
        target: '#drawer-btn',
        screenshotBefore: beforeShotPath,
        mark: true,
      });
      expect(clickRes.screenshotBefore?.marked).toBe(true);
      expect(clickRes.screenshotBefore?.path).toBe(await fs.realpath(beforeShotPath));
      expect((await fs.stat(beforeShotPath)).size).toBeGreaterThan(0);

      const statusText = await sendCommand<EvalData>({
        action: 'eval',
        expression: "document.getElementById('status')?.textContent",
      });
      expect(statusText.result).toBe('opened');
    } finally {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('supports full mobile emulation and locale on start and dynamic mobile toggle via viewport', async () => {
    daemon = await startTestDaemon({
      headed: false,
      idleTimeoutMs: 0,
      mobile: true,
      locale: 'zh-TW',
    });
    await sendCommand<OpenData>({
      action: 'open',
      url: 'data:text/html,<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>Mobile</h1></body></html>',
    });

    const initialEnv = await sendCommand<EvalData>({
      action: 'eval',
      expression:
        '({ lang: navigator.language, touch: navigator.maxTouchPoints, orient: screen.orientation?.type, width: window.innerWidth, height: window.innerHeight })',
    });
    expect(initialEnv.result).toMatchObject({
      lang: 'zh-TW',
      width: 390,
      height: 844,
    });
    const initObj = initialEnv.result as { touch: number; orient: string };
    expect(initObj.touch).toBeGreaterThan(0);
    expect(initObj.orient).toBe('portrait-primary');

    // 切回桌機
    await sendCommand<ViewportData>({ action: 'viewport', width: 1440, height: 900, mobile: false });
    const desktopEnv = await sendCommand<EvalData>({
      action: 'eval',
      expression: '({ touch: navigator.maxTouchPoints, orient: screen.orientation?.type })',
    });
    expect(desktopEnv.result).toMatchObject({ touch: 0, orient: 'landscape-primary' });

    // 動態再切回手機
    await sendCommand<ViewportData>({ action: 'viewport', width: 390, height: 844, mobile: true });
    const backToMobile = await sendCommand<EvalData>({
      action: 'eval',
      expression: '({ touch: navigator.maxTouchPoints, orient: screen.orientation?.type })',
    });
    expect(backToMobile.result).toMatchObject({ orient: 'portrait-primary' });
    expect((backToMobile.result as { touch: number }).touch).toBeGreaterThan(0);
  }, 30_000);

  it('filters check errors with --ignore and --first-party and waits for delayed GA4 events', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <script>
            console.error('sentry-timeout-noise');
            fetch('/api/broken-500');
            setTimeout(() => {
              fetch('/g/collect?v=2&tid=G-WAIT&en=delayed_purchase&epn.value=888', { method: 'POST' });
            }, 300);
          </script>
        </body></html>`);
        return;
      }
      if (req.url === '/api/broken-500') {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (req.url?.startsWith('/g/collect')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve) => {
      testServer!.listen(0, '127.0.0.1', () => {
        const addr = testServer!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
    await sendCommand<OpenData>({ action: 'open', url: `http://127.0.0.1:${port}/page` });

    // 等待延遲的 GA4 事件送達
    const ga4 = await sendCommand<Ga4EventEntry[]>({
      action: 'ga4',
      eventName: 'delayed_purchase',
      waitFor: 1,
      timeoutMs: 5_000,
    });
    expect(ga4).toHaveLength(1);
    expect(ga4[0]?.params).toMatchObject({ value: 888 });

    // 未加 ignore 時 check 應失敗
    const rawCheck = await sendCommand<CheckData>({ action: 'check' });
    expect(rawCheck.ok).toBe(false);
    expect(rawCheck.consoleErrors.length).toBeGreaterThanOrEqual(1);
    expect(rawCheck.networkErrors.length).toBeGreaterThanOrEqual(1);

    // 加上 ignore 規則後應 PASS 並回報忽略筆數
    const filteredCheck = await sendCommand<CheckData>({
      action: 'check',
      firstParty: true,
      ignore: ['sentry-timeout', '/broken-500/'],
    });
    expect(filteredCheck.ok).toBe(true);
    expect(filteredCheck.ignoredConsoleErrors).toBeGreaterThanOrEqual(1);
    expect(filteredCheck.ignoredNetworkErrors).toBeGreaterThanOrEqual(1);

    // 等待不存在的事件應逾時並回報清楚訊息
    await expect(
      sendCommand<Ga4EventEntry[]>({
        action: 'ga4',
        eventName: 'never_happens',
        waitFor: 1,
        timeoutMs: 250,
      }),
    ).rejects.toThrow(/等待 GA4 事件 \(never_happens\)逾時/);
  }, 30_000);

  it('tracks API network timeline with auto actions and manual marks', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url === '/api/init') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/coupon') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ discount: 100 }));
        return;
      }
      if (req.url === '/api/order') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>API Timeline</title></head>
          <body>
            <button id="apply">Apply Coupon</button>
            <button id="submit">Submit Order</button>
            <div id="state">idle</div>
            <script>
              fetch('/api/init');
              document.getElementById('apply').addEventListener('click', async () => {
                await fetch('/api/coupon', { method: 'POST' });
                document.getElementById('state').textContent = 'coupon-applied';
              });
              document.getElementById('submit').addEventListener('click', async () => {
                await fetch('/api/order', { method: 'POST' });
                document.getElementById('state').textContent = 'order-created';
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

    daemon = await startTestDaemon({ headed: false, idleTimeoutMs: 0 });
    const pageUrl = `http://127.0.0.1:${port}/cart`;
    await sendCommand<OpenData>({ action: 'open', url: pageUrl, waitUntil: 'networkidle' });

    const marked = await sendCommand<MarkData>({ action: 'mark', label: '套用優惠券' });
    expect(marked.label).toBe('套用優惠券');
    await sendCommand({ action: 'click', target: '#apply' });
    await sendCommand({ action: 'wait', text: 'coupon-applied' });

    const clearedMark = await sendCommand<MarkData>({ action: 'mark' });
    expect(clearedMark.label).toBe('click #apply');
    await sendCommand({ action: 'click', target: '#submit' });
    await sendCommand({ action: 'wait', text: 'order-created' });

    const timeline = await sendCommand<NetworkEntry[]>({
      action: 'network',
      apiOnly: true,
      firstParty: true,
      timeline: true,
    });
    expect(timeline.map((e) => new URL(e.url).pathname)).toEqual([
      '/api/init',
      '/api/coupon',
      '/api/order',
    ]);
    expect(timeline[0]?.action).toBe(`open ${pageUrl}`);
    expect(timeline[1]?.action).toBe('套用優惠券');
    expect(timeline[2]?.action).toBe('click #submit');
    for (const entry of timeline) {
      expect(entry.startedAt).toBeTruthy();
      expect(typeof entry.durationMs).toBe('number');
      expect(entry.pageUrl).toBe(pageUrl);
    }

    const filtered = await sendCommand<NetworkEntry[]>({
      action: 'network',
      filter: ['/api/coupon', '/order$/'],
    });
    expect(filtered.map((e) => new URL(e.url).pathname)).toEqual(['/api/coupon', '/api/order']);
    await expect(sendCommand({ action: 'network', filter: ['/[invalid/'] })).rejects.toThrow(/--filter/);
  }, 30_000);
});
