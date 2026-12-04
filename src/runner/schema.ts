import { parse as parseYaml } from 'yaml';
import {
  VIEWPORT_PRESETS,
  type AssertSpec,
  type InterceptConfig,
  type PopupInterceptMode,
  type ViewportData,
  type WaitUntilState,
} from '../protocol.js';

export type ClearTarget = 'console' | 'network' | 'events' | 'ga4' | 'navigations' | 'all';

export type TestStep =
  | { type: 'open'; url: string; waitUntil?: WaitUntilState }
  | { type: 'click'; target: string }
  | { type: 'fill'; target: string; value: string }
  | { type: 'select'; target: string; value: string; byLabel?: boolean }
  | { type: 'check'; target: string }
  | { type: 'uncheck'; target: string }
  | { type: 'hover'; target: string }
  | { type: 'upload'; target: string; files: string[] }
  | { type: 'press'; key: string }
  | { type: 'viewport'; width: number; height: number }
  | { type: 'wait'; target?: string; text?: string; ms?: number; timeoutMs?: number }
  | { type: 'watchQueues'; names: string[] }
  | { type: 'intercept'; navigation?: string; popup?: PopupInterceptMode }
  | { type: 'clear'; targets: ClearTarget[] }
  | { type: 'screenshot'; path?: string; fullPage?: boolean; mark?: boolean }
  | { type: 'assert'; specs: AssertSpec[] };

export interface TestScript {
  name: string;
  auth?: string;
  viewport?: ViewportData;
  watchQueues?: string[];
  intercept?: Partial<InterceptConfig>;
  steps: TestStep[];
}

export interface StepReport {
  index: number;
  type: TestStep['type'];
  label: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  details?: unknown;
}

export interface FailureEvidence {
  screenshotPath?: string;
  url?: string;
  title?: string;
  consoleErrors: { level: string; text: string }[];
  networkErrors: { method: string; url: string; status?: number; failureText?: string }[];
  recentEvents: { queue: string; eventName?: string; payload: unknown }[];
  recentGa4: { eventName: string; params: Record<string, string | number> }[];
  recentNavs: { kind: string; targetUrl: string; blocked: boolean }[];
}

export interface RunReport {
  name: string;
  ok: boolean;
  durationMs: number;
  passedSteps: number;
  totalSteps: number;
  steps: StepReport[];
  failedStep?: StepReport;
  evidence?: FailureEvidence;
}

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export function expandEnvVars(
  input: string,
  env: Record<string, string | undefined>,
): string {
  return input.replace(ENV_VAR_PATTERN, (_match, varName: string, defaultVal?: string) => {
    const value = env[varName];
    if (value !== undefined && value.length > 0) {
      return value;
    }
    if (defaultVal !== undefined) {
      return defaultVal;
    }
    throw new Error(
      `腳本參照的環境變數 "\${${varName}}" 尚未設定，請透過環境變數或 --var ${varName}=<值> 提供`,
    );
  });
}

function expandDeep(value: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof value === 'string') {
    return expandEnvVars(value, env);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandDeep(item, env));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandDeep(v, env);
    }
    return out;
  }
  return value;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parseViewportField(raw: unknown, context: string): ViewportData {
  if (typeof raw === 'string') {
    if (raw === 'mobile' || raw === 'tablet' || raw === 'desktop') {
      return VIEWPORT_PRESETS[raw];
    }
    if (/^\d+x\d+$/i.test(raw)) {
      const [w, h] = raw.toLowerCase().split('x');
      return { width: Number(w), height: Number(h) };
    }
    throw new Error(`${context} viewport 格式無效："${raw}"`);
  }
  if (isRecord(raw)) {
    const width = Number(raw['width']);
    const height = Number(raw['height']);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error(`${context} viewport 的 width 與 height 必須為正整數`);
    }
    return { width, height };
  }
  throw new Error(`${context} viewport 格式無效`);
}

function parseInterceptField(raw: unknown, context: string): Partial<InterceptConfig> {
  if (!isRecord(raw)) {
    throw new Error(`${context} intercept 必須為物件`);
  }
  const result: Partial<InterceptConfig> = {};
  if (raw['navigation'] !== undefined) {
    result.navigation = String(raw['navigation']);
  }
  if (raw['popup'] !== undefined) {
    const popup = String(raw['popup']);
    if (popup !== 'off' && popup !== 'block' && popup !== 'allow') {
      throw new Error(`${context} intercept.popup 只允許 off | block | allow`);
    }
    result.popup = popup;
  }
  return result;
}

