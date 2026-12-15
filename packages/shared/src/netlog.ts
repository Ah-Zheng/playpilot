import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { getStateDir, matchesUrlPattern } from './paths.js';

/**
 * Chromium NetLog（--log-net-log）解析。
 *
 * 實測：頁面卸載（pagehide）時送出的 sendBeacon / fetch(keepalive)，Playwright 的 request 事件、
 * context.route 與頁面 CDP 都看不到，只有瀏覽器程序層級的 NetLog 記錄得到 URL、方法、狀態碼與上傳大小。
 * 採預設 capture mode：不含 Cookie、憑證標頭與 request body 內容。
 */

/** NetLog 中一筆 URL 請求的摘要 */
export interface NetLogRequest {
  /** NetLog source id（同一請求的事件共用） */
  sourceId: number;
  /** 請求開始時間（ISO 8601） */
  timestamp?: string;
  method?: string;
  url: string;
  /** 重新導向後的最終 URL（與 url 不同時才有） */
  redirectedTo?: string;
  /** HTTP 狀態碼（收到回應標頭才有） */
  status?: number;
  /** 失敗時的網路錯誤（如 ERR_ABORTED） */
  netError?: string;
  /** 上傳內容大小（bytes，僅 POST 等帶 body 的請求） */
  uploadBytes?: number;
  /** 發起請求的 origin */
  initiator?: string;
  /** NetLog 尚未記錄到請求結束（瀏覽器仍在執行或請求進行中） */
  pending: boolean;
}

interface NetLogConstants {
  logEventTypes: Record<string, number>;
  logEventPhase: Record<string, number>;
  netError?: Record<string, number>;
  timeTickOffset?: string | number;
}

interface RawNetLogEvent {
  phase?: number;
  source?: { id?: number };
  time?: string | number;
  type?: number;
  params?: Record<string, unknown>;
}

interface RequestState extends NetLogRequest {
  hasStartJob: boolean;
}

const NETLOG_FILE_PREFIX = '{"constants":';

export function getNetLogDir(): string {
  return path.join(getStateDir(), 'netlog');
}

/** 產生 Chromium 啟動參數 */
export function buildNetLogLaunchArg(filePath: string): string {
  return `--log-net-log=${filePath}`;
}

/**
 * 在 NetLog 目錄（權限 0700）預先建立權限 0600 的空檔，Chromium 開檔覆寫時會沿用此權限。
 * 回傳檔案絕對路徑。
 */
export async function createNetLogFile(
  label: string,
  options: { dir?: string; now?: Date } = {},
): Promise<string> {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(label)) {
    throw new Error(`NetLog 檔名標籤只允許英數、底線與連字號：${label}`);
  }
  const dir = options.dir ?? getNetLogDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(dir, `${label}-${stamp}.json`);
  const handle = await fs.open(filePath, 'wx', 0o600);
  await handle.close();
  return filePath;
}

/** 逐行餵入 NetLog 內容的增量解析器（可處理瀏覽器仍在寫入、尚未收尾的檔案） */
export class NetLogParser {
  private constants: NetLogConstants | null = null;
  private readonly requests = new Map<number, RequestState>();
  private typeIds: {
    requestAlive: number | undefined;
    startJob: number | undefined;
    readResponseHeaders: number | undefined;
    uploadInit: number | undefined;
  } = { requestAlive: undefined, startJob: undefined, readResponseHeaders: undefined, uploadInit: undefined };
  private phaseBegin: number | undefined;
  private phaseEnd: number | undefined;
  private netErrorNames = new Map<number, string>();
  private timeOffset = 0;

