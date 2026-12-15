import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createNetLogFile,
  createTestNetLogDir,
  filterNetLogRequests,
  NetLogParser,
  parseNetLogText,
  readNetLogFiles,
  resolveNetLogTargets,
  resolveTestNetLogDir,
} from '../packages/shared/src/index.js';
import { formatNetLogLines } from '../packages/cli/src/format.js';

const CONSTANTS = {
  logEventTypes: {
    REQUEST_ALIVE: 1,
    URL_REQUEST_START_JOB: 2,
    HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 3,
    UPLOAD_DATA_STREAM_INIT: 4,
    CORS_REQUEST: 5,
  },
  logEventPhase: { PHASE_NONE: 0, PHASE_BEGIN: 1, PHASE_END: 2 },
  netError: { ERR_ABORTED: -3 },
  timeTickOffset: '1765000000000',
};

type Ev = { id: number; type: number; phase: number; time?: number; params?: Record<string, unknown> };

function netlog(events: Ev[], options: { closed?: boolean; truncatedTail?: string } = {}): string {
  const lines = [`{"constants": ${JSON.stringify(CONSTANTS)},`, '"events": ['];
  for (const ev of events) {
    lines.push(
      `${JSON.stringify({ phase: ev.phase, source: { id: ev.id, type: 1 }, time: String(ev.time ?? 0), type: ev.type, params: ev.params })},`,
    );
  }
  if (options.truncatedTail) lines.push(options.truncatedTail);
  if (options.closed) lines.push('],', '"polledData": {}', '}');
  return lines.join('\n');
}

const BEACON_URL = 'https://analytics.example.test/g/collect?v=2&tid=G-NL&en=page_exit';

/** 一筆完整的 POST beacon：開始、上傳 13 bytes、回 204、結束 */
function beaconEvents(id: number, url = BEACON_URL): Ev[] {
  return [
    { id, type: 5, phase: 1, params: { request_headers: { headers: ['User-Agent: test'] } } },
    { id, type: 1, phase: 1, time: 1500, params: { url } },
    { id, type: 2, phase: 1, params: { url, method: 'POST', initiator: 'https://shop.example.test' } },
    { id, type: 4, phase: 2, params: { total_size: 13, net_error: 0 } },
    { id, type: 3, phase: 0, params: { headers: ['HTTP/1.1 204 No Content', 'Connection: keep-alive'] } },
    { id, type: 2, phase: 2 },
    { id, type: 1, phase: 2 },
  ];
}

describe('NetLog 解析', () => {
  it('summarizes a beacon request with method, status, upload size and absolute time', () => {
    const [req] = parseNetLogText(netlog(beaconEvents(7), { closed: true }));
    expect(req).toEqual({
      sourceId: 7,
      timestamp: new Date(1765000000000 + 1500).toISOString(),
      method: 'POST',
      url: BEACON_URL,
      initiator: 'https://shop.example.test',
      uploadBytes: 13,
      status: 204,
      pending: false,
    });
  });

  it('parses a live (unterminated) file and skips a half-written last line', () => {
    const text = netlog(beaconEvents(1), { truncatedTail: '{"phase":1,"source":{"id":9' });
    const list = parseNetLogText(text);
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toBe(204);
  });

  it('marks requests without REQUEST_ALIVE end as pending and maps net errors to names', () => {
    const pending: Ev[] = [
      { id: 2, type: 1, phase: 1, params: { url: 'https://a.example.test/slow' } },
      { id: 2, type: 2, phase: 1, params: { url: 'https://a.example.test/slow', method: 'GET' } },
    ];
    const aborted: Ev[] = [
      { id: 3, type: 1, phase: 1, params: { url: 'https://a.example.test/x' } },
      { id: 3, type: 2, phase: 1, params: { url: 'https://a.example.test/x', method: 'GET' } },
      { id: 3, type: 2, phase: 2, params: { net_error: -3 } },
      { id: 3, type: 1, phase: 2, params: { net_error: -3 } },
    ];
    const list = parseNetLogText(netlog([...pending, ...aborted]));
    expect(list.map((r) => [r.url, r.pending, r.netError])).toEqual([
      ['https://a.example.test/slow', true, undefined],
      ['https://a.example.test/x', false, 'ERR_ABORTED'],
    ]);
  });

  it('records redirects and reads HTTP/2 :status pseudo headers', () => {
    const events: Ev[] = [
      { id: 4, type: 1, phase: 1, params: { url: 'https://a.example.test/old' } },
      { id: 4, type: 2, phase: 1, params: { url: 'https://a.example.test/old', method: 'GET' } },
      { id: 4, type: 3, phase: 0, params: { headers: [':status: 302'] } },
      { id: 4, type: 2, phase: 1, params: { url: 'https://a.example.test/new', method: 'GET' } },
      { id: 4, type: 3, phase: 0, params: { headers: [':status: 200'] } },
      { id: 4, type: 1, phase: 2 },
    ];
    const [req] = parseNetLogText(netlog(events));
    expect(req).toMatchObject({ url: 'https://a.example.test/old', redirectedTo: 'https://a.example.test/new', status: 200 });
  });

  it('ignores sources that never started a URL request job', () => {
    const events: Ev[] = [{ id: 5, type: 1, phase: 1, params: { url: 'https://a.example.test/never' } }];
    expect(parseNetLogText(netlog(events))).toEqual([]);
  });

  it('rejects files that are not Chromium NetLog', () => {
    expect(() => parseNetLogText('{"foo": 1}')).toThrow(/不是有效的 Chromium NetLog/);
    expect(() => new NetLogParser().results()).toThrow(/缺少 constants/);
  });

  it('filters by substring or /regex/ against url and redirect target', () => {
    const list = parseNetLogText(
      netlog([
        ...beaconEvents(1),
        ...beaconEvents(2, 'https://api.example.test/orders').map((e) =>
          e.type === 2 && e.phase === 1 ? { ...e, params: { ...e.params, method: 'GET' } } : e,
        ),
      ]),
    );
    expect(filterNetLogRequests(list, 'g/collect').map((r) => r.sourceId)).toEqual([1]);
    expect(filterNetLogRequests(list, '/orders$/').map((r) => r.sourceId)).toEqual([2]);
    expect(filterNetLogRequests(list)).toHaveLength(2);
  });

  it('formats lines with status, upload size and GA4 tid/event hints', () => {
    const list = parseNetLogText(netlog(beaconEvents(1)));
    const [line] = formatNetLogLines(list, { limit: 20, full: false });
    expect(line).toBe(
      `${new Date(1765000000000 + 1500).toISOString().slice(11, 23)} [204] POST https://analytics.example.test/g/collect?… (13B) [GA4 G-NL en=page_exit]`,
    );
    expect(formatNetLogLines(list, { limit: 20, full: true })[0]).toContain(BEACON_URL);
  });
});