function parseAssertObject(obj: Record<string, unknown>, context: string): AssertSpec[] {
  const specs: AssertSpec[] = [];
  for (const [key, val] of Object.entries(obj)) {
    switch (key) {
      case 'url':
        specs.push({ type: 'url', pattern: String(val) });
        break;
      case 'text':
        if (typeof val === 'string') {
          specs.push({ type: 'text', text: val });
        } else if (isRecord(val) && typeof val['text'] === 'string') {
          const spec: Extract<AssertSpec, { type: 'text' }> = { type: 'text', text: val['text'] };
          if (typeof val['target'] === 'string') spec.target = val['target'];
          specs.push(spec);
        } else {
          throw new Error(`${context} assert.text 格式無效`);
        }
        break;
      case 'visible':
        specs.push({ type: 'visible', target: String(val) });
        break;
      case 'hidden':
        specs.push({ type: 'hidden', target: String(val) });
        break;
      case 'value':
        if (!isRecord(val) || typeof val['target'] !== 'string' || val['expected'] === undefined) {
          throw new Error(`${context} assert.value 必須包含 target 與 expected`);
        }
        specs.push({ type: 'value', target: val['target'], expected: String(val['expected']) });
        break;
      case 'noErrors':
        if (val !== false) {
          specs.push({ type: 'noErrors' });
        }
        break;
      case 'events': {
        const items = Array.isArray(val) ? val : [val];
        for (const item of items) {
          if (!isRecord(item)) {
            throw new Error(`${context} assert.events 必須為物件`);
          }
          const spec: Extract<AssertSpec, { type: 'events' }> = { type: 'events' };
          if (typeof item['queue'] === 'string') spec.queue = item['queue'];
          if (typeof item['event'] === 'string') spec.event = item['event'];
          if (item['count'] !== undefined) spec.count = Number(item['count']);
          if (item['minCount'] !== undefined) spec.minCount = Number(item['minCount']);
          if (isRecord(item['match'])) spec.match = item['match'];
          specs.push(spec);
        }
        break;
      }
      case 'ga4': {
        const items = Array.isArray(val) ? val : [val];
        for (const item of items) {
          if (!isRecord(item) || typeof item['event'] !== 'string') {
            throw new Error(`${context} assert.ga4 必須包含 event 字串`);
          }
          const spec: Extract<AssertSpec, { type: 'ga4' }> = {
            type: 'ga4',
            event: item['event'],
          };
          if (item['count'] !== undefined) spec.count = Number(item['count']);
          if (item['minCount'] !== undefined) spec.minCount = Number(item['minCount']);
          if (isRecord(item['match'])) spec.match = item['match'];
          specs.push(spec);
        }
        break;
      }
      case 'interceptedUrl':
      case 'popupUrl': {
        const specType = key;
        if (typeof val === 'string') {
          specs.push({ type: specType, pattern: val });
        } else if (isRecord(val) && typeof val['pattern'] === 'string') {
          const spec: Extract<AssertSpec, { type: 'interceptedUrl' | 'popupUrl' }> = {
            type: specType,
            pattern: val['pattern'],
          };
          if (val['count'] !== undefined) spec.count = Number(val['count']);
          specs.push(spec);
        } else {
          throw new Error(`${context} assert.${key} 格式無效`);
        }
        break;
      }
      default:
        throw new Error(`${context} 不支援的斷言類型："${key}"`);
    }
  }
  if (specs.length === 0) {
    throw new Error(`${context} assert 區塊不可為空`);
  }
  return specs;
}

const VALID_CLEAR_TARGETS = new Set<ClearTarget>([
  'console',
  'network',
  'events',
  'ga4',
  'navigations',
  'all',
]);

