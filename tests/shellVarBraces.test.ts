import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');

// 會在使用者或維護者電腦執行的 shell 腳本；pages/install 沒有 .sh 副檔名，需另外列入
const scripts = [
  'pages/install',
  ...['packaging/macos', 'scripts'].flatMap((dir) =>
    readdirSync(path.join(root, dir))
      .filter((name) => name.endsWith('.sh'))
      .map((name) => `${dir}/${name}`),
  ),
];

// macOS 內建 bash 3.2 在 UTF-8 語系下，會把 `$rc？` 的全形字元部分位元組併入變數名稱，
// set -u 因此報 unbound variable；必須寫成 `${rc}？`
const UNBRACED_BEFORE_NON_ASCII = /(?<!\\)\$(?:[A-Za-z_]\w*|[0-9@*#?!$-])(?=[^\x00-\x7F])/g;

describe('shell 腳本的變數寫法', () => {
  it.each(scripts)('%s 的變數後接非 ASCII 字元時使用 ${var}', (script) => {
    const offenders = readFileSync(path.join(root, script), 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        line.trimStart().startsWith('#')
          ? []
          : [...line.matchAll(UNBRACED_BEFORE_NON_ASCII)].map((m) => `${script}:${index + 1} ${m[0]}`),
      );
    expect(offenders).toEqual([]);
  });
});
