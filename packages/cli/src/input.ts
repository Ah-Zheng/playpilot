export const SAFE_FILL_ENV_PREFIX = 'PLAYPILOT_INPUT_';
export const MAX_STDIN_FILL_BYTES = 1024 * 1024;

const SAFE_FILL_ENV_PATTERN = /^PLAYPILOT_INPUT_[A-Za-z0-9_]+$/;

export async function readBoundedStreamText(
  stream: AsyncIterable<Buffer | string>,
  maxBytes: number = MAX_STDIN_FILL_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`--stdin 輸入內容超過上限（${maxBytes} bytes）`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

export async function resolveFillInputValue(
  directValue: string | undefined,
  opts: { fromEnv?: string; stdin: boolean },
  deps: { env?: NodeJS.ProcessEnv; stdin?: AsyncIterable<Buffer | string>; maxBytes?: number } = {},
): Promise<string> {
  const sources =
    (directValue !== undefined ? 1 : 0) + (opts.fromEnv !== undefined ? 1 : 0) + (opts.stdin ? 1 : 0);
  if (sources === 0) {
    throw new Error(
      `請提供要填入的 <value>，或使用 --from-env <${SAFE_FILL_ENV_PREFIX}*> / --stdin 安全讀入`,
    );
  }
  if (sources > 1) {
    throw new Error('<value>、--from-env 與 --stdin 只能擇一使用');
  }
  if (opts.fromEnv !== undefined) {
    if (!SAFE_FILL_ENV_PATTERN.test(opts.fromEnv)) {
      throw new Error(
        `基於安全考量，--from-env 僅允許讀取以 "${SAFE_FILL_ENV_PREFIX}" 開頭的環境變數（收到：${opts.fromEnv}）`,
      );
    }
    const envMap = deps.env ?? process.env;
    const envVal = envMap[opts.fromEnv];
    if (envVal === undefined) {
      throw new Error(`環境變數 "${opts.fromEnv}" 未設定`);
    }
    return envVal;
  }
  if (opts.stdin) {
    return readBoundedStreamText(deps.stdin ?? process.stdin, deps.maxBytes);
  }
  return directValue!;
}