function parseStep(raw: unknown, index: number): TestStep {
  const ctx = `第 ${index + 1} 步`;
  if (!isRecord(raw)) {
    throw new Error(`${ctx}必須為物件`);
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    throw new Error(`${ctx}只能包含單一動作鍵，目前為：${keys.join(', ') || '(空)'}`);
  }
  const key = keys[0]!;
  const val = raw[key];

  switch (key) {
    case 'open':
      if (typeof val === 'string') {
        return { type: 'open', url: val };
      }
      if (isRecord(val) && typeof val['url'] === 'string') {
        const step: Extract<TestStep, { type: 'open' }> = { type: 'open', url: val['url'] };
        if (
          val['waitUntil'] === 'load' ||
          val['waitUntil'] === 'domcontentloaded' ||
          val['waitUntil'] === 'networkidle'
        ) {
          step.waitUntil = val['waitUntil'];
        }
        return step;
      }
      throw new Error(`${ctx} open 必須為網址字串或 { url, waitUntil }`);

    case 'click':
      return { type: 'click', target: String(val) };

    case 'fill':
      if (!isRecord(val) || typeof val['target'] !== 'string' || val['value'] === undefined) {
        throw new Error(`${ctx} fill 必須包含 target 與 value`);
      }
      return { type: 'fill', target: val['target'], value: String(val['value']) };

    case 'select': {
      if (!isRecord(val) || typeof val['target'] !== 'string' || val['value'] === undefined) {
        throw new Error(`${ctx} select 必須包含 target 與 value`);
      }
      const step: Extract<TestStep, { type: 'select' }> = {
        type: 'select',
        target: val['target'],
        value: String(val['value']),
      };
      if (typeof val['byLabel'] === 'boolean') step.byLabel = val['byLabel'];
      return step;
    }

    case 'check':
      return { type: 'check', target: String(val) };

    case 'uncheck':
      return { type: 'uncheck', target: String(val) };

    case 'hover':
      return { type: 'hover', target: String(val) };

    case 'upload': {
      if (!isRecord(val) || typeof val['target'] !== 'string' || val['files'] === undefined) {
        throw new Error(`${ctx} upload 必須包含 target 與 files`);
      }
      const files = Array.isArray(val['files'])
        ? val['files'].map((f) => String(f))
        : [String(val['files'])];
      return { type: 'upload', target: val['target'], files };
    }

    case 'press':
      return { type: 'press', key: String(val) };

    case 'viewport': {
      const vp = parseViewportField(val, ctx);
      return { type: 'viewport', width: vp.width, height: vp.height };
    }

    case 'wait': {
      if (typeof val === 'number') {
        return { type: 'wait', ms: val };
      }
      if (typeof val === 'string') {
        if (/^\d+$/.test(val)) return { type: 'wait', ms: Number(val) };
        return { type: 'wait', target: val };
      }
      if (isRecord(val)) {
        const step: Extract<TestStep, { type: 'wait' }> = { type: 'wait' };
        if (typeof val['target'] === 'string') step.target = val['target'];
        if (typeof val['text'] === 'string') step.text = val['text'];
        if (val['ms'] !== undefined) step.ms = Number(val['ms']);
        if (val['timeoutMs'] !== undefined) step.timeoutMs = Number(val['timeoutMs']);
        return step;
      }
      throw new Error(`${ctx} wait 格式無效`);
    }

    case 'watchQueues': {
      const names = Array.isArray(val) ? val.map((n) => String(n)) : [String(val)];
      return { type: 'watchQueues', names };
    }

    case 'intercept': {
      const parsed = parseInterceptField(val, ctx);
      const step: Extract<TestStep, { type: 'intercept' }> = { type: 'intercept' };
      if (parsed.navigation !== undefined) step.navigation = parsed.navigation;
      if (parsed.popup !== undefined) step.popup = parsed.popup;
      return step;
    }

    case 'clear': {
      const rawTargets = Array.isArray(val) ? val.map((t) => String(t)) : [String(val)];
      const targets: ClearTarget[] = [];
      for (const t of rawTargets) {
        if (!VALID_CLEAR_TARGETS.has(t as ClearTarget)) {
          throw new Error(`${ctx} clear 不支援項目 "${t}"`);
        }
        targets.push(t as ClearTarget);
      }
      return { type: 'clear', targets };
    }

    case 'screenshot': {
      if (val === true) return { type: 'screenshot' };
      if (typeof val === 'string') return { type: 'screenshot', path: val };
      if (isRecord(val)) {
        const step: Extract<TestStep, { type: 'screenshot' }> = { type: 'screenshot' };
        if (typeof val['path'] === 'string') step.path = val['path'];
        if (typeof val['fullPage'] === 'boolean') step.fullPage = val['fullPage'];
        if (typeof val['mark'] === 'boolean') step.mark = val['mark'];
        return step;
      }
      throw new Error(`${ctx} screenshot 格式無效`);
    }

    case 'assert': {
      if (Array.isArray(val)) {
        const allSpecs: AssertSpec[] = [];
        for (const item of val) {
          if (!isRecord(item)) throw new Error(`${ctx} assert 陣列項目必須為物件`);
          allSpecs.push(...parseAssertObject(item, ctx));
        }
        return { type: 'assert', specs: allSpecs };
      }
      if (isRecord(val)) {
        return { type: 'assert', specs: parseAssertObject(val, ctx) };
      }
      throw new Error(`${ctx} assert 必須為物件或物件陣列`);
    }

    default:
      throw new Error(`${ctx} 不支援的動作："${key}"`);
  }
}

export function parseTestScript(
  yamlContent: string,
  env: Record<string, string | undefined> = process.env,
  fallbackName = 'unnamed-script',
): TestScript {
  const rawDoc: unknown = parseYaml(yamlContent);
  if (!isRecord(rawDoc)) {
    throw new Error('YAML 測試腳本頂層必須為物件');
  }
  const expanded = expandDeep(rawDoc, env) as Record<string, unknown>;

  if (!Array.isArray(expanded['steps']) || expanded['steps'].length === 0) {
    throw new Error('YAML 測試腳本必須包含非空的 steps 陣列');
  }

  const script: TestScript = {
    name: typeof expanded['name'] === 'string' ? expanded['name'] : fallbackName,
    steps: expanded['steps'].map((step, idx) => parseStep(step, idx)),
  };

  if (typeof expanded['auth'] === 'string' && expanded['auth'].trim().length > 0) {
    script.auth = expanded['auth'].trim();
  }
  if (expanded['viewport'] !== undefined) {
    script.viewport = parseViewportField(expanded['viewport'], '頂層');
  }
  if (expanded['watchQueues'] !== undefined) {
    const rawQueues = expanded['watchQueues'];
    script.watchQueues = Array.isArray(rawQueues)
      ? rawQueues.map((q) => String(q))
      : [String(rawQueues)];
  }
  if (expanded['intercept'] !== undefined) {
    script.intercept = parseInterceptField(expanded['intercept'], '頂層');
  }

  return script;
}