describe('NetLog 檔案與目錄安全', () => {
  let base = '';

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'playpilot-netlog-'));
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it('creates 0600 files inside a 0700 directory and refuses to overwrite', async () => {
    const dir = path.join(base, 'netlog');
    const now = new Date('2026-01-01T00:00:00.000Z');
    const file = await createNetLogFile('daemon', { dir, now });
    expect(path.dirname(file)).toBe(dir);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    await expect(createNetLogFile('daemon', { dir, now })).rejects.toThrow();
    await expect(createNetLogFile('../evil', { dir })).rejects.toThrow(/只允許英數/);
  });

  it('only resolves files or directories inside the NetLog directory', async () => {
    const dir = path.join(base, 'netlog');
    const runDir = await createTestNetLogDir({ dir, now: new Date('2026-01-01T00:00:00.000Z') });
    await fs.writeFile(path.join(runDir, 'worker-1.json'), netlog(beaconEvents(2)));
    await fs.writeFile(path.join(runDir, 'worker-0.json'), netlog(beaconEvents(1)));
    await fs.writeFile(path.join(runDir, 'notes.txt'), 'x');

    const files = await resolveNetLogTargets(runDir, { dir });
    expect(files.map((f) => path.basename(f))).toEqual(['worker-0.json', 'worker-1.json']);
    expect((await readNetLogFiles(files)).map((r) => r.sourceId)).toEqual([1, 2]);

    const outside = path.join(base, 'secret.json');
    await fs.writeFile(outside, '{}');
    await expect(resolveNetLogTargets(outside, { dir })).rejects.toThrow(/只允許讀取 NetLog 目錄/);
    // 目錄內的 symlink 指向外部也要擋下
    await fs.symlink(outside, path.join(dir, 'link.json'));
    await expect(resolveNetLogTargets(path.join(dir, 'link.json'), { dir })).rejects.toThrow(/只允許讀取 NetLog 目錄/);
  });

  it('accepts only sub-directories of the NetLog directory for pp test workers', () => {
    const dir = path.join(base, 'netlog');
    expect(resolveTestNetLogDir(undefined, dir)).toBeUndefined();
    expect(resolveTestNetLogDir('  ', dir)).toBeUndefined();
    expect(resolveTestNetLogDir(path.join(dir, 'test-1'), dir)).toBe(path.join(dir, 'test-1'));
    expect(() => resolveTestNetLogDir(dir, dir)).toThrow(/必須位於 NetLog 目錄/);
    expect(() => resolveTestNetLogDir(path.join(base, 'elsewhere'), dir)).toThrow(/必須位於 NetLog 目錄/);
  });
});
