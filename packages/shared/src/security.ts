import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { getStateDir } from './paths.js';

export const ALLOWED_ORIGINS_ENV_VAR = 'PLAYPILOT_ALLOWED_ORIGINS';
export const UPLOAD_ROOTS_ENV_VAR = 'PLAYPILOT_UPLOAD_ROOTS';
export const ALLOWED_TEST_ROOTS_ENV_VAR = 'PLAYPILOT_ALLOWED_TEST_ROOTS';
export const DISABLE_EVAL_ENV_VAR = 'PLAYPILOT_DISABLE_EVAL';

export interface SecurityPolicy {
  /** 允許存取的網域或 origin 清單（單層時為該層規則；多層時請搭配傳入整個 SecurityPolicy 以套用交集） */
  allowedOrigins: string[];
  /** 多層網域白名單（每層非空清單皆須命中，實現單調收緊交集） */
  originLayers?: string[][];
  /** 允許 upload 的根目錄清單 */
  uploadRoots: string[];
  /** 多層上傳允許根目錄（每層皆須包含目標路徑） */
  uploadRootLayers?: string[][];
  /** 允許 pp test 執行的測試根目錄清單 */
  allowedTestRoots?: string[];
  /** 多層測試允許根目錄（每層皆須包含測試目標） */
  testRootLayers?: string[][];
  /** 是否停用 playpilot eval 指令（任一層為 true 即鎖定停用） */
  disableEval: boolean;
  /** 主要 policy 來源路徑（供 doctor 顯示） */
  policyPath: string | null;
  /** 所有已載入的政策檔案路徑（依優先順序排列） */
  policyPaths?: string[];
}

export interface LoadSecurityPolicyOptions {
  stateDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  managedPolicyPath?: string;
}

export interface PathGuardOptions {
  homeDir?: string;
  stateDir?: string;
}

const SUBRESOURCE_SAFE_SCHEMES = new Set(['about:', 'data:', 'blob:']);
const SCREENSHOT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const MAX_SYMLINK_HOPS = 16;

const SENSITIVE_HOME_REL_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.claude',
  '.gemini',
  '.config',
  '.azure',
  '.docker',
  '.terraform.d',
  '.m2',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Firefox',
];

const SENSITIVE_SYSTEM_PREFIXES = ['/etc', '/private/etc', '/var/root', '/private/var/root'];
const SENSITIVE_WRITE_SYSTEM_PREFIXES = [
  ...SENSITIVE_SYSTEM_PREFIXES,
  '/System',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
];

const PROTECTED_STATE_SUBDIRS = ['auth', 'perf', 'test-results', 'netlog'];
const PROTECTED_STATE_FILES = new Set([
  'policy.json',
  'daemon.sock',
  'daemon.pid',
  'daemon.lock',
  'daemon-error.log',
]);

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env$/i,
  /^\.env\.(?!example$|sample$|template$).+/i,
  /\.(?:pem|key|pfx|p12|kdbx|jks|keystore)$/i,
  /\.tfstate(?:\.backup)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /^\.(?:npmrc|netrc|pypirc|git-credentials)$/i,
  /^(?:credentials\.json|application_default_credentials\.json|kubeconfig)$/i,
];

export function getManagedPolicyPath(platform: NodeJS.Platform = os.platform()): string {
  if (platform === 'darwin') {
    return '/Library/Application Support/PlayPilot/policy.json';
  }
  if (platform === 'win32') {
    return 'C:\\Program Files\\PlayPilot\\policy.json';
  }
  return '/etc/playpilot/policy.json';
}

export function getPolicyPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, 'policy.json');
}

export function formatPolicyLayers(layers: string[][] | undefined, fallback: string[] = []): string {
  const effective = layers && layers.length > 0 ? layers : fallback.length > 0 ? [fallback] : [];
  if (effective.length === 0) return '';
  if (effective.length === 1) return effective[0]!.join(', ');
  return effective.map((layer) => `(${layer.join(' | ')})`).join(' ∩ ');
}

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseBooleanEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

interface PolicyLayer {
  sourcePath?: string;
  allowedOrigins: string[];
  uploadRoots: string[];
  allowedTestRoots: string[];
  disableEval: boolean;
}

