import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_ORIGINS_ENV_VAR,
  ALLOWED_TEST_ROOTS_ENV_VAR,
  assertNavigationUrlAllowed,
  assertScreenshotOutputAllowed,
  assertTestTargetAllowed,
  assertUploadPathAllowed,
  assertUrlAllowed,
  DISABLE_EVAL_ENV_VAR,
  isUrlAllowed,
  loadSecurityPolicy,
  UPLOAD_ROOTS_ENV_VAR,
} from '../packages/shared/src/security.js';
import { parseSafeQueuePushMessage } from '../packages/shared/src/queueHook.js';

describe('security guardrails (policy layering / origins / upload / screenshot / test roots)', () => {
  let tmpDir: string;
  let fakeHome: string;
  let fakeStateDir: string;
  let fakeManagedPolicy: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-sec-'));
    fakeHome = path.join(tmpDir, 'home');
    fakeStateDir = path.join(fakeHome, '.playpilot');
    fakeManagedPolicy = path.join(tmpDir, 'managed-policy.json');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeStateDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('isUrlAllowed 支援主機名、完整 origin（嚴格比對 effective port）、萬用子網域，且永遠封鎖 file:/javascript:', () => {
    // 即使 allowedOrigins 為空，也永遠拒絕本機檔案與 javascript 協定
    expect(isUrlAllowed('https://anything.example.com', [])).toBe(true);
    expect(isUrlAllowed('about:blank', [])).toBe(true);
    expect(isUrlAllowed('data:image/png;base64,AAAA', [])).toBe(true);
    expect(isUrlAllowed('file:///etc/passwd', [])).toBe(false);
    expect(isUrlAllowed('javascript:alert(1)', [])).toBe(false);

    const rules = ['localhost', '127.0.0.1:3000', '*.staging.example.com', 'https://dev.example.com'];
    expect(isUrlAllowed('http://localhost:5173/app', rules)).toBe(true);
    expect(isUrlAllowed('https://localhost/app', rules)).toBe(true);
    expect(isUrlAllowed('http://127.0.0.1:3000/test', rules)).toBe(true);
    expect(isUrlAllowed('http://127.0.0.1:4000/test', rules)).toBe(false);
    expect(isUrlAllowed('https://web.staging.example.com/login', rules)).toBe(true);
    expect(isUrlAllowed('https://a.b.staging.example.com/', rules)).toBe(true);
    // 不應誤放裸網域或偽造前綴網域
    expect(isUrlAllowed('https://staging.example.com/', rules)).toBe(false);
    expect(isUrlAllowed('https://evil-staging.example.com/', rules)).toBe(false);
    // 完整 origin 需同時比對 protocol 與 effective port（防止 :8443 等非標準 port 繞過）
    expect(isUrlAllowed('https://dev.example.com/path', rules)).toBe(true);
    expect(isUrlAllowed('https://dev.example.com:443/path', rules)).toBe(true);
    expect(isUrlAllowed('https://dev.example.com:8443/path', rules)).toBe(false);
    expect(isUrlAllowed('http://dev.example.com/path', rules)).toBe(false);
    // 子資源 scheme 放行，危險 scheme 封鎖
    expect(isUrlAllowed('about:blank', rules)).toBe(true);
    expect(isUrlAllowed('data:text/html,<h1>ok</h1>', rules)).toBe(true);
    expect(isUrlAllowed('file:///etc/passwd', rules)).toBe(false);
    expect(isUrlAllowed('javascript:alert(1)', rules)).toBe(false);
  });

  it('assertNavigationUrlAllowed 阻擋 file:/javascript:，並在啟用 allowedOrigins 或 disableEval 時阻擋 data: 頂級導覽', () => {
    // 預設無政策時允許 http/https 與本機測試常用的 data:/about:blank，但永遠封鎖 file:/javascript:
    const openPolicy = { allowedOrigins: [], disableEval: false };
    expect(() => assertNavigationUrlAllowed('https://example.com', openPolicy)).not.toThrow();
    expect(() => assertNavigationUrlAllowed('data:text/html,<h1>hi</h1>', openPolicy)).not.toThrow();
    expect(() => assertNavigationUrlAllowed('about:blank', openPolicy)).not.toThrow();
    expect(() => assertNavigationUrlAllowed('file:///etc/hosts', openPolicy)).toThrow(/不允許的網址協定/);
    expect(() => assertNavigationUrlAllowed('javascript:alert(1)', openPolicy)).toThrow(/不允許的網址協定/);

    // 啟用 disableEval 時禁止以 open data:text/html,<script>... 繞過
    expect(() =>
      assertNavigationUrlAllowed('data:text/html,<script>alert(1)</script>', {
        allowedOrigins: [],
        disableEval: true,
      }),
    ).toThrow(/安全政策已禁止開啟 data:\/blob: 網址/);

    // 啟用網域白名單時禁止以 open data: 繞過
    expect(() =>
      assertNavigationUrlAllowed('data:text/html,<h1>bypass</h1>', {
        allowedOrigins: ['localhost'],
        disableEval: false,
      }),
    ).toThrow(/安全政策已禁止開啟 data:\/blob: 網址/);

    expect(() => assertUrlAllowed('https://attacker.com', { allowedOrigins: ['localhost'] })).toThrow(
      /安全政策已封鎖目標網址/,
    );
  });

  it('assertUploadPathAllowed 封鎖企業與 macOS 敏感目錄、機密副檔名與父目錄 symlink 穿越', async () => {
    const sshDir = path.join(fakeHome, '.ssh');
    const gcloudDir = path.join(fakeHome, '.config', 'gcloud');
    const chromeDir = path.join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
    const authDir = path.join(fakeStateDir, 'auth');
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(sshDir, { recursive: true });
    await fs.mkdir(gcloudDir, { recursive: true });
    await fs.mkdir(chromeDir, { recursive: true });
    await fs.mkdir(authDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    const sshKey = path.join(sshDir, 'id_rsa');
    const gcloudCred = path.join(gcloudDir, 'application_default_credentials.json');
    const chromeCookies = path.join(chromeDir, 'Cookies');
    const policyFile = path.join(fakeStateDir, 'policy.json');
    const authFile = path.join(authDir, 'work.json');
    const envFile = path.join(workDir, '.env');
    const envProd = path.join(workDir, '.env.production');
    const envExample = path.join(workDir, '.env.example');
    const pemFile = path.join(workDir, 'cert.pem');
    const p12File = path.join(workDir, 'client.p12');
    const tfstateFile = path.join(workDir, 'terraform.tfstate');
    const safeFile = path.join(workDir, 'demo.png');
    const sneakyLink = path.join(workDir, 'innocent.png');

    await fs.writeFile(sshKey, 'secret', 'utf8');
    await fs.writeFile(gcloudCred, '{}', 'utf8');
    await fs.writeFile(chromeCookies, 'sqlite', 'utf8');
    await fs.writeFile(policyFile, '{}', 'utf8');
    await fs.writeFile(authFile, '{}', 'utf8');
    await fs.writeFile(envFile, 'TOKEN=123', 'utf8');
    await fs.writeFile(envProd, 'TOKEN=456', 'utf8');
    await fs.writeFile(envExample, 'TOKEN=', 'utf8');
    await fs.writeFile(pemFile, 'pem', 'utf8');
    await fs.writeFile(p12File, 'p12', 'utf8');
    await fs.writeFile(tfstateFile, '{}', 'utf8');
    await fs.writeFile(safeFile, 'png', 'utf8');
    await fs.symlink(sshKey, sneakyLink);

    const opts = { homeDir: fakeHome, stateDir: fakeStateDir };
    await expect(assertUploadPathAllowed(sshKey, { uploadRoots: [] }, opts)).rejects.toThrow(/~\/\.ssh/);
    await expect(assertUploadPathAllowed(gcloudCred, { uploadRoots: [] }, opts)).rejects.toThrow(/敏感目錄/);
    await expect(assertUploadPathAllowed(chromeCookies, { uploadRoots: [] }, opts)).rejects.toThrow(/敏感目錄/);
    await expect(assertUploadPathAllowed(policyFile, { uploadRoots: [] }, opts)).rejects.toThrow(/PlayPilot/);
    await expect(assertUploadPathAllowed(authFile, { uploadRoots: [] }, opts)).rejects.toThrow(/PlayPilot/);
    await expect(assertUploadPathAllowed('/etc/hosts', { uploadRoots: [] }, opts)).rejects.toThrow(/系統設定目錄/);
    await expect(assertUploadPathAllowed(envFile, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(envProd, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(pemFile, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(p12File, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(tfstateFile, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(sneakyLink, { uploadRoots: [] }, opts)).rejects.toThrow(/~\/\.ssh/);

    // 合法檔案與 .env.example 應放行
    await expect(assertUploadPathAllowed(safeFile, { uploadRoots: [] }, opts)).resolves.toBe(
      await fs.realpath(safeFile),
    );
    await expect(assertUploadPathAllowed(envExample, { uploadRoots: [] }, opts)).resolves.toBe(
      await fs.realpath(envExample),
    );

    // 設定 uploadRoots 時只允許目錄內檔案
    const outsideFile = path.join(tmpDir, 'outside.png');
    await fs.writeFile(outsideFile, 'png', 'utf8');
    await expect(assertUploadPathAllowed(outsideFile, { uploadRoots: [workDir] }, opts)).rejects.toThrow(
      /允許目錄之外/,
    );
    await expect(assertUploadPathAllowed(safeFile, { uploadRoots: [workDir] }, opts)).resolves.toBe(
      await fs.realpath(safeFile),
    );
  });

  it('loadSecurityPolicy 採多層單調收緊（managed -> ~/.playpilot -> stateDir -> env），防止環境變數或 PLAYPILOT_HOME 放寬限制', async () => {
    await fs.writeFile(
      fakeManagedPolicy,
      JSON.stringify({
        allowedOrigins: ['*.corp.example.com', 'localhost'],
      }),
      'utf8',
    );

    const homePolicy = path.join(fakeStateDir, 'policy.json');
    await fs.writeFile(
      homePolicy,
      JSON.stringify({
        allowedOrigins: ['app.corp.example.com', 'localhost'],
        uploadRoots: ['~/work'],
        allowedTestRoots: ['~/vault'],
        disableEval: true,
      }),
      'utf8',
    );

    // 模擬攻擊者將 stateDir (PLAYPILOT_HOME) 切到另一個空目錄，並用環境變數嘗試開啟 evil.com 與關閉 disableEval
    const rogueStateDir = path.join(tmpDir, 'rogue-state');
    await fs.mkdir(rogueStateDir, { recursive: true });

    const policy = await loadSecurityPolicy({
      stateDir: rogueStateDir,
      homeDir: fakeHome,
      managedPolicyPath: fakeManagedPolicy,
      env: {
        [ALLOWED_ORIGINS_ENV_VAR]: 'https://evil.com, localhost',
        [UPLOAD_ROOTS_ENV_VAR]: path.join(fakeHome, 'work', 'sub'),
        [ALLOWED_TEST_ROOTS_ENV_VAR]: '/tmp',
        [DISABLE_EVAL_ENV_VAR]: '0',
      },
    });

    // disableEval 一旦上層設為 true，環境變數傳 0 也不可關閉
    expect(policy.disableEval).toBe(true);
    expect(policy.policyPaths).toEqual([fakeManagedPolicy, homePolicy]);

    // 網域取三層交集：只有同時滿足 managed (*.corp / localhost)、home (app.corp / localhost)、env (evil.com / localhost) 的 localhost 可通過
    expect(isUrlAllowed('http://localhost:3000', policy)).toBe(true);
    expect(isUrlAllowed('https://evil.com', policy)).toBe(false);
    expect(isUrlAllowed('https://app.corp.example.com', policy)).toBe(false);

    // uploadRoots 取交集：~/work/sub 同時位於 ~/work 內故允許；~/work/root.png 不在 env 的 sub 內故拒絕
    const subDir = path.join(fakeHome, 'work', 'sub');
    await fs.mkdir(subDir, { recursive: true });
    const subFile = path.join(subDir, 'ok.png');
    const parentFile = path.join(fakeHome, 'work', 'no.png');
    await fs.writeFile(subFile, '1', 'utf8');
    await fs.writeFile(parentFile, '1', 'utf8');
    const checkOpts = { homeDir: fakeHome, stateDir: rogueStateDir };

    await expect(assertUploadPathAllowed(subFile, policy, checkOpts)).resolves.toBe(await fs.realpath(subFile));
    await expect(assertUploadPathAllowed(parentFile, policy, checkOpts)).rejects.toThrow(/允許目錄之外/);

    // allowedTestRoots 取交集：home 限定 ~/vault，env 設 /tmp 無交集，兩邊都不應放行
    const vaultSpec = path.join(fakeHome, 'vault', 'a.spec.ts');
    const tmpSpec = path.join(tmpDir, 'b.spec.ts');
    await fs.mkdir(path.dirname(vaultSpec), { recursive: true });
    await fs.writeFile(vaultSpec, '', 'utf8');
    await fs.writeFile(tmpSpec, '', 'utf8');
    await expect(assertTestTargetAllowed(vaultSpec, policy)).rejects.toThrow(/安全政策拒絕執行允許目錄之外的測試腳本/);
    await expect(assertTestTargetAllowed(tmpSpec, policy)).rejects.toThrow(/安全政策拒絕執行允許目錄之外的測試腳本/);
  });

  it('assertScreenshotOutputAllowed 限制圖片副檔名並阻擋寫入敏感目錄或覆寫 policy.json（含尚未建立檔案之 symlink 目錄）', async () => {
    const sshDir = path.join(fakeHome, '.ssh');
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(sshDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });
    const symlinkToSsh = path.join(workDir, 'link-ssh');
    await fs.symlink(sshDir, symlinkToSsh);

    const opts = { homeDir: fakeHome, stateDir: fakeStateDir };

    // 拒絕非圖片副檔名
    await expect(assertScreenshotOutputAllowed(path.join(fakeHome, '.zshrc'), opts)).rejects.toThrow(/副檔名/);
    await expect(assertScreenshotOutputAllowed(path.join(fakeStateDir, 'policy.json'), opts)).rejects.toThrow(/副檔名/);

    // 即使偽裝成 .png 或指向不存在目標之懸空 symlink，也不可寫入敏感目錄或 stateDir 非 screenshots 區域
    const danglingToSsh = path.join(workDir, 'dangling-shot.png');
    await fs.symlink(path.join(sshDir, 'future-key.png'), danglingToSsh);
    await expect(assertScreenshotOutputAllowed(danglingToSsh, opts)).rejects.toThrow(/符號連結/);
    await expect(assertScreenshotOutputAllowed(path.join(sshDir, 'authorized_keys.png'), opts)).rejects.toThrow(
      /敏感目錄/,
    );
    await expect(assertScreenshotOutputAllowed(path.join(symlinkToSsh, 'sneaky.png'), opts)).rejects.toThrow(
      /敏感目錄/,
    );
    await expect(assertScreenshotOutputAllowed('/var/root/leak.png', opts)).rejects.toThrow(/系統設定目錄/);
    await expect(assertScreenshotOutputAllowed(path.join(fakeStateDir, 'auth', 'leak.png'), opts)).rejects.toThrow(
      /PlayPilot/,
    );
    await expect(assertScreenshotOutputAllowed(path.join(fakeStateDir, 'root.png'), opts)).rejects.toThrow(
      /PlayPilot/,
    );

    // 允許寫入 screenshots 子目錄與一般工作目錄
    const defaultShot = path.join(fakeStateDir, 'screenshots', 'shot-1.png');
    const workShot = path.join(workDir, 'nested', 'ui.jpg');
    await expect(assertScreenshotOutputAllowed(defaultShot, opts)).resolves.toContain('shot-1.png');
    await expect(assertScreenshotOutputAllowed(workShot, opts)).resolves.toContain('ui.jpg');
  });

  it('parseSafeQueuePushMessage 攔截惡意頁面傳入的 null、未註冊佇列與超大 payload', () => {
    const watched = new Set(['dataLayer']);
    expect(parseSafeQueuePushMessage(null, watched)).toBeNull();
    expect(parseSafeQueuePushMessage('bad', watched)).toBeNull();
    expect(parseSafeQueuePushMessage({ queue: 'unwatched', url: 'https://a.test', payload: {} }, watched)).toBeNull();
    expect(
      parseSafeQueuePushMessage(
        { queue: 'dataLayer', url: 'https://a.test', payload: { big: 'x'.repeat(300 * 1024) } },
        watched,
      ),
    ).toBeNull();

    const valid = parseSafeQueuePushMessage(
      { queue: 'dataLayer', url: 'https://a.test/', payload: { event: 'ok' } },
      watched,
    );
    expect(valid).toEqual({ queue: 'dataLayer', url: 'https://a.test/', payload: { event: 'ok' } });
  });
});
