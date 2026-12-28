/**
 * pages/install 轉接腳本：以假的 curl 取代下載，不連網、不安裝任何東西。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const INSTALL = new URL('../pages/install', import.meta.url);
const INSTALLER_URL = 'https://github.com/Ah-Zheng/playpilot/releases/latest/download/get-playpilot.sh';
const FAKE_INSTALLER = `main() {
  printf 'arg=%s\\n' "$@"
  exit "\${FAKE_EXIT:-0}"
}
main "$@"
`;

describe.skipIf(process.platform === 'win32')('pages/install 轉接腳本', () => {
  let tmp: string;
  let script: string;

  /** 模擬 `curl ... | bash -s -- <args>`：腳本內容由 stdin 傳入。 */
  function pipe(input: string, args: string[] = [], env: Record<string, string> = {}) {
    return spawnSync('bash', ['-s', '--', ...args], {
      input,
      encoding: 'utf8',
      env: { PATH: `${path.join(tmp, 'bin')}:/usr/bin:/bin`, HOME: tmp, TMPDIR: path.join(tmp, 't'), DIR: tmp, ...env },
    });
  }

  const serve = (content: string) => fs.writeFile(path.join(tmp, 'served'), content);
  const curlLog = () => fs.readFile(path.join(tmp, 'curl.log'), 'utf8').catch(() => '');

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-pages-'));
    script = await fs.readFile(INSTALL, 'utf8');
    await fs.mkdir(path.join(tmp, 'bin'));
    await fs.mkdir(path.join(tmp, 't'));
    await fs.writeFile(
      path.join(tmp, 'bin', 'curl'),
      `#!/bin/bash
echo "$*" >> "$DIR/curl.log"
while [ $# -gt 0 ]; do
  [ "$1" = "-o" ] && dest="$2"
  shift
done
cp "$DIR/served" "$dest"
exit "\${CURL_EXIT:-0}"
`,
      { mode: 0o755 },
    );
    await serve(FAKE_INSTALLER);
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('下載最新版安裝腳本並原樣傳遞參數，結束後清掉暫存目錄', async () => {
    const result = pipe(script, ['--full', '--version', '1.2.3', '--from', '/a b']);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('arg=--full\narg=--version\narg=1.2.3\narg=--from\narg=/a b\n');
    expect(await curlLog()).toContain(INSTALLER_URL);
    expect(await fs.readdir(path.join(tmp, 't'))).toEqual([]);
  });

  it('沿用安裝腳本的 exit code', () => {
    expect(pipe(script, [], { FAKE_EXIT: '7' }).status).toBe(7);
  });

  it('下載失敗時即使已有完整內容也不執行', async () => {
    const result = pipe(script, [], { CURL_EXIT: '18' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('下載安裝腳本失敗');
    expect(await fs.readdir(path.join(tmp, 't'))).toEqual([]);
  });

  it('下載到的安裝腳本不完整時不執行', async () => {
    await serve(`echo partial\n${FAKE_INSTALLER.slice(0, -5)}`);
    const result = pipe(script);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('不完整');
  });

  it('轉接腳本在任一位置被截斷都以非 0 結束且不執行', async () => {
    const complete = script.trimEnd();
    const passed: number[] = [];
    for (let length = 1; length < complete.length; length++) {
      const result = pipe(complete.slice(0, length));
      if (result.status === 0 || result.stdout !== '') passed.push(length);
    }
    expect(passed).toEqual([]);
    expect(await curlLog()).toBe('');
  }, 60_000);

  it('發佈的 get-playpilot.sh 結尾符合完整性檢查', async () => {
    const template = await fs.readFile(new URL('../packaging/macos/get-playpilot.sh', import.meta.url), 'utf8');
    expect(template.trimEnd().split('\n').at(-1)).toBe('main "$@"');
  });
});
