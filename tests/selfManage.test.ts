import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildUninstallPlan,
  buildUpdatePlan,
  compareVersions,
  fetchLatestVersion,
  parseInstallInfo,
  resolvePortableInstall,
  resolveUpdateSource,
  type PortableInstall,
} from '../packages/cli/src/selfManage.js';

function fakeResponse(body: string, init: { status?: number; url?: string } = {}): Response {
  const res = new Response(body, { status: init.status ?? 200 });
  Object.defineProperty(res, 'url', { value: init.url ?? 'https://dist.example.test/LATEST' });
  return res;
}

describe('selfManage', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-self-'));
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  describe('compareVersions', () => {
    it('依數字逐段比較', () => {
      expect(compareVersions('0.9.0', '0.8.1')).toBeGreaterThan(0);
      expect(compareVersions('0.8.1', '0.10.0')).toBeLessThan(0);
      expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
      expect(compareVersions('1.2', '1.2.0')).toBe(0);
    });

    it('預發布版小於正式版', () => {
      expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
      expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
      expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0);
    });
  });

  describe('parseInstallInfo', () => {
    it('解析 key=value 並容忍 CRLF 與值內的等號', () => {
      const info = parseInstallInfo('source=https://dist.example.test/a?b=c\r\nvariant=full\nbin_dir=/x/bin\n');
      expect(info).toEqual({ source: 'https://dist.example.test/a?b=c', variant: 'full', binDir: '/x/bin' });
    });

    it('variant 不合法時退回 lite，缺欄位為空字串', () => {
      expect(parseInstallInfo('variant=weird')).toEqual({ source: '', variant: 'lite', binDir: '' });
    });
  });

  describe('resolvePortableInstall', () => {
    it('非可攜包（無 PLAYPILOT_PACKAGE_ROOT）時提示原始碼更新方式', async () => {
      await expect(resolvePortableInstall({})).rejects.toThrow(/setup\.sh/);
    });

    it('拒絕不在 versions/ 之下的包位置', async () => {
      await expect(resolvePortableInstall({ PLAYPILOT_PACKAGE_ROOT: path.join(tmp, 'pkg') })).rejects.toThrow(
        /versions/,
      );
    });

    it('推算安裝目錄並讀取 install-info；沒有記錄時 info 為 null', async () => {
      const pkg = path.join(tmp, 'versions', 'playpilot-1.0.0-darwin-arm64-lite');
      await fs.mkdir(pkg, { recursive: true });
      const noInfo = await resolvePortableInstall({ PLAYPILOT_PACKAGE_ROOT: pkg });
      expect(noInfo).toEqual({ packageRoot: pkg, installRoot: tmp, info: null });

      await fs.writeFile(path.join(tmp, 'install-info'), 'source=/share/pp\nvariant=lite\nbin_dir=/b\n');
      const withInfo = await resolvePortableInstall({ PLAYPILOT_PACKAGE_ROOT: pkg });
      expect(withInfo.info).toEqual({ source: '/share/pp', variant: 'lite', binDir: '/b' });
    });
  });

  describe('fetchLatestVersion', () => {
    it('從本機目錄讀取並去除空白', async () => {
      await fs.writeFile(path.join(tmp, 'LATEST'), '0.9.0\n');
      await expect(fetchLatestVersion(tmp)).resolves.toBe('0.9.0');
    });

    it('目錄沒有 LATEST 時給出可行動訊息', async () => {
      await expect(fetchLatestVersion(tmp)).rejects.toThrow(/共用資料夾/);
    });

    it('從 HTTPS 讀取，網址尾端斜線不影響', async () => {
      const calls: string[] = [];
      const fetchImpl = (async (url: string) => {
        calls.push(url);
        return fakeResponse('1.2.3\n');
      }) as unknown as typeof fetch;
      await expect(fetchLatestVersion('https://dist.example.test/pp/', fetchImpl)).resolves.toBe('1.2.3');
      expect(calls).toEqual(['https://dist.example.test/pp/LATEST']);
    });

    it('拒絕明文 HTTP 與其他協定', async () => {
      await expect(fetchLatestVersion('http://dist.example.test')).rejects.toThrow(/allow-insecure-http/);
      await expect(fetchLatestVersion('ftp://dist.example.test')).rejects.toThrow(/不支援/);
    });

    it('拒絕被導向非 HTTPS 的回應', async () => {
      const fetchImpl = (async () => fakeResponse('1.0.0', { url: 'http://evil.example.test/LATEST' })) as unknown as typeof fetch;
      await expect(fetchLatestVersion('https://dist.example.test', fetchImpl)).rejects.toThrow(/非 HTTPS/);
    });

    it('HTTP 錯誤與不合法版本號會拋錯', async () => {
      const notFound = (async () => fakeResponse('', { status: 404 })) as unknown as typeof fetch;
      await expect(fetchLatestVersion('https://dist.example.test', notFound)).rejects.toThrow(/404/);
      const bad = (async () => fakeResponse('../../etc')) as unknown as typeof fetch;
      await expect(fetchLatestVersion('https://dist.example.test', bad)).rejects.toThrow(/不合法/);
    });
  });

  describe('update / uninstall plan', () => {
    const install: PortableInstall = {
      packageRoot: '/i/versions/playpilot-1.0.0-darwin-arm64',
      installRoot: '/i',
      info: { source: 'https://dist.example.test', variant: 'full', binDir: '/custom/bin' },
    };

    it('有新版時沿用 variant、指定版本並傳遞安裝目錄', () => {
      const plan = buildUpdatePlan({
        install,
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        source: 'https://dist.example.test',
        force: false,
        assumeYes: true,
      });
      expect(plan).toEqual({
        needed: true,
        script: '/i/versions/playpilot-1.0.0-darwin-arm64/get-playpilot.sh',
        args: ['--from', 'https://dist.example.test', '--version', '1.1.0', '--full', '--yes'],
        env: { PLAYPILOT_INSTALL_DIR: '/i', PLAYPILOT_BIN_DIR: '/custom/bin' },
      });
    });

    it('已是最新版時 needed=false，--force 可強制重裝', () => {
      const base = { install, currentVersion: '1.1.0', latestVersion: '1.1.0', source: 's', assumeYes: false };
      expect(buildUpdatePlan({ ...base, force: false }).needed).toBe(false);
      expect(buildUpdatePlan({ ...base, force: true }).needed).toBe(true);
      expect(buildUpdatePlan({ ...base, latestVersion: '1.0.0', force: false }).needed).toBe(false);
    });

    it('沒有 install-info 時預設 lite 且不覆寫指令目錄', () => {
      const plan = buildUpdatePlan({
        install: { ...install, info: null },
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        source: '/share',
        force: false,
        assumeYes: false,
      });
      expect(plan.args).toEqual(['--from', '/share', '--version', '1.1.0', '--lite']);
      expect(plan.env).toEqual({ PLAYPILOT_INSTALL_DIR: '/i' });
    });

    it('來源：--from 優先，其次為安裝記錄，都沒有則要求 --from', () => {
      expect(resolveUpdateSource(install, ' /other ')).toBe('/other');
      expect(resolveUpdateSource(install, undefined)).toBe('https://dist.example.test');
      expect(() => resolveUpdateSource({ ...install, info: null }, undefined)).toThrow(/--from/);
    });

    it('uninstall 呼叫包內 install.sh --uninstall 並傳遞目錄', () => {
      expect(buildUninstallPlan(install)).toEqual({
        script: '/i/versions/playpilot-1.0.0-darwin-arm64/install.sh',
        args: ['--uninstall'],
        env: { PLAYPILOT_INSTALL_DIR: '/i', PLAYPILOT_BIN_DIR: '/custom/bin' },
      });
    });
  });
});