async function readPolicyFileLayer(policyFile: string, homeDir: string): Promise<PolicyLayer | null> {
  let raw: string;
  try {
    raw = await fs.readFile(policyFile, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`安全政策檔 ${policyFile} 根節點必須為 JSON 物件`);
  }

  const resolveRoots = (key: string): string[] =>
    readStringArray(parsed[key]).map((p) => path.resolve(expandHome(p, homeDir)));

  return {
    sourcePath: policyFile,
    allowedOrigins: readStringArray(parsed['allowedOrigins']),
    uploadRoots: resolveRoots('uploadRoots'),
    allowedTestRoots: resolveRoots('allowedTestRoots'),
    disableEval: parsed['disableEval'] === true,
  };
}

/**
 * 將多層網域規則收斂為單一平面陣列（供只讀取 allowedOrigins 陣列的呼叫端相容使用）：
 * 保留第一層中亦能滿足其餘各層或完全相同的規則，不混入顯示用括號語法。
 */
function intersectOriginRulesForFlatView(layers: string[][]): string[] {
  if (layers.length === 0) return [];
  if (layers.length === 1) return [...layers[0]!];
  const rest = layers.slice(1);
  return layers[0]!.filter((candidate) =>
    rest.every((layer) => layer.some((other) => other.toLowerCase() === candidate.toLowerCase())),
  );
}

function intersectRootPathsForFlatView(layers: string[][]): string[] {
  if (layers.length === 0) return [];
  if (layers.length === 1) return [...layers[0]!];
  // 對每一組路徑組合取較深的子目錄（若互不包含則無交集）
  let current = [...layers[0]!];
  for (let i = 1; i < layers.length; i += 1) {
    const nextLayer = layers[i]!;
    const narrowed: string[] = [];
    for (const a of current) {
      for (const b of nextLayer) {
        if (isPathInside(a, b)) narrowed.push(a);
        else if (isPathInside(b, a)) narrowed.push(b);
      }
    }
    current = Array.from(new Set(narrowed));
  }
  return current;
}

/**
 * 依序載入安全政策（系統受管 -> ~/.playpilot/policy.json -> stateDir/policy.json -> 環境變數）。
 * 採單調收緊語意：任何一層設定的非空限制皆須同時滿足，防止下層環境變數或 PLAYPILOT_HOME 放寬政策。
 */
export async function loadSecurityPolicy(options: LoadSecurityPolicyOptions = {}): Promise<SecurityPolicy> {
  const stateDir = options.stateDir ?? getStateDir();
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const managedFile = options.managedPolicyPath ?? getManagedPolicyPath();
  const homePolicyFile = getPolicyPath(path.join(homeDir, '.playpilot'));
  const statePolicyFile = getPolicyPath(stateDir);

  const candidateFiles = Array.from(
    new Set([managedFile, homePolicyFile, statePolicyFile].map((f) => path.resolve(f))),
  );

  const originLayers: string[][] = [];
  const uploadRootLayers: string[][] = [];
  const testRootLayers: string[][] = [];
  const policyPaths: string[] = [];
  let disableEval = false;

  const applyLayer = (layer: PolicyLayer): void => {
    if (layer.sourcePath) policyPaths.push(layer.sourcePath);
    if (layer.allowedOrigins.length > 0) originLayers.push(layer.allowedOrigins);
    if (layer.uploadRoots.length > 0) uploadRootLayers.push(layer.uploadRoots);
    if (layer.allowedTestRoots.length > 0) testRootLayers.push(layer.allowedTestRoots);
    if (layer.disableEval) disableEval = true;
  };

  for (const file of candidateFiles) {
    const fileLayer = await readPolicyFileLayer(file, homeDir);
    if (fileLayer) applyLayer(fileLayer);
  }

  applyLayer({
    allowedOrigins: parseList(env[ALLOWED_ORIGINS_ENV_VAR]),
    uploadRoots: parseList(env[UPLOAD_ROOTS_ENV_VAR]).map((p) => path.resolve(expandHome(p, homeDir))),
    allowedTestRoots: parseList(env[ALLOWED_TEST_ROOTS_ENV_VAR]).map((p) => path.resolve(expandHome(p, homeDir))),
    disableEval: parseBooleanEnv(env[DISABLE_EVAL_ENV_VAR]) === true,
  });

  return {
    allowedOrigins: intersectOriginRulesForFlatView(originLayers),
    originLayers,
    uploadRoots: intersectRootPathsForFlatView(uploadRootLayers),
    uploadRootLayers,
    allowedTestRoots: intersectRootPathsForFlatView(testRootLayers),
    testRootLayers,
    disableEval,
    policyPath: policyPaths[0] ?? null,
    policyPaths,
  };
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function getEffectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return '443';
  if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') return '80';
  return '';
}

