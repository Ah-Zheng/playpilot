import fs from 'node:fs/promises';
import path from 'node:path';
import { test as base, expect, type Locator } from '@playwright/test';
import {
  assertScreenshotOutputAllowed,
  assertTestTargetAllowed,
  attachBeaconCapture,
  buildNetLogLaunchArg,
  createNetLogFile,
  resolveTestNetLogDir,
  TEST_NETLOG_DIR_ENV_VAR,
  attachNavGuard,
  attachQueueBinding,
  EventCollector,
  HIDE_CURSOR_STYLE,
  installContextSecurityGuards,
  loadSecurityPolicy,
  trackPointer,
  watchQueuesOnContext,
  withActionMarker,
  type ActionPoint,
  type ClearTarget,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type NetworkEntry,
  type NetworkFilterOptions,
  type PointerKind,
  type PopupInterceptMode,
  type QueueEventEntry,
  type SecurityPolicy,
} from '@playpilot/shared';

export type PilotClearTarget = ClearTarget;

export interface PilotScreenshotOptions {
  /** 標記紅圈：傳入 Locator / CSS selector 即時標記該元素，或 true 標記最後一次 pilot 互動位置 */
  mark?: Locator | string | boolean;
  /** 是否截取完整捲動頁面（預設 false） */
  fullPage?: boolean;
  /** 是否保留假游標於截圖中（預設 false 隱藏） */
  includeCursor?: boolean;
}

export interface PilotScreenshotResult {
  path: string;
  url: string;
  fullPage: boolean;
  marked?: boolean;
}

export interface PilotClickOptions {
  /** 是否在點擊前移動假游標並播放波紋（未指定時跟隨 --headed / PLAYPILOT_TEST_CURSOR） */
  cursor?: boolean;
  /** 點擊前截圖輸出路徑（避免點擊後版面位移導致標記過時） */
  screenshotBefore?: string;
  /** 點擊後截圖輸出路徑 */
  screenshotAfter?: string;
  /** 搭配 screenshotBefore 時是否畫上目標紅圈（預設 true） */
  mark?: boolean;
  /** 截圖時是否保留假游標（預設 false） */
  includeCursor?: boolean;
  /** 截圖是否截取完整捲動頁面（預設 false） */
  fullPage?: boolean;
  /** 轉傳給 Playwright locator.click() 的原生選項 */
  clickOptions?: Parameters<Locator['click']>[0];
}

export interface PilotFixture {
  /** 監聽一或多個 window.<queueName> 的 push 呼叫（建議在 page.goto 前呼叫） */
  watch(queueNames: string | string[]): Promise<void>;
  /** 取得收集到的全域事件佇列紀錄 */
  events(filter?: string | { event?: string; queue?: string }): QueueEventEntry[];
  /** 取得已解析的 GA4 /g/collect 事件 */
  ga4(eventName?: string): Ga4EventEntry[];
  /** 等待指定 GA4 事件達到目標筆數（預設 count=1、timeout=10000ms） */
  waitForGa4(
    eventName?: string,
    options?: { count?: number; timeout?: number },
  ): Promise<Ga4EventEntry[]>;
  /** 開啟導覽或新分頁（popup）攔截，避免點擊後跳走無法檢視埋點 */
  intercept(options: { navigation?: string; popup?: PopupInterceptMode }): Promise<void>;
  /** 取得已攔截的導覽／popup 完整紀錄 */
  intercepted(kind?: InterceptedKind): InterceptedNavEntry[];
  /** 取得已攔截的目標 URL 陣列（方便搭配 expect） */
  interceptedUrls(kind?: InterceptedKind): string[];
  /** 取得目前所有 console error / pageerror 與 4xx/5xx/失敗的 network 請求 */
  errors(): { console: ConsoleEntry[]; network: NetworkEntry[] };
  /** 取得 console 紀錄 */
  console(level?: ConsoleFilterLevel): ConsoleEntry[];
  /** 取得 network 紀錄（支援 apiOnly、firstParty、filter、ignore、timeline 等過濾與排序） */
  network(options?: Omit<NetworkFilterOptions, 'clear'>): NetworkEntry[];
  /** 設定或清除目前的操作步驟標記（用於為後續 API 請求分段；不傳參數表示清除） */
  mark(label?: string): void;
  /** 清空指定或全部已收集紀錄（未傳參數表示清空全部） */
  clear(targets?: PilotClearTarget[]): void;
  /** 將假游標移動至指定元素並記錄互動座標（支援 Playwright Locator 或 CSS selector） */
  highlight(
    target: Locator | string,
    options?: { kind?: PointerKind; animate?: boolean },
  ): Promise<ActionPoint | null>;
  /** 截圖並支援即時元素紅圈標記與假游標顯示控制（受安全護欄保護） */
  screenshot(targetPath: string, options?: PilotScreenshotOptions): Promise<PilotScreenshotResult>;
  /** 整合假游標動畫與點擊前／後截圖的點擊 helper（原生支援 Playwright Locator） */
  click(
    target: Locator | string,
    options?: PilotClickOptions,
  ): Promise<{ before?: PilotScreenshotResult; after?: PilotScreenshotResult }>;
}

