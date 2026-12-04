import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';
import {
  getAuthDir,
  getAuthFilePath,
  getScreenshotsDir,
  shouldInterceptNavigation,
  validateQueueName,
  type ActionResultData,
  type AssertResult,
  type AssertSpec,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type NetworkEntry,
  type OpenData,
  type PopupInterceptMode,
  type QueueEventEntry,
  type ScreenshotData,
  type SnapshotData,
  type SnapshotOptions,
  type StatusData,
  type ViewportData,
  type WaitUntilState,
  type WatchQueueData,
} from '../protocol.js';
import { runAssertion } from './assert.js';
import { launchWithFallback, type BrowserPreference, type BrowserSource } from './browserResolve.js';
import { EventCollector, extractQueueEventName } from './collector.js';
import { HIDE_CURSOR_STYLE, trackPointer, withActionMarker, type ActionPoint, type PointerKind } from './cursor.js';
import { captureSnapshot, resolveLocator } from './snapshot.js';

interface QueuePushMessage {
  queue: string;
  url: string;
  payload: unknown;
}

function installQueueHookInPage(queueName: string): void {
  const win = window as unknown as Record<string, unknown>;
  const hooked = (win['__playpilotHookedQueues'] as Record<string, boolean> | undefined) ?? {};
  win['__playpilotHookedQueues'] = hooked;
  if (hooked[queueName]) {
    return;
  }
  hooked[queueName] = true;

  const safeClone = (value: unknown, depth = 0, seen?: WeakSet<object>): unknown => {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string' || t === 'number' || t === 'boolean') return value;
    if (t === 'bigint') return value.toString();
    if (t === 'function' || t === 'symbol') return `[${t}]`;
    if (depth > 6) return '[MaxDepth]';
    if (typeof Element !== 'undefined' && value instanceof Element) {
      return `[Element:${value.tagName.toLowerCase()}]`;
    }
    const tracker = seen ?? new WeakSet<object>();
    if (typeof value === 'object') {
      if (tracker.has(value)) return '[Circular]';
      tracker.add(value);
      if (Array.isArray(value)) {
        return value.map((item) => safeClone(item, depth + 1, tracker));
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = safeClone(v, depth + 1, tracker);
      }
      return out;
    }
    return String(value);
  };

  const emit = (item: unknown): void => {
    const binding = win['__playpilotQueuePush'];
    if (typeof binding === 'function') {
      try {
        (binding as (msg: QueuePushMessage) => void)({
          queue: queueName,
          url: window.location.href,
          payload: safeClone(item),
        });
      } catch {
        // 忽略瀏覽器關閉或導離瞬間的 binding 錯誤
      }
    }
  };

  const instrumentArray = (arr: unknown[]): void => {
    const tagged = arr as unknown[] & { __ppWrapped?: boolean };
    if (tagged.__ppWrapped) return;
    Object.defineProperty(tagged, '__ppWrapped', { value: true, enumerable: false });

    for (const existing of arr) {
      emit(existing);
    }

    let currentPush: (...items: unknown[]) => number = Array.prototype.push;
    let pushDepth = 0;
    const wrapPush = (fn: (...items: unknown[]) => number) => {
      return function (this: unknown[], ...items: unknown[]): number {
        const isOutermost = pushDepth === 0;
        pushDepth += 1;
        try {
          const res = fn.apply(this, items);
          if (isOutermost) {
            for (const item of items) {
              emit(item);
            }
          }
          return res;
        } finally {
          pushDepth -= 1;
        }
      };
    };

    let wrappedPush = wrapPush(currentPush);
    Object.defineProperty(arr, 'push', {
      configurable: true,
      enumerable: false,
      get: () => wrappedPush,
      set: (next: unknown) => {
        if (typeof next === 'function') {
          currentPush = next as (...items: unknown[]) => number;
          wrappedPush = wrapPush(currentPush);
        }
      },
    });
  };

  let currentValue = win[queueName];
  if (Array.isArray(currentValue)) {
    instrumentArray(currentValue);
  }

  Object.defineProperty(win, queueName, {
    configurable: true,
    enumerable: true,
    get: () => currentValue,
    set: (next: unknown) => {
      currentValue = next;
      if (Array.isArray(next)) {
        instrumentArray(next);
      }
    },
  });
}