  feedLine(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) return;
    if (this.constants === null) {
      this.parseConstantsLine(line);
      return;
    }
    if (!line.startsWith('{')) return;
    let event: RawNetLogEvent;
    try {
      event = JSON.parse(line.endsWith(',') ? line.slice(0, -1) : line) as RawNetLogEvent;
    } catch {
      // 檔尾可能是瀏覽器寫到一半的行，略過
      return;
    }
    this.handleEvent(event);
  }

  results(): NetLogRequest[] {
    if (this.constants === null) {
      throw new Error('不是有效的 Chromium NetLog 檔案（缺少 constants 區段）');
    }
    const list: NetLogRequest[] = [];
    for (const state of this.requests.values()) {
      if (!state.hasStartJob) continue;
      const { hasStartJob: _ignored, ...request } = state;
      list.push(request);
    }
    return list;
  }

  private parseConstantsLine(line: string): void {
    if (!line.startsWith(NETLOG_FILE_PREFIX)) {
      throw new Error('不是有效的 Chromium NetLog 檔案（開頭必須為 constants 區段）');
    }
    const body = line.slice(NETLOG_FILE_PREFIX.length).replace(/,\s*$/, '');
    let constants: NetLogConstants;
    try {
      constants = JSON.parse(body) as NetLogConstants;
    } catch {
      throw new Error('NetLog constants 區段無法解析');
    }
    if (typeof constants.logEventTypes !== 'object' || typeof constants.logEventPhase !== 'object') {
      throw new Error('NetLog constants 區段缺少 logEventTypes 或 logEventPhase');
    }
    this.constants = constants;
    const types = constants.logEventTypes;
    this.typeIds = {
      requestAlive: types['REQUEST_ALIVE'],
      startJob: types['URL_REQUEST_START_JOB'],
      readResponseHeaders: types['HTTP_TRANSACTION_READ_RESPONSE_HEADERS'],
      uploadInit: types['UPLOAD_DATA_STREAM_INIT'],
    };
    this.phaseBegin = constants.logEventPhase['PHASE_BEGIN'];
    this.phaseEnd = constants.logEventPhase['PHASE_END'];
    for (const [name, code] of Object.entries(constants.netError ?? {})) {
      this.netErrorNames.set(code, name.startsWith('ERR_') ? name : `ERR_${name}`);
    }
    const offset = Number(constants.timeTickOffset);
    this.timeOffset = Number.isFinite(offset) ? offset : 0;
  }

  private handleEvent(event: RawNetLogEvent): void {
    const id = event.source?.id;
    if (typeof id !== 'number' || typeof event.type !== 'number') return;
    const params = event.params ?? {};
    const { requestAlive, startJob, readResponseHeaders, uploadInit } = this.typeIds;

    let state = this.requests.get(id);
    if (event.type === requestAlive && event.phase === this.phaseBegin && typeof params['url'] === 'string') {
      if (!state) {
        state = { sourceId: id, url: params['url'], pending: true, hasStartJob: false };
        this.requests.set(id, state);
      }
      const time = Number(event.time);
      if (Number.isFinite(time) && this.timeOffset > 0) {
        state.timestamp = new Date(this.timeOffset + time).toISOString();
      }
      return;
    }
    if (!state) return;

    if (event.type === startJob && event.phase === this.phaseBegin) {
      const url = typeof params['url'] === 'string' ? params['url'] : undefined;
      if (!state.hasStartJob) {
        state.hasStartJob = true;
        if (url) state.url = url;
        if (typeof params['method'] === 'string') state.method = params['method'];
        if (typeof params['initiator'] === 'string') state.initiator = params['initiator'];
      } else if (url && url !== state.url) {
        // 同一 source 再次 START_JOB 代表重新導向
        state.redirectedTo = url;
        delete state.status;
      }
      return;
    }

    if (event.type === readResponseHeaders) {
      const status = parseStatusFromHeaders(params['headers']);
      if (status !== undefined) state.status = status;
      return;
    }

    if (event.type === uploadInit && event.phase === this.phaseEnd && typeof params['total_size'] === 'number') {
      state.uploadBytes = params['total_size'];
      return;
    }

    const netError = params['net_error'];
    if (typeof netError === 'number' && netError < 0) {
      state.netError = this.netErrorNames.get(netError) ?? `net_error ${netError}`;
    }
    if (event.type === requestAlive && event.phase === this.phaseEnd) {
      state.pending = false;
    }
  }
}

function parseStatusFromHeaders(headers: unknown): number | undefined {
  if (!Array.isArray(headers)) return undefined;
  for (const raw of headers) {
    if (typeof raw !== 'string') continue;
    const statusLine = /^HTTP\/[\d.]+\s+(\d{3})\b/.exec(raw);
    if (statusLine) return Number(statusLine[1]);
    const pseudo = /^:status:\s*(\d{3})\b/.exec(raw);
    if (pseudo) return Number(pseudo[1]);
  }
  return undefined;
}

/** 解析整份 NetLog 文字內容 */
export function parseNetLogText(text: string): NetLogRequest[] {
  const parser = new NetLogParser();
  for (const line of text.split('\n')) parser.feedLine(line);
  return parser.results();
}

