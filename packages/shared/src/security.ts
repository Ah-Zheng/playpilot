import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getAuthDir, getStateDir } from './paths.js';

export const ALLOWED_ORIGINS_ENV_VAR = 'PLAYPILOT_ALLOWED_ORIGINS';
export const UPLOAD_ROOTS_ENV_VAR = 'PLAYPILOT_UPLOAD_ROOTS';
export const DISABLE_EVAL_ENV_VAR = 'PLAYPILOT_DISABLE_EVAL';

export interface SecurityPolicy {
  /** 允許存取的網域或 origin 清單；空陣列代表不限制 */
  allowedOrigins: string[];
  /** 允許 upload 的根目錄清單；空陣列代表不限目錄（但仍套用敏感路徑黑名單） */
  uploadRoots: string[];
  /** 是否停用 playpilot eval 指令 */
  disableEval: boolean;
  /** policy 來源（用於 doctor 顯示） */
  policyPath: string | null;
}

const ALWAYS_ALLOWED_SCHEMES = new Set(['about:', 'data:', 'blob:']);

const SENSITIVE_HOME_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.claude',
  '.gemini',
];

const SENSITIVE_SYSTEM_PREFIXES = ['/etc', '/private/etc'];

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env$/i,
  /^\.env\.(?!example$|sample$|template$).+/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^credentials\.json$/i,
];

export function getPolicyPath(stateDir: string = getStateDir()): string {
  return path.join(stateDir, 'policy.json');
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

/**
 * 載入安全政策（先讀 ~/.playpilot/policy.json，再以環境變數覆蓋）。
 */
export async function loadSecurityPolicy(options: {
  stateDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<SecurityPolicy> {
  const stateDir = options.stateDir ?? getStateDir();
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const policyFile = getPolicyPath(stateDir);

  let allowedOrigins: string[] = [];
  let uploadRoots: string[] = [];
  let disableEval = false;
  let policyPath: string | null = null;

  try {
    const raw = await fs.readFile(policyFile, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error(`安全政策檔 ${policyFile} 根節點必須為 JSON 物件`);
    }
    policyPath = policyFile;
    allowedOrigins = readStringArray(parsed['allowedOrigins']);
    uploadRoots = readStringArray(parsed['uploadRoots']).map((p) => path.resolve(expandHome(p, homeDir)));
    if (typeof parsed['disableEval'] === 'boolean') {
      disableEval = parsed['disableEval'];
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  const envOrigins = parseList(env[ALLOWED_ORIGINS_ENV_VAR]);
  if (envOrigins.length > 0) {
    allowedOrigins = envOrigins;
  }

  const envUploadRoots = parseList(env[UPLOAD_ROOTS_ENV_VAR]);
  if (envUploadRoots.length > 0) {
    uploadRoots = envUploadRoots.map((p) => path.resolve(expandHome(p, homeDir)));
  }

  const envDisableEval = parseBooleanEnv(env[DISABLE_EVAL_ENV_VAR]);
  if (envDisableEval !== undefined) {
    disableEval = envDisableEval;
  }

  return {
    allowedOrigins,
    uploadRoots,
    disableEval,
    policyPath,
  };
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

/**
 * 檢查單一規則是否符合目標 URL：
 * - 完整 origin（含 ://）：比對 protocol + hostname + port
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
      if (parsedRule.port && parsedRule.port !== target.port) return false;
      return true;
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

  // 支援 host:port 寫法（非 IPv6）
  const colonIdx = lowerRule.lastIndexOf(':');
  if (colonIdx > 0 && !lowerRule.startsWith('[') && /^\d+$/.test(lowerRule.slice(colonIdx + 1))) {
    const ruleHost = normalizeHost(lowerRule.slice(0, colonIdx));
    const rulePort = lowerRule.slice(colonIdx + 1);
    const effectivePort = target.port || (target.protocol === 'https:' ? '443' : target.protocol === 'http:' ? '80' : '');
    return targetHost === ruleHost && effectivePort === rulePort;
  }

  return targetHost === normalizeHost(lowerRule);
}

export function isUrlAllowed(rawUrl: string, allowedOrigins: string[]): boolean {
  if (allowedOrigins.length === 0) return true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (ALWAYS_ALLOWED_SCHEMES.has(parsed.protocol)) {
    return true;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return false;
  }

  return allowedOrigins.some((rule) => matchesOriginRule(parsed, rule));
}

export function assertUrlAllowed(rawUrl: string, policy: Pick<SecurityPolicy, 'allowedOrigins'>): void {
  if (!isUrlAllowed(rawUrl, policy.allowedOrigins)) {
    throw new Error(
      `安全政策已封鎖目標網址 "${rawUrl}"（僅允許：${policy.allowedOrigins.join(', ')}）。如需放行，請更新 ~/.playpilot/policy.json 或 ${ALLOWED_ORIGINS_ENV_VAR}。`,
    );
  }
}

function isPathInside(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveSafeRealPath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 檢查欲上傳的本機檔案是否安全：
 * 1. 永遠阻擋敏感目錄（~/.ssh、~/.aws、~/.claude、~/.playpilot/auth、/etc 等）與敏感檔名（.env、*.pem、*.key 等）
 * 2. 若政策設定了 uploadRoots，檔案真實路徑（解析 symlink 後）必須位於允許目錄內
 */
export async function assertUploadPathAllowed(
  filePath: string,
  policy: Pick<SecurityPolicy, 'uploadRoots'>,
  options: { homeDir?: string; stateDir?: string } = {},
): Promise<string> {
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir = options.stateDir ?? getStateDir();
  const realTarget = await resolveSafeRealPath(filePath);
  const realHome = await resolveSafeRealPath(homeDir);
  const realAuthDir = await resolveSafeRealPath(getAuthDir());
  const customAuthDir = await resolveSafeRealPath(path.join(stateDir, 'auth'));

  for (const authDir of [realAuthDir, customAuthDir]) {
    if (isPathInside(realTarget, authDir)) {
      throw new Error(`安全護欄拒絕上傳 PlayPilot 登入態目錄內的檔案：${filePath}`);
    }
  }

  for (const dirName of SENSITIVE_HOME_DIRS) {
    const blockedDir = await resolveSafeRealPath(path.join(realHome, dirName));
    if (isPathInside(realTarget, blockedDir)) {
      throw new Error(`安全護欄拒絕上傳敏感目錄（~/${dirName}）內的檔案：${filePath}`);
    }
  }

  for (const sysPrefix of SENSITIVE_SYSTEM_PREFIXES) {
    if (isPathInside(realTarget, sysPrefix)) {
      throw new Error(`安全護欄拒絕上傳系統設定目錄（${sysPrefix}）內的檔案：${filePath}`);
    }
  }

  const baseName = path.basename(realTarget);
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName))) {
    throw new Error(`安全護欄拒絕上傳疑似機密檔案（${baseName}）：${filePath}`);
  }

  if (policy.uploadRoots.length > 0) {
    const resolvedRoots = await Promise.all(policy.uploadRoots.map((root) => resolveSafeRealPath(root)));
    const allowed = resolvedRoots.some((root) => isPathInside(realTarget, root));
    if (!allowed) {
      throw new Error(
        `安全政策拒絕上傳允許目錄之外的檔案：${filePath}（僅允許：${policy.uploadRoots.join(', ')}）`,
      );
    }
  }

  return realTarget;
}
