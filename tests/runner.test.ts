import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemonServer, type RunningDaemon } from '../src/daemon/server.js';
import { executeTestScript, formatRunReportText } from '../src/runner/executor.js';
import { expandEnvVars, parseTestScript } from '../src/runner/schema.js';

describe('YAML test script runner', () => {
  let tmpHome = '';
  let daemon: RunningDaemon | null = null;
  let testServer: http.Server | null = null;
  const originalHome = process.env['PLAYPILOT_HOME'];

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-runner-'));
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

  it('expands environment variables with defaults and parses YAML schema', () => {
    expect(expandEnvVars('${BASE_URL}/home', { BASE_URL: 'http://localhost:3000' })).toBe(
      'http://localhost:3000/home',
    );
    expect(expandEnvVars('${ENV_NAME:-local}', {})).toBe('local');
    expect(() => expandEnvVars('${MISSING_VAR}', {})).toThrow('MISSING_VAR');

    const yaml = `
name: 範例腳本
viewport: mobile
watchQueues: ["\${TRACK_QUEUE}"]
intercept:
  navigation: /checkout
  popup: block
steps:
  - open: "\${BASE_URL}/product"
  - select: { target: "#spec", value: "large" }
  - check: "#agree"
  - click: "#buy"
  - assert:
      noErrors: true
      interceptedUrl: "/checkout"
      events:
        event: "begin_checkout"
        count: 1
        match: { currency: "TWD" }
`;

    const script = parseTestScript(yaml, {
      BASE_URL: 'http://127.0.0.1:4000',
      TRACK_QUEUE: 'demoEvents',
    });

    expect(script.name).toBe('範例腳本');
    expect(script.viewport).toEqual({ width: 390, height: 844 });
    expect(script.watchQueues).toEqual(['demoEvents']);
    expect(script.intercept).toEqual({ navigation: '/checkout', popup: 'block' });
    expect(script.steps).toHaveLength(5);
    expect(script.steps[4]?.type).toBe('assert');
  });

  it('executes a full YAML script end-to-end with queue events, GA4, and navigation intercept', async () => {
    testServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Product Demo</title></head>
          <body>
            <select id="spec">
              <option value="s">Small</option>
              <option value="l">Large</option>
            </select>
            <input id="agree" type="checkbox" />
            <a id="buy" href="/checkout?spec=l">Buy Now</a>
            <script>
              window.shopQueue = [];
              document.getElementById('buy').addEventListener('click', () => {
                const spec = document.getElementById('spec').value;
                const agreed = document.getElementById('agree').checked;
                window.shopQueue.push({ event: 'begin_checkout', spec, agreed, currency: 'TWD' });
                fetch('/g/collect?v=2&tid=G-RUN1&en=begin_checkout&ep.currency=TWD&epn.value=880');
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

    const yaml = `
name: 結帳流程與埋點端對端驗證
viewport: { width: 1280, height: 800 }
watchQueues: ["\${QUEUE_NAME}"]
intercept:
  navigation: /checkout
  popup: block
steps:
  - open: "\${BASE_URL}/"
  - select: { target: "#spec", value: "l" }
  - check: "#agree"
  - click: "#buy"
  - wait: 150
  - assert:
      noErrors: true
      value: { target: "#spec", expected: "l" }
      interceptedUrl: "/checkout?spec=l"
      events:
        queue: "\${QUEUE_NAME}"
        event: "begin_checkout"
        count: 1
        match: { spec: "l", agreed: true, currency: "TWD" }
      ga4:
        event: "begin_checkout"
        count: 1
        match: { currency: "TWD", value: 880 }
`;

    const script = parseTestScript(yaml, {
      BASE_URL: `http://127.0.0.1:${port}`,
      QUEUE_NAME: 'shopQueue',
    });

    const report = await executeTestScript(script, { scriptDir: tmpHome });
    expect(report.ok).toBe(true);
    expect(report.passedSteps).toBe(6);
    expect(report.totalSteps).toBe(6);
    expect(formatRunReportText(report)).toContain('[PASS]');
  }, 30_000);

  it('captures failure evidence screenshot and diagnostics automatically on assertion failure', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const html = encodeURIComponent(
      '<!doctype html><html><head><title>Fail Page</title></head><body><h1>Actual Title</h1><script>console.error("page-err-1")</script></body></html>',
    );

    const yaml = `
name: 失敗留證測試
steps:
  - open: "data:text/html;charset=utf-8,${html}"
  - assert:
      text: "預期不存在的文字"
`;

    const script = parseTestScript(yaml, {});
    const report = await executeTestScript(script, {
      scriptDir: tmpHome,
      captureEvidenceOnFail: true,
    });

    expect(report.ok).toBe(false);
    expect(report.failedStep?.index).toBe(2);
    expect(report.evidence).toBeDefined();
    expect(report.evidence?.screenshotPath).toBeDefined();
    const stat = await fs.stat(report.evidence!.screenshotPath!);
    expect(stat.size).toBeGreaterThan(0);
    expect(report.evidence?.consoleErrors.some((e) => e.text.includes('page-err-1'))).toBe(true);

    const textReport = formatRunReportText(report);
    expect(textReport).toContain('[FAIL]');
    expect(textReport).toContain('失敗現場留證');
  }, 30_000);

  it('parses and executes screenshot step with mark option', async () => {
    daemon = await startDaemonServer({ headed: false, idleTimeoutMs: 0 });

    const html = encodeURIComponent(
      '<!doctype html><html><head><title>Mark Step</title></head><body><button id="go">Go</button></body></html>',
    );
    const outPath = path.join(tmpHome, 'step-marked.png');
    const yaml = `
name: 截圖標記步驟測試
steps:
  - open: "data:text/html;charset=utf-8,${html}"
  - click: "#go"
  - screenshot: { path: "${outPath}", fullPage: true, mark: true }
`;
    const script = parseTestScript(yaml, {});
    expect(script.steps[2]).toEqual({
      type: 'screenshot',
      path: outPath,
      fullPage: true,
      mark: true,
    });

    const report = await executeTestScript(script, { scriptDir: tmpHome });
    expect(report.ok).toBe(true);
    expect(report.steps[2]?.details).toMatchObject({ path: outPath, marked: true });
    const stat = await fs.stat(outPath);
    expect(stat.size).toBeGreaterThan(0);
  }, 30_000);
});