export const test = base.extend<
  { pilot: PilotFixture; _securityGuard: void },
  { _securityPolicy: SecurityPolicy }
>({
  // pp test --netlog：每個 worker 各寫一個 NetLog 檔（worker 重啟會換新 index，不會覆寫舊檔）
  launchOptions: [
    async ({ launchOptions }, use, workerInfo) => {
      const dir = resolveTestNetLogDir(process.env[TEST_NETLOG_DIR_ENV_VAR]);
      if (dir === undefined) {
        await use(launchOptions);
        return;
      }
      const file = await createNetLogFile(`worker-${workerInfo.workerIndex}`, { dir });
      await use({ ...launchOptions, args: [...(launchOptions.args ?? []), buildNetLogLaunchArg(file)] });
    },
    { scope: 'worker' },
  ],
  _securityPolicy: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const policy = await loadSecurityPolicy();
      await use(policy);
    },
    { scope: 'worker' },
  ],
  _securityGuard: [
    async ({ context, _securityPolicy }, use, testInfo) => {
      await assertTestTargetAllowed(testInfo.file, _securityPolicy);
      await installContextSecurityGuards(context, _securityPolicy);
      await use();
    },
    { auto: true },
  ],
  pilot: async ({ context, page }, use) => {
    const collector = new EventCollector();
    collector.attach(page);
    await attachBeaconCapture(context, collector, page);

    const watchedQueues = new Set<string>();
    let bindingAttached = false;
    let navGuardAttached = false;
    let interceptConfig: InterceptConfig = { navigation: 'off', popup: 'off' };
    let lastActionPoint: ActionPoint | null = null;
    const defaultCursorEnabled = process.env['PLAYPILOT_TEST_CURSOR'] === '1';

    const toLocator = (target: Locator | string): Locator =>
      typeof target === 'string' ? page.locator(target) : target;

    const captureScreenshot = async (
      targetPath: string,
      options: {
        point: ActionPoint | null;
        mark: boolean;
        fullPage: boolean;
        includeCursor: boolean;
      },
    ): Promise<PilotScreenshotResult> => {
      const outputPath = await assertScreenshotOutputAllowed(path.resolve(targetPath));
      await fs.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      const capture = async (): Promise<void> => {
        const shotOpts: Parameters<typeof page.screenshot>[0] = {
          path: outputPath,
          fullPage: options.fullPage,
        };
        if (!options.includeCursor) {
          shotOpts.style = HIDE_CURSOR_STYLE;
        }
        await page.screenshot(shotOpts);
        await fs.chmod(outputPath, 0o600);
      };
      const result: PilotScreenshotResult = {
        path: outputPath,
        url: page.url(),
        fullPage: options.fullPage,
      };
      if (options.mark) {
        const { marked } = await withActionMarker(page, options.point, capture);
        result.marked = marked;
      } else {
        await capture();
      }
      return result;
    };

    const pilot: PilotFixture = {
      async watch(queueNames) {
        const list = Array.isArray(queueNames) ? queueNames : [queueNames];
        if (list.length === 0) {
          throw new Error('pilot.watch() 至少需要一個全域事件佇列名稱');
        }
        if (!bindingAttached) {
          await attachQueueBinding(context, collector, watchedQueues);
          bindingAttached = true;
        }
        await watchQueuesOnContext(context, page, watchedQueues, list);
      },

      events(filter) {
        if (typeof filter === 'string') {
          return collector.getQueueEvents({ eventName: filter });
        }
        const opts: { queue?: string; eventName?: string } = {};
        if (filter?.queue !== undefined) opts.queue = filter.queue;
        if (filter?.event !== undefined) opts.eventName = filter.event;
        return collector.getQueueEvents(opts);
      },

      ga4(eventName) {
        return eventName !== undefined
          ? collector.getGa4Events({ eventName })
          : collector.getGa4Events();
      },

      async waitForGa4(eventName, options) {
        const targetCount = options?.count ?? 1;
        const timeoutMs = options?.timeout ?? 10_000;
        if (!Number.isInteger(targetCount) || targetCount <= 0) {
          throw new Error('pilot.waitForGa4() 的 count 必須為正整數');
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
          throw new Error('pilot.waitForGa4() 的 timeout 必須為正整數毫秒');
        }
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const entries =
            eventName !== undefined
              ? collector.getGa4Events({ eventName })
              : collector.getGa4Events();
          if (entries.length >= targetCount) {
            return entries;
          }
          if (Date.now() >= deadline) {
            const eventHint = eventName ? ` (${eventName})` : '';
            throw new Error(
              `等待 GA4 事件${eventHint}逾時（${timeoutMs}ms）：預期至少 ${targetCount} 筆，實際僅收到 ${entries.length} 筆`,
            );
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      },

      async intercept(options) {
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
          interceptConfig = { ...interceptConfig, navigation: nav || 'off' };
        }
        if (options.popup !== undefined) {
          if (options.popup !== 'off' && options.popup !== 'block' && options.popup !== 'allow') {
            throw new Error('popup 攔截模式只允許 off | block | allow');
          }
          interceptConfig = { ...interceptConfig, popup: options.popup };
        }
        if (!navGuardAttached) {
          await attachNavGuard(page, collector, {
            getConfig: () => interceptConfig,
          });
          navGuardAttached = true;
        }
      },

      intercepted(kind) {
        return kind !== undefined
          ? collector.getInterceptedNavs({ kind })
          : collector.getInterceptedNavs();
      },

      interceptedUrls(kind) {
        const list = kind !== undefined
          ? collector.getInterceptedNavs({ kind })
          : collector.getInterceptedNavs();
        return list.map((entry) => entry.targetUrl);
      },

      errors() {
        return {
          console: collector.getConsole('error', false),
          network: collector.getNetwork(true, false),
        };
      },

      console(level = 'all') {
        return collector.getConsole(level, false);
      },

      network(options) {
        const query: NetworkFilterOptions = { ...options, clear: false };
        if (query.firstParty && !query.pageOrigin) {
          query.pageOrigin = page.url();
        }
        return collector.getNetwork(query);
      },

      mark(label) {
        collector.setMark(label);
      },

      clear(targets) {
        if (!targets || targets.length === 0) {
          collector.clearAll();
          return;
        }
        for (const target of targets) {
          switch (target) {
            case 'events':
              collector.clearQueueEvents();
              break;
            case 'ga4':
              collector.clearGa4Events();
              break;
            case 'intercepted':
              collector.clearInterceptedNavs();
              break;
            case 'console':
              collector.clearConsole();
              break;
            case 'network':
              collector.clearNetwork();
              break;
          }
        }
      },

      async highlight(target, options) {
        const locator = toLocator(target);
        const animate = options?.animate ?? defaultCursorEnabled;
        const point = await trackPointer(page, locator, options?.kind ?? 'click', animate);
        lastActionPoint = point;
        return point;
      },

      async screenshot(targetPath, options) {
        const fullPage = options?.fullPage ?? false;
        const includeCursor = options?.includeCursor ?? false;
        const markOpt = options?.mark;
        if (markOpt === true) {
          return captureScreenshot(targetPath, {
            point: lastActionPoint,
            mark: true,
            fullPage,
            includeCursor,
          });
        }
        if (markOpt !== undefined && markOpt !== false) {
          const locator = toLocator(markOpt);
          const point = await trackPointer(page, locator, 'move', false);
          return captureScreenshot(targetPath, {
            point,
            mark: true,
            fullPage,
            includeCursor,
          });
        }
        return captureScreenshot(targetPath, {
          point: null,
          mark: false,
          fullPage,
          includeCursor,
        });
      },

      async click(target, options) {
        const targetDesc = typeof target === 'string' ? target : target.toString();
        collector.setAction(`click ${targetDesc}`);
        const locator = toLocator(target);
        const animate = options?.cursor ?? defaultCursorEnabled;
        const point = await trackPointer(page, locator, 'click', animate);
        lastActionPoint = point;

        const out: { before?: PilotScreenshotResult; after?: PilotScreenshotResult } = {};
        if (options?.screenshotBefore) {
          out.before = await captureScreenshot(options.screenshotBefore, {
            point,
            mark: options.mark ?? true,
            fullPage: options.fullPage ?? false,
            includeCursor: options.includeCursor ?? false,
          });
        }
        await locator.click(options?.clickOptions);
        if (options?.screenshotAfter) {
          out.after = await captureScreenshot(options.screenshotAfter, {
            point: null,
            mark: false,
            fullPage: options.fullPage ?? false,
            includeCursor: options.includeCursor ?? false,
          });
        }
        return out;
      },
    };

    await use(pilot);
  },
});

export { expect };
export type {
  BeaconTransport,
  ConsoleEntry,
  ConsoleFilterLevel,
  Ga4EventEntry,
  Ga4Source,
  InterceptConfig,
  InterceptedKind,
  InterceptedNavEntry,
  NetworkEntry,
  NetworkFilterOptions,
  PopupInterceptMode,
  QueueEventEntry,
} from '@playpilot/shared';
