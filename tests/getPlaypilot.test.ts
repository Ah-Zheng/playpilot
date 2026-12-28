/**
 * get-playpilot.sh 的版本來源邏輯：以假的 curl 記錄下載網址、假的 install.sh 回報安裝來源，不連網。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const TEMPLATE = new URL('../packaging/macos/get-playpilot.sh', import.meta.url);
const RELEASES = 'https://github.com/example/tool/releases';
const LATEST_SOURCE = `${RELEASES}/latest/download`;
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const tarName = (version: string) => `playpilot-${version}-darwin-${ARCH}-lite.tar.gz`;

describe.skipIf(process.platform !== 'darwin')('get-playpilot.sh 版本來源', () => {
  let tmp: string;
  let dist: string;

  /** 在 dist/ 放入指定版本的假可攜包、校驗檔與 LATEST。 */
  async function makeDist(version: string): Promise<void> {
    const name = tarName(version).replace(/\.tar\.gz$/, '');
    await fs.mkdir(path.join(tmp, 'pkg', name), { recursive: true });
    await fs.writeFile(path.join(tmp, 'pkg', name, 'install.sh'), 'echo "source=$PLAYPILOT_INSTALL_SOURCE"\n');
    await run('tar', ['-czf', path.join(dist, tarName(version)), '-C', path.join(tmp, 'pkg'), name]);
    const { stdout } = await run('shasum', ['-a', '256', tarName(version)], { cwd: dist });
    await fs.writeFile(path.join(dist, `${tarName(version)}.sha256`), stdout);
    await fs.writeFile(path.join(dist, 'LATEST'), `${version}\n`);
  }

  /** 把預設來源寫入腳本（等同打包步驟）後執行，回傳安裝來源與 curl 下載過的網址。 */
  async function install(args: string[], opts: { defaultUrl?: string; scriptDir?: string; version: string }) {
    await makeDist(opts.version);
    const script = path.join(opts.scriptDir ?? path.join(tmp, 'script'), 'get-playpilot.sh');
    await fs.mkdir(path.dirname(script), { recursive: true });
    const template = await fs.readFile(TEMPLATE, 'utf8');
    await fs.writeFile(
      script,
      template.replace(/^.*# @@DIST_URL@@$/m, `DEFAULT_DIST_URL=${opts.defaultUrl ?? LATEST_SOURCE}`),
    );
    const log = path.join(tmp, 'curl.log');
    await fs.writeFile(log, '');
    const { stdout } = await run('bash', [script, ...args], {
      env: { PATH: `${path.join(tmp, 'bin')}:/usr/bin:/bin:/usr/sbin`, HOME: tmp, TMPDIR: tmp, DIST: dist, LOG: log },
    });
    return {
      source: /^source=(.*)$/m.exec(stdout)?.[1],
      urls: (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean),
    };
  }

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pp-get-')));
    dist = path.join(tmp, 'dist');
    await fs.mkdir(dist);
    await fs.mkdir(path.join(tmp, 'bin'));
    await fs.writeFile(
      path.join(tmp, 'bin', 'curl'),
      `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    https://*) url="$1" ;;
    -o) dest="$2"; shift ;;
  esac
  shift
done
echo "$url" >> "$LOG"
cp "$DIST/\${url##*/}" "$dest"
`,
      { mode: 0o755 },
    );
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('GitHub 最新版：由 latest/download 讀 LATEST，再抓該版 Release', async () => {
    const result = await install([], { version: '1.2.0' });
    expect(result.urls).toEqual([
      `${LATEST_SOURCE}/LATEST`,
      `${RELEASES}/download/v1.2.0/${tarName('1.2.0')}.sha256`,
      `${RELEASES}/download/v1.2.0/${tarName('1.2.0')}`,
    ]);
    expect(result.source).toBe(LATEST_SOURCE);
  });

  it('GitHub 指定舊版：抓該版 Release，記錄的來源仍指向最新版', async () => {
    const result = await install(['--version', 'v1.0.0'], { version: '1.0.0' });
    expect(result.urls).toEqual([
      `${RELEASES}/download/v1.0.0/${tarName('1.0.0')}.sha256`,
      `${RELEASES}/download/v1.0.0/${tarName('1.0.0')}`,
    ]);
    expect(result.source).toBe(LATEST_SOURCE);
  });

  it('其他 HTTPS 來源指定版本時網址不變', async () => {
    const other = 'https://dist.example.test/pp';
    const result = await install(['--version', '1.0.0'], { defaultUrl: other, version: '1.0.0' });
    expect(result.urls).toEqual([`${other}/${tarName('1.0.0')}.sha256`, `${other}/${tarName('1.0.0')}`]);
    expect(result.source).toBe(other);
  });

  it('預設為 GitHub 但腳本旁有 LATEST（共用資料夾）時使用所在目錄', async () => {
    const result = await install([], { scriptDir: dist, version: '1.2.0' });
    expect(result.urls).toEqual([]);
    expect(result.source).toBe(dist);
  });

  it('--from 本機目錄優先於預設來源', async () => {
    const result = await install(['--from', dist, '--version', '1.0.0'], { version: '1.0.0' });
    expect(result.urls).toEqual([]);
    expect(result.source).toBe(dist);
  });
});