/** 串流讀取 NetLog 檔案（避免大檔一次載入記憶體） */
export async function readNetLogFile(filePath: string): Promise<NetLogRequest[]> {
  const parser = new NetLogParser();
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) parser.feedLine(line);
  } finally {
    rl.close();
    stream.destroy();
  }
  return parser.results();
}

/** 依 URL 子字串或 /regex/ 篩選（比對原始 URL 與重新導向後的 URL） */
export function filterNetLogRequests(requests: NetLogRequest[], pattern?: string): NetLogRequest[] {
  if (!pattern) return requests;
  return requests.filter(
    (req) =>
      matchesUrlPattern(req.url, pattern) ||
      (req.redirectedTo !== undefined && matchesUrlPattern(req.redirectedTo, pattern)),
  );
}

/**
 * 解析使用者指定的 NetLog 檔案或目錄：真實路徑必須位於 NetLog 目錄內（防止借此讀取任意檔案），
 * 目錄則取其中的 .json 檔（pp test 每個 worker 各一個檔案）。
 */
export async function resolveNetLogTargets(
  inputPath: string,
  options: { dir?: string } = {},
): Promise<string[]> {
  const baseDir = options.dir ?? getNetLogDir();
  let realBase: string;
  try {
    realBase = await fs.realpath(baseDir);
  } catch {
    throw new Error(`NetLog 目錄不存在：${baseDir}（請先以 --netlog 啟動）`);
  }
  let realTarget: string;
  try {
    realTarget = await fs.realpath(path.resolve(inputPath));
  } catch {
    throw new Error(`找不到 NetLog 檔案或目錄：${inputPath}`);
  }
  const rel = path.relative(realBase, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`安全護欄只允許讀取 NetLog 目錄（${baseDir}）內的檔案：${inputPath}`);
  }
  const stat = await fs.stat(realTarget);
  if (stat.isFile()) return [realTarget];
  if (!stat.isDirectory()) {
    throw new Error(`不是檔案或目錄：${inputPath}`);
  }
  const names = (await fs.readdir(realTarget)).filter((name) => name.endsWith('.json')).sort();
  if (names.length === 0) {
    throw new Error(`目錄內沒有 NetLog 檔案：${inputPath}`);
  }
  return names.map((name) => path.join(realTarget, name));
}

/** 讀取多個 NetLog 檔案並依時間排序合併（無時間者排最後，維持原順序） */
export async function readNetLogFiles(files: string[]): Promise<NetLogRequest[]> {
  const all: NetLogRequest[] = [];
  for (const file of files) {
    all.push(...(await readNetLogFile(file)));
  }
  if (files.length <= 1) return all;
  return all
    .map((req, index) => ({ req, index }))
    .sort((a, b) => {
      const ta = a.req.timestamp ?? '￿';
      const tb = b.req.timestamp ?? '￿';
      return ta === tb ? a.index - b.index : ta < tb ? -1 : 1;
    })
    .map(({ req }) => req);
}

/** pp test 傳給 Playwright worker 的 NetLog 輸出目錄環境變數 */
export const TEST_NETLOG_DIR_ENV_VAR = 'PLAYPILOT_TEST_NETLOG_DIR';

/**
 * 驗證 pp test 的 NetLog 輸出目錄：只接受 NetLog 目錄底下的子目錄，
 * 避免環境變數被用來把 NetLog 寫到任意位置。未設定時回傳 undefined。
 */
export function resolveTestNetLogDir(raw: string | undefined, baseDir: string = getNetLogDir()): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const resolved = path.resolve(raw);
  const rel = path.relative(path.resolve(baseDir), resolved);
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${TEST_NETLOG_DIR_ENV_VAR} 必須位於 NetLog 目錄（${baseDir}）之下：${raw}`);
  }
  return resolved;
}

/** 為一次 pp test 執行建立 NetLog 子目錄（權限 0700），回傳路徑 */
export async function createTestNetLogDir(options: { dir?: string; now?: Date } = {}): Promise<string> {
  const baseDir = options.dir ?? getNetLogDir();
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const dir = path.join(baseDir, `test-${stamp}`);
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  await fs.chmod(baseDir, 0o700);
  await fs.mkdir(dir, { mode: 0o700 });
  return dir;
}
