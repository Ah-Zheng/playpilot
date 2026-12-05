import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_ORIGINS_ENV_VAR,
  assertUploadPathAllowed,
  assertUrlAllowed,
  DISABLE_EVAL_ENV_VAR,
  isUrlAllowed,
  loadSecurityPolicy,
  UPLOAD_ROOTS_ENV_VAR,
} from '../packages/shared/src/security.js';

describe('security guardrails (allowedOrigins / uploadRoots / disableEval)', () => {
  let tmpDir: string;
  let fakeHome: string;
  let fakeStateDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-sec-'));
    fakeHome = path.join(tmpDir, 'home');
    fakeStateDir = path.join(fakeHome, '.playpilot');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeStateDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('isUrlAllowed 支援空清單放行、主機名、完整 origin、port 與萬用子網域', () => {
    expect(isUrlAllowed('https://anything.example.com', [])).toBe(true);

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
    // 完整 origin 需比對 protocol
    expect(isUrlAllowed('https://dev.example.com/path', rules)).toBe(true);
    expect(isUrlAllowed('http://dev.example.com/path', rules)).toBe(false);
    // 內部頁面 scheme 放行，危險 scheme 封鎖
    expect(isUrlAllowed('about:blank', rules)).toBe(true);
    expect(isUrlAllowed('data:text/html,<h1>ok</h1>', rules)).toBe(true);
    expect(isUrlAllowed('file:///etc/passwd', rules)).toBe(false);
    expect(isUrlAllowed('javascript:alert(1)', rules)).toBe(false);
  });

  it('assertUrlAllowed 在封鎖時拋出含白名單資訊的錯誤', () => {
    expect(() => assertUrlAllowed('https://attacker.com', { allowedOrigins: ['localhost'] })).toThrow(
      /安全政策已封鎖目標網址/,
    );
  });

  it('assertUploadPathAllowed 永遠封鎖敏感目錄、敏感檔名與指向敏感檔的 symlink', async () => {
    const sshDir = path.join(fakeHome, '.ssh');
    const authDir = path.join(fakeStateDir, 'auth');
    const workDir = path.join(tmpDir, 'work');
    await fs.mkdir(sshDir, { recursive: true });
    await fs.mkdir(authDir, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    const sshKey = path.join(sshDir, 'id_rsa');
    const authFile = path.join(authDir, 'work.json');
    const envFile = path.join(workDir, '.env');
    const envProd = path.join(workDir, '.env.production');
    const envExample = path.join(workDir, '.env.example');
    const pemFile = path.join(workDir, 'cert.pem');
    const safeFile = path.join(workDir, 'demo.png');
    const sneakyLink = path.join(workDir, 'innocent.png');

    await fs.writeFile(sshKey, 'secret', 'utf8');
    await fs.writeFile(authFile, '{}', 'utf8');
    await fs.writeFile(envFile, 'TOKEN=123', 'utf8');
    await fs.writeFile(envProd, 'TOKEN=456', 'utf8');
    await fs.writeFile(envExample, 'TOKEN=', 'utf8');
    await fs.writeFile(pemFile, 'pem', 'utf8');
    await fs.writeFile(safeFile, 'png', 'utf8');
    await fs.symlink(sshKey, sneakyLink);

    const opts = { homeDir: fakeHome, stateDir: fakeStateDir };
    await expect(assertUploadPathAllowed(sshKey, { uploadRoots: [] }, opts)).rejects.toThrow(/~\/\.ssh/);
    await expect(assertUploadPathAllowed(authFile, { uploadRoots: [] }, opts)).rejects.toThrow(/登入態目錄/);
    await expect(assertUploadPathAllowed('/etc/hosts', { uploadRoots: [] }, opts)).rejects.toThrow(/系統設定目錄/);
    await expect(assertUploadPathAllowed(envFile, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(envProd, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
    await expect(assertUploadPathAllowed(pemFile, { uploadRoots: [] }, opts)).rejects.toThrow(/疑似機密檔案/);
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

  it('loadSecurityPolicy 讀取 policy.json 並允許環境變數覆蓋', async () => {
    const policyFile = path.join(fakeStateDir, 'policy.json');
    await fs.writeFile(
      policyFile,
      JSON.stringify({
        allowedOrigins: ['localhost'],
        uploadRoots: ['~/work'],
        disableEval: false,
      }),
      'utf8',
    );

    const fromFile = await loadSecurityPolicy({ stateDir: fakeStateDir, homeDir: fakeHome, env: {} });
    expect(fromFile.policyPath).toBe(policyFile);
    expect(fromFile.allowedOrigins).toEqual(['localhost']);
    expect(fromFile.uploadRoots).toEqual([path.resolve(fakeHome, 'work')]);
    expect(fromFile.disableEval).toBe(false);

    const overridden = await loadSecurityPolicy({
      stateDir: fakeStateDir,
      homeDir: fakeHome,
      env: {
        [ALLOWED_ORIGINS_ENV_VAR]: '127.0.0.1, *.staging.local',
        [UPLOAD_ROOTS_ENV_VAR]: tmpDir,
        [DISABLE_EVAL_ENV_VAR]: '1',
      },
    });
    expect(overridden.allowedOrigins).toEqual(['127.0.0.1', '*.staging.local']);
    expect(overridden.uploadRoots).toEqual([path.resolve(tmpDir)]);
    expect(overridden.disableEval).toBe(true);
  });
});
