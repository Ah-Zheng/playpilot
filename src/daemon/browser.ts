import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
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
  type ConsoleEntry,
  type ConsoleFilterLevel,
  type EvalData,
  type NetworkEntry,
  type OpenData,
  type ScreenshotData,
  type SnapshotData,
  type StatusData,
  type WaitUntilState,
} from '../protocol.js';
import { EventCollector } from './collector.js';
import { captureSnapshot, resolveLocator } from './snapshot.js';

export interface LaunchOptions {
  headed: boolean;
  authProfile?: string;
}

export class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private headed = false;
  private readonly collector = new EventCollector();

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
    this.page = await this.context.newPage();
    this.collector.clearAll();
    this.collector.attach(this.page);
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
    this.browser = await chromium.launch({ headless: !options.headed });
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

  async open(url: string, waitUntil: WaitUntilState = 'load'): Promise<OpenData> {
    const page = this.ensurePage();
    const before = this.collector.getCounts();
    const response = await page.goto(url, { waitUntil, timeout: 30_000 });
    const after = this.collector.getCounts();
    return {
      url: page.url(),
      title: await page.title(),
      status: response ? response.status() : null,
      newConsoleErrors: Math.max(0, after.consoleErrors - before.consoleErrors),
      newNetworkErrors: Math.max(0, after.networkErrors - before.networkErrors),
    };
  }

  async snapshot(interactiveOnly = false): Promise<SnapshotData> {
    const page = this.ensurePage();
    return captureSnapshot(page, interactiveOnly);
  }

  async click(target: string): Promise<ActionResultData> {
    return this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      await locator.click({ timeout: 15_000 });
    });
  }

  async fill(target: string, value: string): Promise<ActionResultData> {
    return this.withActionSummary(async (page) => {
      const locator = await resolveLocator(page, target);
      await locator.fill(value, { timeout: 15_000 });
    });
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

  async screenshot(targetPath?: string, fullPage = false): Promise<ScreenshotData> {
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
    await page.screenshot({ path: outputPath, fullPage });
    return {
      path: outputPath,
      url: page.url(),
      fullPage,
    };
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

  async status(): Promise<StatusData> {
    const page = this.ensurePage();
    const counts = this.collector.getCounts();
    return {
      running: true,
      pid: process.pid,
      headed: this.headed,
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
