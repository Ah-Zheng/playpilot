import { test as base, expect } from '@playwright/test';
import {
  assertTestTargetAllowed,
  attachNavGuard,
  attachQueueBinding,
  EventCollector,
  installContextSecurityGuards,
  loadSecurityPolicy,
  watchQueuesOnContext,
  type ClearTarget,
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type Ga4EventEntry,
  type InterceptConfig,
  type InterceptedKind,
  type InterceptedNavEntry,
  type NetworkEntry,
  type PopupInterceptMode,
  type QueueEventEntry,
  type SecurityPolicy,
} from '@playpilot/shared';

export type PilotClearTarget = ClearTarget;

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
  /** 取得 network 紀錄 */
  network(options?: { failedOnly?: boolean }): NetworkEntry[];
  /** 清空指定或全部已收集紀錄（未傳參數表示清空全部） */
  clear(targets?: PilotClearTarget[]): void;
}

export const test = base.extend<
  { pilot: PilotFixture; _securityGuard: void },
  { _securityPolicy: SecurityPolicy }
>({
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

    const watchedQueues = new Set<string>();
    let bindingAttached = false;
    let navGuardAttached = false;
    let interceptConfig: InterceptConfig = { navigation: 'off', popup: 'off' };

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
        return collector.getNetwork(options?.failedOnly ?? false, false);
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
    };

    await use(pilot);
  },
});

export { expect };
export type {
  ConsoleEntry,
  ConsoleFilterLevel,
  Ga4EventEntry,
  InterceptConfig,
  InterceptedKind,
  InterceptedNavEntry,
  NetworkEntry,
  PopupInterceptMode,
  QueueEventEntry,
} from '@playpilot/shared';
