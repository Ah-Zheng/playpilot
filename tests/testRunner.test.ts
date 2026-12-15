import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initTestVault } from '../packages/test-runner/src/initVault.js';

const CLI_BIN = path.resolve(process.cwd(), 'packages/cli/dist/cli.js');

function runCli(
  args: string[],
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, ...envOverrides },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

describe('PlayPilot standalone test-runner (pp test)', () => {
  let vaultDir = '';
  let stateDir = '';
  let server: http.Server | null = null;
  let baseUrl = '';

  beforeEach(async () => {
    vaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-vault-'));
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-test-home-'));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    await fs.rm(vaultDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  async function startFixtureServer(): Promise<string> {
    server = http.createServer((req, res) => {
      if (req.url?.startsWith('/g/collect')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Checkout Fixture</title></head>
          <body>
            <h1 id="title">結帳頁</h1>
            <a id="pay-link" href="/pay/order-99">前往付款</a>
            <a id="help-link" href="/help" target="_blank">說明</a>
            <button id="buy-btn" type="button">下單</button>
            <script>
              window.appQueue = [];
              document.getElementById('buy-btn').addEventListener('click', () => {
                window.appQueue.push({ event: 'begin_checkout', currency: 'TWD', value: 1200 });
                fetch('/g/collect?v=2&tid=G-TEST123&en=begin_checkout&ep.currency=TWD&epn.value=1200');
              });
            </script>
          </body>
        </html>`);
    });

    const port = await new Promise<number>((resolve) => {
      server!.listen(0, '127.0.0.1', () => {
        const addr = server!.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    return `http://127.0.0.1:${port}`;
  }

  it('executes an external .spec.ts with zero node_modules and verifies { pilot } fixture', async () => {
    baseUrl = await startFixtureServer();
    const specPath = path.join(vaultDir, 'checkout.spec.ts');
    await fs.writeFile(
      specPath,
      `import { test, expect } from '@playpilot/test';

test('驗證全域事件佇列、GA4 與跳轉攔截', async ({ page, pilot }) => {
  await pilot.watch('appQueue');
  await pilot.intercept({ navigation: '/pay/', popup: 'block' });

  await page.goto('/checkout');
  await expect(page.locator('#title')).toHaveText('結帳頁');

  await page.click('#buy-btn');
  await page.click('#pay-link');
  await page.click('#help-link');
  await page.waitForTimeout(200);

  expect(pilot.events('begin_checkout')).toHaveLength(1);
  expect(pilot.events({ queue: 'appQueue', event: 'begin_checkout' })[0]?.payload).toMatchObject({
    currency: 'TWD',
    value: 1200,
  });
  expect(pilot.ga4('begin_checkout')).toHaveLength(1);
  expect(pilot.ga4('begin_checkout')[0]?.params).toMatchObject({
    currency: 'TWD',
    value: 1200,
  });
  expect(pilot.interceptedUrls('navigation')).toContainEqual(
    expect.stringContaining('/pay/order-99'),
  );
  expect(pilot.interceptedUrls('popup')).toContainEqual(
    expect.stringContaining('/help'),
  );
  expect(pilot.errors()).toEqual({ console: [], network: [] });

  pilot.clear(['events', 'ga4']);
  expect(pilot.events()).toHaveLength(0);
  expect(pilot.ga4()).toHaveLength(0);
  expect(pilot.intercepted()).toHaveLength(2);
});
`,
      'utf8',
    );

    const res = await runCli(
      ['test', specPath, '--base-url', baseUrl, '--json'],
      { PLAYPILOT_HOME: stateDir },
    );

    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const report = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      passed: number;
      failed: number;
      tests: Array<{ title: string; status: string }>;
    };
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.tests[0]?.status).toBe('passed');
  }, 45_000);

  it('returns non-zero exit code and error summary when a test fails', async () => {
    const specPath = path.join(vaultDir, 'failing.spec.ts');
    await fs.writeFile(
      specPath,
      `import { test, expect } from '@playpilot/test';

test('故意失敗的斷言', async () => {
  expect(1).toBe(2);
});
`,
      'utf8',
    );

    const res = await runCli(['test', specPath, '--json'], { PLAYPILOT_HOME: stateDir });
    expect(res.code).not.toBe(0);
    const report = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      failed: number;
      tests: Array<{ status: string; error?: string }>;
    };
    expect(report.ok).toBe(false);
    expect(report.failed).toBe(1);
    expect(report.tests[0]?.status).toBe('failed');
    expect(report.tests[0]?.error).toBeTruthy();
  }, 30_000);

  it('initializes external vault tsconfig.json without overwriting unless --force is set', async () => {
    const first = await initTestVault(vaultDir);
    const raw = await fs.readFile(first.tsconfigPath, 'utf8');
    const parsed = JSON.parse(raw) as { compilerOptions: { paths: Record<string, string[]> } };
    expect(parsed.compilerOptions.paths['@playpilot/test']?.[0]).toContain('index.d.ts');
    expect(parsed.compilerOptions.paths['@playwright/test']?.[0]).toContain('test.d.ts');

    await expect(initTestVault(vaultDir)).rejects.toThrow(/已存在/);
    await expect(initTestVault(vaultDir, { force: true })).resolves.toMatchObject({
      tsconfigPath: first.tsconfigPath,
    });
    await expect(
      initTestVault(path.join(stateDir, 'auth'), { force: true, stateDir }),
    ).rejects.toThrow(/PlayPilot/);
    await expect(initTestVault('/etc', { force: true })).rejects.toThrow(/系統設定目錄/);
  });

  it('enforces allowedTestRoots before running specs and enforces allowedOrigins even without { pilot } fixture', async () => {
    // 1. 測試目錄不在 allowedTestRoots 內時，啟動前直接阻擋
    const blockedRes = await runCli(['test', vaultDir, '--json'], {
      PLAYPILOT_HOME: stateDir,
      PLAYPILOT_ALLOWED_TEST_ROOTS: path.join(stateDir, 'only-this-vault'),
    });
    expect(blockedRes.code).not.toBe(0);
    expect(blockedRes.stderr).toContain('安全政策拒絕執行允許目錄之外的測試腳本');

    // 2. 同時攔截環境變數 BASE_URL 傳入的非白名單網址
    const blockedBaseRes = await runCli(['test', vaultDir, '--json'], {
      PLAYPILOT_HOME: stateDir,
      PLAYPILOT_ALLOWED_ORIGINS: 'https://allowed.corp.example.com',
      BASE_URL: 'https://evil.example.com',
    });
    expect(blockedBaseRes.code).not.toBe(0);
    expect(blockedBaseRes.stderr).toContain('安全政策已封鎖目標網址');

    // 3. 即使測試只解構原生 { page }（未用 { pilot }），allowedOrigins 仍強制生效攔截白名單外請求
    baseUrl = await startFixtureServer();
    const specPath = path.join(vaultDir, 'no-pilot-origin-guard.spec.ts');
    await fs.writeFile(
      specPath,
      `import { test, expect } from '@playpilot/test';

test('未使用 pilot 時仍應攔截非白名單網域', async ({ page }) => {
  await expect(page.goto('${baseUrl}/checkout')).rejects.toThrow(/ERR_BLOCKED_BY_CLIENT/);
});
`,
      'utf8',
    );

    const guardRes = await runCli(['test', specPath, '--json'], {
      PLAYPILOT_HOME: stateDir,
      PLAYPILOT_ALLOWED_ORIGINS: 'https://allowed.corp.example.com',
      PLAYPILOT_ALLOWED_TEST_ROOTS: vaultDir,
    });
    expect(guardRes.code, `stderr: ${guardRes.stderr}\nstdout: ${guardRes.stdout}`).toBe(0);
    const guardReport = JSON.parse(guardRes.stdout.trim()) as { ok: boolean; passed: number };
    expect(guardReport.ok).toBe(true);
    expect(guardReport.passed).toBe(1);
  }, 30_000);

  it('writes per-worker NetLog with --netlog and parses it via playpilot netlog --file', async () => {
    baseUrl = await startFixtureServer();
    const specPath = path.join(vaultDir, 'netlog.spec.ts');
    await fs.writeFile(
      specPath,
      `import { test, expect } from '@playpilot/test';

test('送出 GA4 請求', async ({ page, pilot }) => {
  await page.goto('${baseUrl}/checkout');
  await page.click('#buy-btn');
  await pilot.waitForGa4('begin_checkout');
});
`,
      'utf8',
    );

    const res = await runCli(['test', specPath, '--json', '--netlog'], { PLAYPILOT_HOME: stateDir });
    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    // stdout 仍是純 JSON 報告，NetLog 路徑只出現在 stderr
    expect((JSON.parse(res.stdout.trim()) as { ok: boolean }).ok).toBe(true);
    const match = /NetLog: (\S+)/.exec(res.stderr);
    expect(match, res.stderr).not.toBeNull();
    const netlogDir = match![1]!;
    expect(path.dirname(netlogDir)).toBe(path.join(stateDir, 'netlog'));
    const files = (await fs.readdir(netlogDir)).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect((await fs.stat(path.join(netlogDir, f))).mode & 0o777).toBe(0o600);
    }

    const parsed = await runCli(['netlog', '--file', netlogDir, '--filter', 'g/collect', '--json'], {
      PLAYPILOT_HOME: stateDir,
    });
    expect(parsed.code, parsed.stderr).toBe(0);
    const hits = JSON.parse(parsed.stdout) as Array<{ url: string; status?: number; method?: string }>;
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: 'GET', status: 204 });
    expect(hits[0]?.url).toContain('en=begin_checkout');

    // NetLog 目錄外的檔案不可透過 --file 讀取
    const outside = await runCli(['netlog', '--file', specPath], { PLAYPILOT_HOME: stateDir });
    expect(outside.code).not.toBe(0);
    expect(outside.stderr).toContain('只允許讀取 NetLog 目錄');
  }, 60_000);

  it('supports --mobile, --locale, and pilot.waitForGa4() in pp test', async () => {
    baseUrl = await startFixtureServer();
    const specPath = path.join(vaultDir, 'mobile-locale-ga4.spec.ts');
    await fs.writeFile(
      specPath,
      `import { test, expect } from '@playpilot/test';

test('驗證手機模擬、語系與延遲 GA4 等待', async ({ page, pilot }) => {
  await page.goto('/checkout');

  const env = await page.evaluate(() => ({
    lang: navigator.language,
    touch: navigator.maxTouchPoints,
    orient: screen.orientation?.type,
    screenWidth: screen.width,
    screenHeight: screen.height,
  }));
  expect(env.lang).toBe('zh-TW');
  expect(env.touch).toBeGreaterThan(0);
  expect(env.orient).toBe('portrait-primary');
  expect(env.screenWidth).toBe(390);
  expect(env.screenHeight).toBe(844);
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

  await page.evaluate(() => {
    setTimeout(() => {
      fetch('/g/collect?v=2&tid=G-MOBILE&en=delayed_tap&epn.step=2', { method: 'POST' });
    }, 250);
  });

  const events = await pilot.waitForGa4('delayed_tap', { count: 1, timeout: 5000 });
  expect(events).toHaveLength(1);
  expect(events[0]?.params).toMatchObject({ step: 2 });
});
`,
      'utf8',
    );

    const res = await runCli(
      ['test', specPath, '--base-url', baseUrl, '--mobile', '--locale', 'zh-TW', '--json'],
      { PLAYPILOT_HOME: stateDir },
    );
    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    const report = JSON.parse(res.stdout.trim()) as { ok: boolean; passed: number };
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(1);
  }, 30_000);

  it('supports pilot.highlight, pilot.screenshot with mark/includeCursor, and pilot.click before/after screenshots', async () => {
    baseUrl = await startFixtureServer();
    const shotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-test-shots-'));
    const specPath = path.join(vaultDir, 'cursor-and-shots.spec.ts');
    try {
      await fs.writeFile(
        specPath,
        `import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from '@playpilot/test';

test('驗證假游標、即時標記截圖與點擊前後截圖', async ({ page, pilot }) => {
  await page.goto('/checkout');
  await pilot.intercept({ navigation: 'all', popup: 'block' });

  const buyBtn = page.getByRole('button', { name: '下單' });
  const shotDir = ${JSON.stringify(shotDir)};

  // 1. highlight 帶 animate: true 應注入假游標 DOM
  const pt = await pilot.highlight(buyBtn, { animate: true });
  expect(pt).not.toBeNull();
  const hasCursorDom = await page.evaluate(() => Boolean(document.querySelector('playpilot-cursor')));
  expect(hasCursorDom).toBe(true);

  // 2. pilot.screenshot 支援即時 mark: locator 與 includeCursor
  const markedPath = path.join(shotDir, 'marked.png');
  const markedRes = await pilot.screenshot(markedPath, { mark: buyBtn, includeCursor: true });
  expect(markedRes.marked).toBe(true);
  expect((await fs.stat(markedRes.path)).size).toBeGreaterThan(0);

  // 3. pilot.click 整合點擊前（含紅圈標記）與點擊後截圖
  const beforePath = path.join(shotDir, 'before.png');
  const afterPath = path.join(shotDir, 'after.png');
  const clickShots = await pilot.click(buyBtn, {
    cursor: true,
    screenshotBefore: beforePath,
    screenshotAfter: afterPath,
  });
  expect(clickShots.before?.marked).toBe(true);
  expect((await fs.stat(beforePath)).size).toBeGreaterThan(0);
  expect((await fs.stat(afterPath)).size).toBeGreaterThan(0);

  // 4. pilot.screenshot 應套用安全護欄，阻擋非圖片副檔名
  await expect(
    pilot.screenshot(path.join(shotDir, 'bad.txt')),
  ).rejects.toThrow(/副檔名/);
});
`,
        'utf8',
      );

      const res = await runCli(['test', specPath, '--base-url', baseUrl, '--json'], {
        PLAYPILOT_HOME: stateDir,
      });
      expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
      const report = JSON.parse(res.stdout.trim()) as { ok: boolean; passed: number };
      expect(report.ok).toBe(true);
      expect(report.passed).toBe(1);
    } finally {
      await fs.rm(shotDir, { recursive: true, force: true });
    }
  }, 30_000);
});