/**
 * 檢查單一規則是否符合目標 URL：
 * - 完整 origin（含 ://）：嚴格比對 protocol + hostname + effective port
 * - 萬用子網域（*.example.com）：比對子網域（不含裸網域與假前綴）
 * - 純主機名（localhost / 127.0.0.1 / example.com）：比對 hostname（不限 protocol/port）
 */
export function matchesOriginRule(target: URL, rawRule: string): boolean {
  const rule = rawRule.trim();
  if (!rule) return false;

  if (rule.includes('://')) {
    try {
      const parsedRule = new URL(rule);
      if (parsedRule.protocol !== target.protocol) return false;
      if (normalizeHost(parsedRule.hostname) !== normalizeHost(target.hostname)) return false;
      return getEffectivePort(parsedRule) === getEffectivePort(target);
    } catch {
      return false;
    }
  }

  const targetHost = normalizeHost(target.hostname);
  const lowerRule = rule.toLowerCase();

  if (lowerRule.startsWith('*.')) {
    const suffix = lowerRule.slice(1); // ".example.com"
    return targetHost.length > suffix.length && targetHost.endsWith(suffix);
  }

  const colonIdx = lowerRule.lastIndexOf(':');
  if (colonIdx > 0 && !lowerRule.startsWith('[') && /^\d+$/.test(lowerRule.slice(colonIdx + 1))) {
    const ruleHost = normalizeHost(lowerRule.slice(0, colonIdx));
    const rulePort = lowerRule.slice(colonIdx + 1);
    return targetHost === ruleHost && getEffectivePort(target) === rulePort;
  }

  return targetHost === normalizeHost(lowerRule);
}

export type OriginPolicyInput = string[] | Pick<SecurityPolicy, 'allowedOrigins' | 'originLayers'>;

export function hasActiveOriginPolicy(input: OriginPolicyInput): boolean {
  return extractOriginLayers(input).length > 0;
}

function extractOriginLayers(input: OriginPolicyInput): string[][] {
  if (Array.isArray(input)) {
    return input.length > 0 ? [input] : [];
  }
  if (input.originLayers !== undefined) {
    return input.originLayers;
  }
  return input.allowedOrigins.length > 0 ? [input.allowedOrigins] : [];
}

function isNetworkHttpOrWsScheme(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:' || protocol === 'ws:' || protocol === 'wss:';
}

/**
 * 檢查子資源或網路請求 URL 是否允許：
 * - 永遠封鎖 file:、javascript: 等非網頁安全協定（即使未設定 allowedOrigins）
 * - 允許 about:/data:/blob: 供頁面內嵌資源運作
 * - 對 http(s)/ws(s) 驗證所有生效中的白名單層（每層皆須至少命中一條規則）
 */
export function isUrlAllowed(rawUrl: string, policyOrOrigins: OriginPolicyInput): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (SUBRESOURCE_SAFE_SCHEMES.has(parsed.protocol)) {
    return true;
  }

  if (!isNetworkHttpOrWsScheme(parsed.protocol)) {
    return false;
  }

  const layers = extractOriginLayers(policyOrOrigins);
  if (layers.length === 0) return true;

  return layers.every((layer) => layer.some((rule) => matchesOriginRule(parsed, rule)));
}

