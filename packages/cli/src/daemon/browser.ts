import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  type Locator,
  type Page,
} from 'playwright';
import {
  assertNavigationUrlAllowed,
  assertScreenshotOutputAllowed,
  assertUploadPathAllowed,
  attachNavGuard,
  attachBeaconCapture,
  assertChromiumSource,
  attachQueueBinding,
  buildDefaultScreenshotPath,
  buildNetLogLaunchArg,
  createNetLogFile,
  CLEAR_TARGETS,
  EventCollector,
  getBrowserEngine,
  hasActiveOriginPolicy,
  installContextSecurityGuards,
  installQueueHookInPage,
  launchWithFallback,
  loadSecurityPolicy,
  type LoadSecurityPolicyOptions,
  matchesUrlPattern,
  MOBILE_DEVICE_PROFILE,
  resolveLocale,
  SCREENSHOT_DIR_ENV_VAR,
  watchQueuesOnContext,
  type BrowserPreference,
  type BrowserSource,
  type ClearTarget,
  type SecurityPolicy,
} from '@playpilot/shared';
import {
  getAuthDir,
  getAuthFilePath,
  getScreenshotsDir,
  type ActionResultData,
  type AuthDeleteData,
  type AuthListData,
  type AuthLoadData,
  type AuthSaveData,
  type CheckData,
  type ClearData,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type EvalData,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type MarkData,
  type NetworkEntry,
  type NetworkFilterOptions,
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
import { HIDE_CURSOR_STYLE, trackPointer, withActionMarker, type ActionPoint, type PointerKind } from './cursor.js';
import { captureSnapshot, resolveLocator } from './snapshot.js';

export interface LaunchOptions {
  headed: boolean;
  authProfile?: string;
  browser?: BrowserPreference;
  /** 是否在頁面上顯示假游標動畫（預設與 headed 相同） */
  cursor?: boolean;
  /** 是否以完整手機裝置參數啟動 Context */
  mobile?: boolean;
  /** 瀏覽器語系（如 zh-TW、en-US），未指定時讀取 PLAYPILOT_LOCALE */
  locale?: string;
  /** 安全政策載入選項（僅供程式內注入，例如測試隔離使用者 ~/.playpilot/policy.json；CLI 不開放） */
  securityPolicyOptions?: LoadSecurityPolicyOptions;
  /** 啟用 Chromium NetLog，寫入 ~/.playpilot/netlog/（可觀測頁面卸載時送出的請求） */
  netlog?: boolean;
}

/** 依來源啟動對應引擎：bundled／chrome／msedge 為 Chromium，firefox／webkit 使用各自的 Playwright 引擎。 */
function launchBrowserSource(source: BrowserSource, headless: boolean, args: string[]): Promise<Browser> {
  switch (source) {
    case 'firefox':
      return firefox.launch({ headless });
    case 'webkit':
      return webkit.launch({ headless });
    case 'bundled':
      return chromium.launch({ headless, args });
    default:
      return chromium.launch({ headless, args, channel: source });
  }
}

export class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private emulationCdp: CDPSession | null = null;
  private headed = false;
  private cursorEnabled = false;
  private mobile = false;
  private locale: string | undefined;
  private lastActionPoint: ActionPoint | null = null;
  private browserSource: BrowserSource = 'bundled';
  private netlogPath: string | null = null;
  private readonly collector = new EventCollector();
  private readonly watchedQueues = new Set<string>();
  private interceptConfig: InterceptConfig = { navigation: 'off', popup: 'off' };
  private allowExplicitNavigation = false;
  private securityPolicy: SecurityPolicy = {
    allowedOrigins: [],
    uploadRoots: [],
    allowedTestRoots: [],
    disableEval: false,
    policyPath: null,
    policyPaths: [],
  };

  private async createContextAndPage(storageStatePath?: string): Promise<void> {
    if (!this.browser) {
      throw new Error('瀏覽器尚未啟動');
    }
    if (this.context) {
      await this.context.close();
    }
    const contextOptions: BrowserContextOptions = this.mobile
      ? {
          viewport: { ...MOBILE_DEVICE_PROFILE.viewport },
          deviceScaleFactor: MOBILE_DEVICE_PROFILE.deviceScaleFactor,
          isMobile: MOBILE_DEVICE_PROFILE.isMobile,
          hasTouch: MOBILE_DEVICE_PROFILE.hasTouch,
          userAgent: MOBILE_DEVICE_PROFILE.userAgent,
        }
      : {
          viewport: { width: 1440, height: 900 },
        };
    // Firefox 不支援 isMobile（Playwright 會直接拋錯），其餘手機參數（viewport／touch／UA）照常套用
    if (getBrowserEngine(this.browserSource) === 'firefox') {
      delete contextOptions.isMobile;
    }
    if (this.locale) {
      contextOptions.locale = this.locale;
    }
    if (storageStatePath) {
      contextOptions.storageState = storageStatePath;
    }
    if (hasActiveOriginPolicy(this.securityPolicy)) {
      contextOptions.serviceWorkers = 'block';
    }
    this.context = await this.browser.newContext(contextOptions);
    await installContextSecurityGuards(this.context, this.securityPolicy);
    await attachQueueBinding(this.context, this.collector, this.watchedQueues);
    await attachBeaconCapture(this.context, this.collector);
    for (const queueName of this.watchedQueues) {
      await this.context.addInitScript(installQueueHookInPage, queueName);
    }
    const page = await this.context.newPage();
    this.page = page;
    this.emulationCdp = null;
    this.lastActionPoint = null;
    this.collector.clearAll();
    this.collector.attach(page);

    await attachNavGuard(page, this.collector, {
      getConfig: () => this.interceptConfig,
      isExplicitNavigation: () => this.allowExplicitNavigation,
    });
  }

  async launch(options: LaunchOptions): Promise<void> {
    if (this.browser) {
      return;
    }
    this.securityPolicy = await loadSecurityPolicy(options.securityPolicyOptions);
    let storageStatePath: string | undefined;
    if (options.authProfile) {
      const candidate = getAuthFilePath(options.authProfile);
      await this.ensureFileExists(candidate, `找不到登入態 "${options.authProfile}"`);
      storageStatePath = candidate;
    }
    this.headed = options.headed;
    this.cursorEnabled = options.cursor ?? options.headed;
    this.mobile = Boolean(options.mobile);
    this.locale = resolveLocale(options.locale);
    const headless = !options.headed;
    const args: string[] = [];
    const preference = options.browser ?? 'auto';
    if (options.netlog) {
      if (preference === 'firefox' || preference === 'webkit') {
        throw new Error(
          `NetLog 僅支援 Chromium 系列瀏覽器（目前為 ${preference}），請移除 --netlog 或改用 --browser bundled | chrome | msedge`,
        );
      }
      this.netlogPath = await createNetLogFile('daemon');
      args.push(buildNetLogLaunchArg(this.netlogPath));
    }
    const resolved = await launchWithFallback(preference, (source) => launchBrowserSource(source, headless, args));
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
    assertNavigationUrlAllowed(url, this.securityPolicy);
    const page = this.ensurePage();
    this.lastActionPoint = null;
    this.collector.setAction(`open ${url}`);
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

  async click(
    target: string,
    options?: { screenshotBefore?: string; mark?: boolean },
  ): Promise<ActionResultData> {
    this.collector.setAction(`click ${target}`);
    let screenshotBefore: ScreenshotData | undefined;
    const result = await this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      const point = await trackPointer(page, locator, 'click', this.cursorEnabled);
      this.lastActionPoint = point;
      if (options?.screenshotBefore) {
        screenshotBefore = await this.captureScreenshotWithPoint(
          page,
          options.screenshotBefore,
          false,
          Boolean(options.mark),
          point,
        );
      }
      await locator.click({ timeout: 15_000 });
    });
    if (screenshotBefore) {
      result.screenshotBefore = screenshotBefore;
    }
    return result;
  }

  async fill(target: string, value: string): Promise<ActionResultData> {
    this.collector.setAction(`fill ${target}`);
    return this.withPointerAction(target, 'click', (locator) => locator.fill(value, { timeout: 15_000 }));
  }

  async select(target: string, value: string, byLabel = false): Promise<ActionResultData> {
    this.collector.setAction(`select ${target}`);
    return this.withPointerAction(target, 'click', async (locator) => {
      await locator.selectOption(byLabel ? { label: value } : value, { timeout: 15_000 });
    });
  }

  async setChecked(target: string, checked: boolean): Promise<ActionResultData> {
    this.collector.setAction(`${checked ? 'check' : 'uncheck'} ${target}`);
    return this.withPointerAction(target, 'click', (locator) => locator.setChecked(checked, { timeout: 15_000 }));
  }

  async hover(target: string): Promise<ActionResultData> {
    this.collector.setAction(`hover ${target}`);
    return this.withPointerAction(target, 'move', (locator) => locator.hover({ timeout: 15_000 }));
  }

  async upload(target: string, files: string[]): Promise<ActionResultData> {
    if (files.length === 0) {
      throw new Error('upload 指令至少需要指定一個檔案路徑');
    }
    const resolvedFiles: string[] = [];
    for (const rawFile of files) {
      const candidate = path.resolve(rawFile);
      const safePath = await assertUploadPathAllowed(candidate, this.securityPolicy);
      await this.ensureFileExists(safePath, `找不到欲上傳的檔案: ${candidate}`);
      resolvedFiles.push(safePath);
    }
    this.collector.setAction(`upload ${target}`);
    return this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      await locator.setInputFiles(resolvedFiles, { timeout: 15_000 });
    });
  }

  async setViewport(width: number, height: number, mobile?: boolean): Promise<ViewportData> {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('viewport 寬與高必須為正整數');
    }
    const page = this.ensurePage();
    await page.setViewportSize({ width, height });
    if (mobile !== undefined) {
      assertChromiumSource(this.browserSource, 'viewport --mobile／--desktop 的裝置模擬切換（需 CDP）');
      // CDP Emulation override 綁定於 CDPSession 生命週期，須保持連線不可立即 detach
      if (!this.emulationCdp) {
        this.emulationCdp = await this.ensureContext().newCDPSession(page);
      }
      await this.emulationCdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: mobile ? MOBILE_DEVICE_PROFILE.deviceScaleFactor : 1,
        mobile,
        screenOrientation:
          height >= width
            ? { type: 'portraitPrimary', angle: 0 }
            : { type: 'landscapePrimary', angle: 90 },
      });
      await this.emulationCdp.send(
        'Emulation.setTouchEmulationEnabled',
        mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
      );
    }
    return { width, height };
  }

  async press(key: string): Promise<ActionResultData> {
    this.collector.setAction(`press ${key}`);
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
    if (this.securityPolicy.disableEval) {
      throw new Error('eval 指令已被安全政策停用（disableEval=true / PLAYPILOT_DISABLE_EVAL=1）');
    }
    const page = this.ensurePage();
    const result = await page.evaluate((expr: string) => {
      const evaluated = (0, eval)(`(${expr})`);
      return typeof evaluated === 'function' ? evaluated() : evaluated;
    }, expression);
    return { result };
  }

  private async captureScreenshotWithPoint(
    page: Page,
    targetPath: string | undefined,
    fullPage: boolean,
    mark: boolean,
    point: ActionPoint | null,
  ): Promise<ScreenshotData> {
    let outputPath: string;
    if (targetPath) {
      outputPath = await assertScreenshotOutputAllowed(path.resolve(targetPath));
      await fs.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
    } else {
      const dir = getScreenshotsDir();
      const candidate = buildDefaultScreenshotPath(dir);
      if (process.env[SCREENSHOT_DIR_ENV_VAR]?.trim()) {
        outputPath = await assertScreenshotOutputAllowed(candidate);
        await fs.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      } else {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.chmod(dir, 0o700);
        outputPath = candidate;
      }
    }
    const capture = async (): Promise<void> => {
      await page.screenshot({ path: outputPath, fullPage, style: HIDE_CURSOR_STYLE });
      await fs.chmod(outputPath, 0o600);
    };
    const data: ScreenshotData = { path: outputPath, url: page.url(), fullPage };
    if (mark) {
      const { marked } = await withActionMarker(page, point, capture);
      data.marked = marked;
    } else {
      await capture();
    }
    return data;
  }

  async screenshot(
    targetPath?: string,
    fullPage = false,
    mark = false,
    markTarget?: string,
  ): Promise<ScreenshotData> {
    const page = this.ensurePage();
    if (markTarget !== undefined) {
      const locator = await resolveLocator(page, markTarget);
      const point = await trackPointer(page, locator, 'move', false);
      return this.captureScreenshotWithPoint(page, targetPath, fullPage, true, point);
    }
    return this.captureScreenshotWithPoint(page, targetPath, fullPage, mark, this.lastActionPoint);
  }

  async authSave(name: string): Promise<AuthSaveData> {
    const context = this.ensureContext();
    const authDir = getAuthDir();
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    await fs.chmod(authDir, 0o700);
    const filePath = getAuthFilePath(name);
    const state = await context.storageState();
    const tmpPath = `${filePath}.tmp.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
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

  getNetwork(options?: NetworkFilterOptions): NetworkEntry[] {
    const query: NetworkFilterOptions = { ...options };
    if (query.firstParty && !query.pageOrigin && this.page) {
      query.pageOrigin = this.page.url();
    }
    return this.collector.getNetwork(query);
  }

  mark(label?: string): MarkData {
    this.collector.setMark(label);
    return { label: this.collector.getAction() ?? null };
  }

  async watchQueues(names: string[]): Promise<WatchQueueData> {
    if (names.length === 0) {
      throw new Error('請至少指定一個全域事件佇列名稱');
    }
    const context = this.ensureContext();
    const page = this.ensurePage();
    const queues = await watchQueuesOnContext(context, page, this.watchedQueues, names);
    return { queues };
  }

  getQueueEvents(options?: { queue?: string; eventName?: string; clear?: boolean }): QueueEventEntry[] {
    return this.collector.getQueueEvents(options);
  }

  async getGa4Events(options?: {
    eventName?: string;
    clear?: boolean;
    waitFor?: number;
    timeoutMs?: number;
  }): Promise<Ga4EventEntry[]> {
    if (options?.waitFor !== undefined) {
      const targetCount = options.waitFor;
      if (!Number.isInteger(targetCount) || targetCount <= 0) {
        throw new Error('--wait-for 必須為正整數');
      }
      const timeoutMs = options.timeoutMs ?? 15_000;
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error('--timeout 必須為正整數毫秒');
      }
      const deadline = Date.now() + timeoutMs;
      const queryOpts: { eventName?: string; clear: boolean } = { clear: false };
      if (options.eventName !== undefined) {
        queryOpts.eventName = options.eventName;
      }
      while (true) {
        const current = this.collector.getGa4Events(queryOpts);
        if (current.length >= targetCount) {
          break;
        }
        if (Date.now() >= deadline) {
          const eventHint = options.eventName ? ` (${options.eventName})` : '';
          throw new Error(
            `等待 GA4 事件${eventHint}逾時（${timeoutMs}ms）：預期至少 ${targetCount} 筆，實際僅收到 ${current.length} 筆`,
          );
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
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

  clear(targets?: ClearTarget[]): ClearData {
    if (!targets || targets.length === 0) {
      this.collector.clearAll();
      return { cleared: [...CLEAR_TARGETS] };
    }
    const unique = Array.from(new Set(targets));
    for (const target of unique) {
      switch (target) {
        case 'events':
          this.collector.clearQueueEvents();
          break;
        case 'ga4':
          this.collector.clearGa4Events();
          break;
        case 'intercepted':
          this.collector.clearInterceptedNavs();
          break;
        case 'console':
          this.collector.clearConsole();
          break;
        case 'network':
          this.collector.clearNetwork();
          break;
      }
    }
    return { cleared: unique };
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
      netlog: this.netlogPath,
      url: page.url(),
      title: await page.title(),
      viewport: page.viewportSize(),
      consoleErrors: counts.consoleErrors,
      consoleWarnings: counts.consoleWarnings,
      networkErrors: counts.networkErrors,
    };
  }

  async check(options?: { ignore?: string[]; firstParty?: boolean }): Promise<CheckData> {
    const page = this.ensurePage();
    const rawConsoleErrors = this.collector.getConsole('error', false);
    const rawNetworkErrors = this.collector.getNetwork(true, false);

    const ignorePatterns = (options?.ignore ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
    for (const pattern of ignorePatterns) {
      if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
        try {
          new RegExp(pattern.slice(1, -1));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`無效的 --ignore 正則表達式 "${pattern}": ${msg}`);
        }
      }
    }

    let pageOrigin: string | null = null;
    if (options?.firstParty) {
      try {
        const parsed = new URL(page.url());
        if (parsed.origin && parsed.origin !== 'null') {
          pageOrigin = parsed.origin;
        }
      } catch {
        pageOrigin = null;
      }
    }

    const matchesAnyIgnore = (candidates: Array<string | undefined>): boolean => {
      if (ignorePatterns.length === 0) return false;
      return candidates.some(
        (text) => text !== undefined && ignorePatterns.some((pattern) => matchesUrlPattern(text, pattern)),
      );
    };

    const consoleErrors = rawConsoleErrors.filter((entry) => !matchesAnyIgnore([entry.text, entry.location]));
    const networkErrors = rawNetworkErrors.filter((entry) => {
      if (pageOrigin !== null) {
        try {
          const entryOrigin = new URL(entry.url).origin;
          if (entryOrigin !== pageOrigin) {
            return false;
          }
        } catch {
          // 無法解析 URL 時保留，避免誤濾
        }
      }
      return !matchesAnyIgnore([entry.url, entry.failureText]);
    });

    const ignoredConsoleErrors = rawConsoleErrors.length - consoleErrors.length;
    const ignoredNetworkErrors = rawNetworkErrors.length - networkErrors.length;
    const hasFilter = ignorePatterns.length > 0 || Boolean(options?.firstParty);

    const result: CheckData = {
      ok: consoleErrors.length === 0 && networkErrors.length === 0,
      url: page.url(),
      title: await page.title(),
      consoleErrors,
      networkErrors,
    };
    if (hasFilter || ignoredConsoleErrors > 0 || ignoredNetworkErrors > 0) {
      result.ignoredConsoleErrors = ignoredConsoleErrors;
      result.ignoredNetworkErrors = ignoredNetworkErrors;
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.context = null;
      this.page = null;
      this.emulationCdp = null;
    }
  }
}
