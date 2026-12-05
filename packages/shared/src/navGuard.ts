import type { Page } from 'playwright';
import type { EventCollector } from './collector.js';
import { shouldInterceptNavigation } from './paths.js';
import type { InterceptConfig } from './types.js';

export interface NavGuardOptions {
  getConfig: () => InterceptConfig;
  isExplicitNavigation?: () => boolean;
}

export async function handlePopupInterception(
  popup: Page,
  parentPage: Page,
  collector: EventCollector,
  getConfig: () => InterceptConfig,
): Promise<void> {
  const mode = getConfig().popup;
  if (mode === 'off') {
    return;
  }
  const fromUrl = !parentPage.isClosed() ? parentPage.url() : '';
  let recorded = false;
  const recordOnce = (targetUrl: string, blocked: boolean): void => {
    if (recorded) return;
    recorded = true;
    collector.pushInterceptedNav({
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

/**
 * 在指定 page 上掛載導覽與 popup 攔截監聽器，供 Daemon 與 Playwright Test fixture 共用。
 */
export async function attachNavGuard(
  page: Page,
  collector: EventCollector,
  options: NavGuardOptions,
): Promise<void> {
  await page.route('**/*', async (route) => {
    const req = route.request();
    const config = options.getConfig();
    const explicit = options.isExplicitNavigation?.() ?? false;
    if (
      !explicit &&
      config.navigation !== 'off' &&
      req.isNavigationRequest() &&
      req.frame() === page.mainFrame()
    ) {
      const fromUrl = page.url();
      const targetUrl = req.url();
      if (shouldInterceptNavigation(config.navigation, fromUrl, targetUrl)) {
        collector.markIgnoredFailedRequest(req);
        collector.pushInterceptedNav({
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
    void handlePopupInterception(popup, page, collector, options.getConfig);
  });
}