export function assertUrlAllowed(
  rawUrl: string,
  policy: Pick<SecurityPolicy, 'allowedOrigins' | 'originLayers'>,
): void {
  if (!isUrlAllowed(rawUrl, policy)) {
    const summary = formatPolicyLayers(policy.originLayers, policy.allowedOrigins);
    const allowedText = summary ? `（僅允許：${summary}）` : '';
    throw new Error(
      `安全政策已封鎖目標網址 "${rawUrl}"${allowedText}。如需放行，請確認協定合法並更新 ~/.playpilot/policy.json。`,
    );
  }
}

export function isNavigationUrlAllowed(
  rawUrl: string,
  policy: Pick<SecurityPolicy, 'allowedOrigins' | 'originLayers' | 'disableEval'>,
): boolean {
  try {
    assertNavigationUrlAllowed(rawUrl, policy);
    return true;
  } catch {
    return false;
  }
}

/**
 * 檢查文件導覽（如 playpilot open、baseUrl、iframe/link 導覽）目標網址：
 * - 永遠拒絕 file:、javascript: 等本機或腳本協定
 * - 若已啟用網域白名單或 disableEval，禁止以 data:/blob: 導覽繞過政策
 */
export function assertNavigationUrlAllowed(
  rawUrl: string,
  policy: Pick<SecurityPolicy, 'allowedOrigins' | 'originLayers' | 'disableEval'>,
): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`無效的網址 "${rawUrl}"`);
  }

  if (parsed.protocol === 'about:') {
    if (parsed.href !== 'about:blank') {
      throw new Error(`不允許的網址協定或內部頁面 "${rawUrl}"`);
    }
    return;
  }

  const layers = extractOriginLayers(policy);
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    if (policy.disableEval || layers.length > 0) {
      throw new Error(`安全政策已禁止開啟 data:/blob: 網址（防止繞過網域白名單或 disableEval）`);
    }
    return;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不允許的網址協定 "${parsed.protocol}"（只允許 http: 與 https:）`);
  }

  assertUrlAllowed(rawUrl, policy);
}

function attachFrameRedirectGuard(page: Page, policy: SecurityPolicy): void {
  page.on('framenavigated', (frame) => {
    const currentUrl = frame.url();
    if (!currentUrl || currentUrl === 'about:blank') return;
    if (!isNavigationUrlAllowed(currentUrl, policy)) {
      if (frame === page.mainFrame()) {
        void page.goto('about:blank').catch(() => {});
      }
    }
  });
}

/**
 * 在 BrowserContext 掛載統一網路安全護欄：
 * - 未設定網域白名單且未停用 eval 時，僅精準攔截危險協定（file:/javascript:），讓一般 HTTP(S) 零 CDP 攔截開銷（避免影響 pp perf 量測）
 * - 啟用網域白名單或 disableEval 時，區分導覽與子資源請求，同步攔截 WebSocket 與 HTTP 3xx 越界轉址
 */
export async function installContextSecurityGuards(
  context: BrowserContext,
  policy: SecurityPolicy,
): Promise<void> {
  const hasOriginGuard = hasActiveOriginPolicy(policy);
  if (!hasOriginGuard && !policy.disableEval) {
    await context.route(/^(?:file|javascript|vbscript):/i, async (route) => {
      await route.abort('blockedbyclient');
    });
    return;
  }

  await context.route('**/*', async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    const allowed = req.isNavigationRequest()
      ? isNavigationUrlAllowed(reqUrl, policy)
      : isUrlAllowed(reqUrl, policy);
    if (!allowed) {
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  });

  if (hasOriginGuard) {
    await context.routeWebSocket('**/*', (ws) => {
      if (!isUrlAllowed(ws.url(), policy)) {
        void ws.close({ code: 1008, reason: 'Blocked by PlayPilot security policy' });
        return;
      }
      ws.connectToServer();
    });

    for (const existingPage of context.pages()) {
      attachFrameRedirectGuard(existingPage, policy);
    }
    context.on('page', (newPage) => {
      attachFrameRedirectGuard(newPage, policy);
    });
  }
}

function isPathInside(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 解析真實路徑：
 * - 若路徑或任一祖先節點為懸空符號連結（Dangling Symlink），以 lstat + readlink 遞迴展開真實指向目標
 * - 若純粹尚未建立，向上尋找最近存在的祖先目錄做 fs.realpath，確保正確展開 macOS /var -> /private/var 等連結
 */
export async function resolveSafeRealPath(filePath: string, depth = 0): Promise<string> {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error(`符號連結層數超過安全上限（${MAX_SYMLINK_HOPS}）：${filePath}`);
  }

  const initial = path.resolve(filePath);
  try {
    return await fs.realpath(initial);
  } catch {
    // 目標不存在或含懸空 symlink，往下逐層解析
  }

  let current = initial;
  const tail: string[] = [];

  while (true) {
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        const linkTarget = await fs.readlink(current);
        const resolvedLink = path.resolve(path.dirname(current), linkTarget);
        const rebuilt = tail.length > 0 ? path.join(resolvedLink, ...[...tail].reverse()) : resolvedLink;
        return resolveSafeRealPath(rebuilt, depth + 1);
      }
      const realBase = await fs.realpath(current);
      return tail.length > 0 ? path.join(realBase, ...[...tail].reverse()) : realBase;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return initial;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function assertNotInSensitiveDirs(
  realTarget: string,
  rawLabel: string,
  mode: 'upload' | 'write',
  options: { homeDir: string; stateDir: string; systemPrefixes: string[] },
): Promise<void> {
  const actionVerb = mode === 'upload' ? '上傳' : '寫入';
  const realHome = await resolveSafeRealPath(options.homeDir);
  const defaultStateDir = await resolveSafeRealPath(path.join(options.homeDir, '.playpilot'));
  const currentStateDir = await resolveSafeRealPath(options.stateDir);

  for (const dir of Array.from(new Set([defaultStateDir, currentStateDir]))) {
    if (!isPathInside(realTarget, dir)) continue;

    if (mode === 'write') {
      const allowedScreenshotsDir = path.join(dir, 'screenshots');
      const insideShots = isPathInside(realTarget, allowedScreenshotsDir) && realTarget !== allowedScreenshotsDir;
      if (!insideShots) {
        throw new Error(`安全護欄拒絕寫入 PlayPilot 狀態與登入態目錄內的檔案：${rawLabel}`);
      }
      continue;
    }

    const relToState = path.relative(dir, realTarget);
    if (PROTECTED_STATE_FILES.has(relToState)) {
      throw new Error(`安全護欄拒絕上傳 PlayPilot 設定與控制檔案：${rawLabel}`);
    }
    for (const sub of PROTECTED_STATE_SUBDIRS) {
      if (isPathInside(realTarget, path.join(dir, sub))) {
        throw new Error(`安全護欄拒絕上傳 PlayPilot 敏感目錄（${sub}）內的檔案：${rawLabel}`);
      }
    }
  }

  for (const relPath of SENSITIVE_HOME_REL_PATHS) {
    const blockedDir = await resolveSafeRealPath(path.join(realHome, relPath));
    if (isPathInside(realTarget, blockedDir)) {
      throw new Error(`安全護欄拒絕${actionVerb}敏感目錄（~/${relPath}）內的檔案：${rawLabel}`);
    }
  }

  for (const sysPrefix of options.systemPrefixes) {
    const resolvedPrefix = await resolveSafeRealPath(sysPrefix);
    if (isPathInside(realTarget, sysPrefix) || isPathInside(realTarget, resolvedPrefix)) {
      throw new Error(`安全護欄拒絕${actionVerb}系統設定目錄（${sysPrefix}）內的檔案：${rawLabel}`);
    }
  }
}

function extractRootLayers(
  flatRoots: string[] | undefined,
  layers: string[][] | undefined,
): string[][] {
  if (layers !== undefined) return layers;
  return flatRoots && flatRoots.length > 0 ? [flatRoots] : [];
}

/**
 * 檢查欲上傳的本機檔案是否安全：
 * 1. 永遠阻擋敏感目錄（~/.ssh、~/.config、瀏覽器 Cookie 目錄、~/.playpilot 等）與敏感檔名
 * 2. 若政策設定了 uploadRoots（支援多層交集），檔案真實路徑必須同時位於每一層允許目錄內
 */
export async function assertUploadPathAllowed(
  filePath: string,
  policy: Pick<SecurityPolicy, 'uploadRoots' | 'uploadRootLayers'>,
  options: PathGuardOptions = {},
): Promise<string> {
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const realTarget = await resolveSafeRealPath(filePath);

  await assertNotInSensitiveDirs(realTarget, filePath, 'upload', {
    homeDir,
    stateDir,
    systemPrefixes: SENSITIVE_SYSTEM_PREFIXES,
  });

  const baseName = path.basename(realTarget);
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    throw new Error(`安全護欄拒絕上傳疑似機密檔案（${baseName}）：${filePath}`);
  }

  const layers = extractRootLayers(policy.uploadRoots, policy.uploadRootLayers);
  for (const layer of layers) {
    const resolvedRoots = await Promise.all(layer.map((root) => resolveSafeRealPath(root)));
    if (!resolvedRoots.some((root) => isPathInside(realTarget, root))) {
      const summary = formatPolicyLayers(policy.uploadRootLayers, policy.uploadRoots);
      throw new Error(`安全政策拒絕上傳允許目錄之外的檔案：${filePath}（僅允許：${summary}）`);
    }
  }

  return realTarget;
}

/**
 * 檢查截圖自訂輸出路徑是否安全：
 * - 必須為圖片副檔名（.png / .jpg / .jpeg），防止覆寫腳本或設定檔
 * - 拒絕直接覆寫符號連結，並禁止寫入敏感目錄與 ~/.playpilot 非 screenshots 區域
 */
export async function assertScreenshotOutputAllowed(
  filePath: string,
  options: PathGuardOptions = {},
): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (!SCREENSHOT_EXTENSIONS.has(ext)) {
    throw new Error(
      `截圖輸出路徑副檔名必須為 .png、.jpg 或 .jpeg（收到：${ext || '無副檔名'}）`,
    );
  }

  const resolvedInput = path.resolve(filePath);
  try {
    const stat = await fs.lstat(resolvedInput);
    if (stat.isSymbolicLink()) {
      throw new Error(`安全護欄拒絕將截圖寫入符號連結路徑：${filePath}`);
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
      throw err;
    }
  }

  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const realTarget = await resolveSafeRealPath(resolvedInput);
  const realExt = path.extname(realTarget).toLowerCase();
  if (!SCREENSHOT_EXTENSIONS.has(realExt)) {
    throw new Error(`截圖真實目標路徑副檔名必須為 .png、.jpg 或 .jpeg：${filePath}`);
  }

  await assertNotInSensitiveDirs(realTarget, filePath, 'write', {
    homeDir,
    stateDir,
    systemPrefixes: SENSITIVE_WRITE_SYSTEM_PREFIXES,
  });

  return realTarget;
}

/**
 * 檢查目錄寫入目標（如 pp test init）是否位於敏感目錄或 PlayPilot 內部狀態目錄。
 */
export async function assertSafeTargetDir(
  dirPath: string,
  options: PathGuardOptions = {},
): Promise<string> {
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const realTarget = await resolveSafeRealPath(dirPath);

  await assertNotInSensitiveDirs(realTarget, dirPath, 'write', {
    homeDir,
    stateDir,
    systemPrefixes: SENSITIVE_WRITE_SYSTEM_PREFIXES,
  });

  return realTarget;
}

/**
 * 檢查 pp test 欲執行的測試檔案或目錄是否符合安全政策 allowedTestRoots。
 */
export async function assertTestTargetAllowed(
  targetPath: string,
  policy: Pick<SecurityPolicy, 'allowedTestRoots' | 'testRootLayers'>,
): Promise<string> {
  const realTarget = await resolveSafeRealPath(targetPath);
  const layers = extractRootLayers(policy.allowedTestRoots, policy.testRootLayers);

  for (const layer of layers) {
    const resolvedRoots = await Promise.all(layer.map((root) => resolveSafeRealPath(root)));
    if (!resolvedRoots.some((root) => isPathInside(realTarget, root))) {
      const summary = formatPolicyLayers(policy.testRootLayers, policy.allowedTestRoots);
      throw new Error(`安全政策拒絕執行允許目錄之外的測試腳本：${targetPath}（僅允許：${summary}）`);
    }
  }

  return realTarget;
}