export interface LaunchOptions {
  headed: boolean;
  authProfile?: string;
  browser?: BrowserPreference;
  /** 是否在頁面上顯示假游標動畫（預設與 headed 相同） */
  cursor?: boolean;
}

export class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private headed = false;
  private cursorEnabled = false;
  private lastActionPoint: ActionPoint | null = null;
  private browserSource: BrowserSource = 'bundled';
  private readonly collector = new EventCollector();
  private readonly watchedQueues = new Set<string>();
  private interceptConfig: InterceptConfig = { navigation: 'off', popup: 'off' };
  private allowExplicitNavigation = false;

  private async handlePopup(popup: Page): Promise<void> {
    const mode = this.interceptConfig.popup;
    if (mode === 'off') {
      return;
    }
    const fromUrl = this.page && !this.page.isClosed() ? this.page.url() : '';
    let recorded = false;
    const recordOnce = (targetUrl: string, blocked: boolean): void => {
      if (recorded) return;
      recorded = true;
      this.collector.pushInterceptedNav({
        timestamp: new Date().toISOString(),
        kind: 'popup',
        fromUrl,
        targetUrl,
        blocked,
      });
    };

    if (mode === 'block') {
      const initialUrl = popup.url();
      if (initialUrl && initialUrl !== 'about:blank') {
        recordOnce(initialUrl, true);
        await popup.close().catch(() => {});
        return;
      }

      try {
        await popup.route('**/*', async (route) => {
          const req = route.request();
          if (req.isNavigationRequest() && req.frame() === popup.mainFrame()) {
            recordOnce(req.url(), true);
          }
          await route.abort('aborted').catch(() => {});
        });
      } catch {
        // popup 可能已經關閉
      }

      const started = Date.now();
      while (!recorded && !popup.isClosed() && Date.now() - started < 1_000) {
        const currentUrl = popup.url();
        if (currentUrl && currentUrl !== 'about:blank') {
          recordOnce(currentUrl, true);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!recorded) {
        recordOnce(popup.url() || 'about:blank', true);
      }
      await popup.close().catch(() => {});
      return;
    }

    // mode === 'allow'
    const initialUrl = popup.url();
    if (initialUrl && initialUrl !== 'about:blank') {
      recordOnce(initialUrl, false);
      return;
    }
    try {
      await popup.waitForURL((url) => url.href !== 'about:blank', { timeout: 2_000 });
    } catch {
      // 若為 about:blank 則直接記錄
    }
    recordOnce(popup.url() || 'about:blank', false);
  }

  private async createContextAndPage(storageStatePath?: string): Promise<void> {
    if (!this.browser) {
      throw new Error('瀏覽器尚未啟動');
    }
    if (this.context) {
      await this.context.close();
    }
    const contextOptions: { viewport: { width: number; height: number }; storageState?: string } = {
      viewport: { width: 1440, height: 900 },
    };
    if (storageStatePath) {
      contextOptions.storageState = storageStatePath;
    }
    this.context = await this.browser.newContext(contextOptions);
    await this.context.exposeBinding('__playpilotQueuePush', (_source, msg: QueuePushMessage) => {
      const eventName = extractQueueEventName(msg.payload);
      const entry: QueueEventEntry = {
        timestamp: new Date().toISOString(),
        queue: msg.queue,
        url: msg.url,
        payload: msg.payload,
      };
      if (eventName !== undefined) {
        entry.eventName = eventName;
      }
      this.collector.pushQueueEvent(entry);
    });
    for (const queueName of this.watchedQueues) {
      await this.context.addInitScript(installQueueHookInPage, queueName);
    }
    const page = await this.context.newPage();
    this.page = page;
    this.lastActionPoint = null;
    this.collector.clearAll();
    this.collector.attach(page);

    await page.route('**/*', async (route) => {
      const req = route.request();
      if (
        !this.allowExplicitNavigation &&
        this.interceptConfig.navigation !== 'off' &&
        req.isNavigationRequest() &&
        req.frame() === page.mainFrame()
      ) {
        const fromUrl = page.url();
        const targetUrl = req.url();
        if (shouldInterceptNavigation(this.interceptConfig.navigation, fromUrl, targetUrl)) {
          this.collector.markIgnoredFailedRequest(req);
          this.collector.pushInterceptedNav({
            timestamp: new Date().toISOString(),
            kind: 'navigation',
            fromUrl,
            targetUrl,
            blocked: true,
          });
          await route.abort('aborted');
          return;
        }
      }
      await route.continue();
    });

    page.on('popup', (popup) => {
      void this.handlePopup(popup);
    });
  }

  async launch(options: LaunchOptions): Promise<void> {
    if (this.browser) {
      return;
    }
    let storageStatePath: string | undefined;
    if (options.authProfile) {
      const candidate = getAuthFilePath(options.authProfile);
      await this.ensureFileExists(candidate, `找不到登入態 "${options.authProfile}"`);
      storageStatePath = candidate;
    }
    this.headed = options.headed;
    this.cursorEnabled = options.cursor ?? options.headed;
    const headless = !options.headed;
    const resolved = await launchWithFallback(options.browser ?? 'auto', (source) =>
      source === 'bundled' ? chromium.launch({ headless }) : chromium.launch({ headless, channel: source }),
    );
    this.browser = resolved.browser;
    this.browserSource = resolved.source;
    await this.createContextAndPage(storageStatePath);
  }

  private async ensureFileExists(filePath: string, message: string): Promise<void> {
    try {
      await fs.access(filePath);
    } catch {
      throw new Error(message);
    }
  }

  private ensurePage(): Page {
    if (!this.page || this.page.isClosed()) {
      throw new Error('瀏覽器尚未啟動或頁面已關閉，請先執行 playpilot start');
    }
    return this.page;
  }

  private ensureContext(): BrowserContext {
    if (!this.context) {
      throw new Error('瀏覽器 Context 尚未初始化，請先執行 playpilot start');
    }
    return this.context;
  }

  private async withActionSummary(fn: (page: Page) => Promise<void>): Promise<ActionResultData> {
    const page = this.ensurePage();
    const before = this.collector.getCounts();
    await fn(page);
    const after = this.collector.getCounts();
    return {
      url: page.url(),
      title: await page.title(),
      newConsoleErrors: Math.max(0, after.consoleErrors - before.consoleErrors),
      newNetworkErrors: Math.max(0, after.networkErrors - before.networkErrors),
    };
  }

  /** 需指向元素的動作：先記錄位置（並在啟用時播放假游標），再執行真正的動作 */
  private async withPointerAction(
    target: string,
    kind: PointerKind,
    act: (locator: Locator) => Promise<void>,
  ): Promise<ActionResultData> {
    return this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      this.lastActionPoint = await trackPointer(page, locator, kind, this.cursorEnabled);
      await act(locator);
    });
  }

  async open(url: string, waitUntil: WaitUntilState = 'load'): Promise<OpenData> {
    const page = this.ensurePage();
    this.lastActionPoint = null;
    const before = this.collector.getCounts();
    this.allowExplicitNavigation = true;
    let response;
    try {
      response = await page.goto(url, { waitUntil, timeout: 30_000 });
    } finally {
      this.allowExplicitNavigation = false;
    }
    const after = this.collector.getCounts();
    return {
      url: page.url(),
      title: await page.title(),
      status: response ? response.status() : null,
      newConsoleErrors: Math.max(0, after.consoleErrors - before.consoleErrors),
      newNetworkErrors: Math.max(0, after.networkErrors - before.networkErrors),
    };
  }

  async snapshot(options: SnapshotOptions = {}): Promise<SnapshotData> {
    const page = this.ensurePage();
    return captureSnapshot(page, options);
  }

  async click(target: string): Promise<ActionResultData> {
    return this.withPointerAction(target, 'click', (locator) => locator.click({ timeout: 15_000 }));
  }

  async fill(target: string, value: string): Promise<ActionResultData> {
    return this.withPointerAction(target, 'click', (locator) => locator.fill(value, { timeout: 15_000 }));
  }

  async select(target: string, value: string, byLabel = false): Promise<ActionResultData> {
    return this.withPointerAction(target, 'click', async (locator) => {
      await locator.selectOption(byLabel ? { label: value } : value, { timeout: 15_000 });
    });
  }

  async setChecked(target: string, checked: boolean): Promise<ActionResultData> {
    return this.withPointerAction(target, 'click', (locator) => locator.setChecked(checked, { timeout: 15_000 }));
  }

  async hover(target: string): Promise<ActionResultData> {
    return this.withPointerAction(target, 'move', (locator) => locator.hover({ timeout: 15_000 }));
  }

  async upload(target: string, files: string[]): Promise<ActionResultData> {
    if (files.length === 0) {
      throw new Error('upload 指令至少需要指定一個檔案路徑');
    }
    const resolvedFiles = files.map((f) => path.resolve(f));
    for (const filePath of resolvedFiles) {
      await this.ensureFileExists(filePath, `找不到欲上傳的檔案: ${filePath}`);
    }
    return this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      await locator.setInputFiles(resolvedFiles, { timeout: 15_000 });
    });
  }

  async setViewport(width: number, height: number): Promise<ViewportData> {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('viewport 寬與高必須為正整數');
    }
    const page = this.ensurePage();
    await page.setViewportSize({ width, height });
    return { width, height };
  }

  async press(key: string): Promise<ActionResultData> {
    return this.withActionSummary(async (page) => {
      await page.keyboard.press(key);
    });
  }

  async wait(options: {
    target?: string;
    text?: string;
    ms?: number;
    timeoutMs?: number;
  }): Promise<ActionResultData> {
    const timeout = options.timeoutMs ?? 15_000;
    return this.withActionSummary(async (page) => {
      if (options.ms !== undefined) {
        await page.waitForTimeout(options.ms);
        return;
      }
      if (options.text !== undefined) {
        await page.getByText(options.text).first().waitFor({ state: 'visible', timeout });
        return;
      }
      if (options.target !== undefined) {
        const locator = await resolveLocator(page, options.target);
        await locator.waitFor({ state: 'visible', timeout });
        return;
      }
      throw new Error('wait 指令必須指定毫秒數、選擇器或 --text');
    });
  }

  async evaluate(expression: string): Promise<EvalData> {
    const page = this.ensurePage();
    const result = await page.evaluate((expr: string) => {
      const evaluated = (0, eval)(`(${expr})`);
      return typeof evaluated === 'function' ? evaluated() : evaluated;
    }, expression);
    return { result };
  }

  async screenshot(targetPath?: string, fullPage = false, mark = false): Promise<ScreenshotData> {
    const page = this.ensurePage();
    let outputPath: string;
    if (targetPath) {
      outputPath = path.resolve(targetPath);
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
    } else {
      const dir = getScreenshotsDir();
      await fs.mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      outputPath = path.join(dir, `shot-${stamp}.png`);
    }
    const capture = async (): Promise<void> => {
      await page.screenshot({ path: outputPath, fullPage, style: HIDE_CURSOR_STYLE });
    };
    const data: ScreenshotData = { path: outputPath, url: page.url(), fullPage };
    if (mark) {
      const { marked } = await withActionMarker(page, this.lastActionPoint, capture);
      data.marked = marked;
    } else {
      await capture();
    }
    return data;
  }

  async authSave(name: string): Promise<AuthSaveData> {
    const context = this.ensureContext();
    const authDir = getAuthDir();
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    const filePath = getAuthFilePath(name);
    await context.storageState({ path: filePath });
    await fs.chmod(filePath, 0o600);
    return { name, path: filePath };
  }

  async authLoad(name: string): Promise<AuthLoadData> {
    const filePath = getAuthFilePath(name);
    await this.ensureFileExists(filePath, `找不到登入態 "${name}"`);
    await this.createContextAndPage(filePath);
    return { name, loaded: true };
  }

  async authList(): Promise<AuthListData> {
    const authDir = getAuthDir();
    try {
      const entries = await fs.readdir(authDir);
      const profiles = entries
        .filter((file) => file.endsWith('.json'))
        .map((file) => file.slice(0, -'.json'.length))
        .sort();
      return { profiles };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { profiles: [] };
      }
      throw err;
    }
  }

  async authDelete(name: string): Promise<AuthDeleteData> {
    const filePath = getAuthFilePath(name);
    await this.ensureFileExists(filePath, `找不到登入態 "${name}"`);
    await fs.unlink(filePath);
    return { name, deleted: true };
  }

  getConsole(level: ConsoleFilterLevel = 'all', clear = false): ConsoleEntry[] {
    return this.collector.getConsole(level, clear);
  }

  getNetwork(failedOnly = false, clear = false): NetworkEntry[] {
    return this.collector.getNetwork(failedOnly, clear);
  }

  async watchQueues(names: string[]): Promise<WatchQueueData> {
    if (names.length === 0) {
      throw new Error('請至少指定一個全域事件佇列名稱');
    }
    const context = this.ensureContext();
    const page = this.ensurePage();
    for (const rawName of names) {
      const name = validateQueueName(rawName);
      if (!this.watchedQueues.has(name)) {
        this.watchedQueues.add(name);
        await context.addInitScript(installQueueHookInPage, name);
      }
      await page.evaluate(installQueueHookInPage, name);
    }
    return { queues: Array.from(this.watchedQueues) };
  }

  getQueueEvents(options?: { queue?: string; eventName?: string; clear?: boolean }): QueueEventEntry[] {
    return this.collector.getQueueEvents(options);
  }

  getGa4Events(options?: { eventName?: string; clear?: boolean }): Ga4EventEntry[] {
    return this.collector.getGa4Events(options);
  }

  setIntercept(options: { navigation?: string; popup?: PopupInterceptMode }): InterceptConfig {
    if (options.navigation !== undefined) {
      const nav = options.navigation.trim();
      if (nav.length >= 2 && nav.startsWith('/') && nav.endsWith('/')) {
        try {
          new RegExp(nav.slice(1, -1));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`無效的導覽攔截正則表達式 "${nav}": ${msg}`);
        }
      }
      this.interceptConfig = { ...this.interceptConfig, navigation: nav || 'off' };
    }
    if (options.popup !== undefined) {
      if (options.popup !== 'off' && options.popup !== 'block' && options.popup !== 'allow') {
        throw new Error('popup 攔截模式只允許 off | block | allow');
      }
      this.interceptConfig = { ...this.interceptConfig, popup: options.popup };
    }
    return { ...this.interceptConfig };
  }

  getInterceptStatus(): InterceptConfig {
    return { ...this.interceptConfig };
  }

  getInterceptedNavs(options?: { kind?: InterceptedKind; clear?: boolean }): InterceptedNavEntry[] {
    return this.collector.getInterceptedNavs(options);
  }

  async assert(spec: AssertSpec): Promise<AssertResult> {
    const page = this.ensurePage();
    return runAssertion(page, this.collector, spec);
  }

  async status(): Promise<StatusData> {
    const page = this.ensurePage();
    const counts = this.collector.getCounts();
    return {
      running: true,
      pid: process.pid,
      headed: this.headed,
      cursor: this.cursorEnabled,
      browser: this.browserSource,
      url: page.url(),
      title: await page.title(),
      viewport: page.viewportSize(),
      consoleErrors: counts.consoleErrors,
      consoleWarnings: counts.consoleWarnings,
      networkErrors: counts.networkErrors,
    };
  }

  async check(): Promise<CheckData> {
    const page = this.ensurePage();
    const consoleErrors = this.collector.getConsole('error', false);
    const networkErrors = this.collector.getNetwork(true, false);
    return {
      ok: consoleErrors.length === 0 && networkErrors.length === 0,
      url: page.url(),
      title: await page.title(),
      consoleErrors,
      networkErrors,
    };
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.context = null;
      this.page = null;
    }
  }
}
