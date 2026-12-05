#!/usr/bin/env node
// macOS 打包互動式 TUI（零外部相依，僅使用 Node.js 內建 API）。
// 畫面輸出至 stderr，確認後的設定以 shell 變數格式輸出至 stdout 供 package-macos.sh 讀取。

import fs from 'node:fs';
import readline from 'node:readline';
import tty from 'node:tty';

const args = process.argv.slice(2);
const getArg = (flag, fallback = '') => {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
};

const version = getArg('--version', '');
const nodeVersion = getArg('--node-version', process.version);
const signLabel = getArg('--sign-label', '（不簽章）');
const notaryLabel = getArg('--notary-label', '（不公證）');
const initialSkipBuild = args.includes('--skip-build');

const initialArches = new Set(
  getArg('--default-arches', 'arm64,x64')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const initialVariants = new Set(
  getArg('--default-variants', 'full,lite')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const items = [
  { group: 'arch', value: 'arm64', label: 'arm64', desc: 'Apple Silicon (M1/M2/M3/M4)', checked: initialArches.has('arm64') },
  { group: 'arch', value: 'x64', label: 'x64', desc: 'Intel Mac', checked: initialArches.has('x64') },
  { group: 'variant', value: 'full', label: 'full', desc: '內附 Chromium 瀏覽器（開箱即用）', checked: initialVariants.has('full') },
  { group: 'variant', value: 'lite', label: 'lite', desc: '不含瀏覽器（體積較小，沿用系統 Chrome）', checked: initialVariants.has('lite') },
  { group: 'option', value: 'skip-build', label: '跳過 pnpm build', desc: '沿用現有 dist 產物（--skip-build）', checked: initialSkipBuild },
];

const sections = [
  { group: 'arch', title: '目標架構（至少選 1 項）' },
  { group: 'variant', title: '打包版本（至少選 1 項）' },
  { group: 'option', title: '建置選項' },
];

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  clearLine: '\x1b[2K',
};

const out = process.stderr;
let cursor = 0;
let errorMsg = '';
let renderedLines = 0;

function getSelected(group) {
  return items.filter((item) => item.group === group && item.checked).map((item) => item.value);
}

function buildLines() {
  const lines = [];
  const headerInfo = version ? `PlayPilot ${version} · Node ${nodeVersion}` : `Node ${nodeVersion}`;
  lines.push(`${ANSI.bold}${ANSI.cyan}PlayPilot macOS 打包設定${ANSI.reset}  ${ANSI.dim}${headerInfo}${ANSI.reset}`);
  lines.push(`${ANSI.dim}簽章: ${signLabel}  │  公證: ${notaryLabel}${ANSI.reset}`);
  lines.push(`${ANSI.dim}↑/↓ 移動  Space 切換  a 全選/取消組合  Enter 開始打包  q 取消${ANSI.reset}`);
  lines.push('');

  for (const section of sections) {
    lines.push(`${ANSI.bold}${section.title}${ANSI.reset}`);
    items.forEach((item, idx) => {
      if (item.group !== section.group) return;
      const focused = idx === cursor;
      const pointer = focused ? `${ANSI.cyan}❯${ANSI.reset}` : ' ';
      const box = item.checked ? `${ANSI.green}[✓]${ANSI.reset}` : `${ANSI.dim}[ ]${ANSI.reset}`;
      const label = focused ? `${ANSI.bold}${item.label}${ANSI.reset}` : item.label;
      const pad = item.group === 'option' ? '  ' : ' '.repeat(Math.max(2, 8 - item.label.length));
      lines.push(`  ${pointer} ${box} ${label}${pad}${ANSI.dim}${item.desc}${ANSI.reset}`);
    });
    lines.push('');
  }

  const arches = getSelected('arch');
  const variants = getSelected('variant');
  if (arches.length > 0 && variants.length > 0) {
    const combos = [];
    for (const a of arches) {
      for (const v of variants) {
        combos.push(`${a}-${v}`);
      }
    }
    lines.push(`${ANSI.cyan}即將產出 ${combos.length} 個包：${ANSI.reset}${combos.join(', ')}`);
  } else {
    lines.push(`${ANSI.yellow}即將產出 0 個包（請至少選擇 1 個架構與 1 個版本）${ANSI.reset}`);
  }

  if (errorMsg) {
    lines.push(`${ANSI.red}⚠ ${errorMsg}${ANSI.reset}`);
  } else {
    lines.push('');
  }

  return lines;
}

function render() {
  const lines = buildLines();
  if (renderedLines > 0) {
    out.write(`\x1b[${renderedLines}A`);
  }
  for (const line of lines) {
    out.write(`\r${ANSI.clearLine}${line}\n`);
  }
  renderedLines = lines.length;
}

function clearTui() {
  if (renderedLines > 0) {
    out.write(`\x1b[${renderedLines}A`);
    for (let i = 0; i < renderedLines; i++) {
      out.write(`\r${ANSI.clearLine}\n`);
    }
    out.write(`\x1b[${renderedLines}A`);
    renderedLines = 0;
  }
}

let inputStream = process.stdin;
let ttyFd = null;
if (!inputStream.isTTY) {
  try {
    ttyFd = fs.openSync('/dev/tty', 'r');
    inputStream = new tty.ReadStream(ttyFd);
  } catch {
    out.write('錯誤: 無法開啟互動終端機（/dev/tty）\n');
    process.exit(1);
  }
}

readline.emitKeypressEvents(inputStream);
if (typeof inputStream.setRawMode === 'function') {
  inputStream.setRawMode(true);
}
out.write(ANSI.hideCursor);

function cleanup() {
  if (typeof inputStream.setRawMode === 'function') {
    try {
      inputStream.setRawMode(false);
    } catch {
      // 忽略已關閉的 stream
    }
  }
  out.write(ANSI.showCursor);
  inputStream.pause();
  if (ttyFd !== null) {
    try {
      fs.closeSync(ttyFd);
    } catch {
      // 忽略
    }
  }
}

function exitWith(code, output = '') {
  clearTui();
  cleanup();
  if (output) {
    process.stdout.write(output);
  }
  process.exit(code);
}

process.on('SIGINT', () => exitWith(130));
process.on('SIGTERM', () => exitWith(143));

inputStream.on('keypress', (str, key) => {
  if (!key) return;
  errorMsg = '';

  if ((key.ctrl && key.name === 'c') || key.name === 'escape' || key.name === 'q') {
    exitWith(130);
    return;
  }

  if (key.name === 'up' || key.name === 'k') {
    cursor = (cursor - 1 + items.length) % items.length;
    render();
    return;
  }

  if (key.name === 'down' || key.name === 'j') {
    cursor = (cursor + 1) % items.length;
    render();
    return;
  }

  if (key.name === 'space') {
    items[cursor].checked = !items[cursor].checked;
    render();
    return;
  }

  if (key.name === 'a') {
    const comboItems = items.filter((item) => item.group === 'arch' || item.group === 'variant');
    const allChecked = comboItems.every((item) => item.checked);
    for (const item of comboItems) {
      item.checked = !allChecked;
    }
    render();
    return;
  }

  if (key.name === 'return' || key.name === 'enter') {
    const arches = getSelected('arch');
    const variants = getSelected('variant');
    if (arches.length === 0 || variants.length === 0) {
      errorMsg = '請至少選擇 1 個架構與 1 個版本後再按 Enter。';
      render();
      return;
    }
    const skipBuild = getSelected('option').includes('skip-build') ? '1' : '0';
    const result = [
      `TUI_ARCHES=(${arches.join(' ')})`,
      `TUI_VARIANTS=(${variants.join(' ')})`,
      `TUI_SKIP_BUILD=${skipBuild}`,
    ].join('\n') + '\n';
    exitWith(0, result);
  }
});

render();
