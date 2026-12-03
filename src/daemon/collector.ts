import type { ConsoleMessage, Page, Request, Response } from 'playwright';
import type { ConsoleEntry, ConsoleFilterLevel, NetworkEntry } from '../protocol.js';

const MAX_ENTRIES = 500;

function mapConsoleLevel(type: string): ConsoleEntry['level'] {
  switch (type) {
    case 'error':
      return 'error';
    case 'warning':
      return 'warn';
    case 'info':
      return 'info';
    case 'debug':
      return 'debug';
    default:
      return 'log';
  }
}

export class EventCollector {
  private consoleEntries: ConsoleEntry[] = [];
  private networkEntries: NetworkEntry[] = [];

  attach(page: Page): void {
    page.on('console', (msg: ConsoleMessage) => {
      const loc = msg.location();
      const entry: ConsoleEntry = {
        timestamp: new Date().toISOString(),
        level: mapConsoleLevel(msg.type()),
        text: msg.text(),
      };
      if (loc.url) {
        entry.location = `${loc.url}:${loc.lineNumber}`;
      }
      this.pushConsole(entry);
    });

    page.on('pageerror', (err: Error) => {
      this.pushConsole({
        timestamp: new Date().toISOString(),
        level: 'pageerror',
        text: err.message || String(err),
      });
    });

    page.on('requestfailed', (req: Request) => {
      const failure = req.failure();
      const entry: NetworkEntry = {
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
        failed: true,
      };
      if (failure?.errorText) {
        entry.failureText = failure.errorText;
      }
      this.pushNetwork(entry);
    });

    page.on('response', (res: Response) => {
      const status = res.status();
      const req = res.request();
      this.pushNetwork({
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: res.url(),
        status,
        statusText: res.statusText(),
        resourceType: req.resourceType(),
        failed: status >= 400,
      });
    });
  }

  pushConsole(entry: ConsoleEntry): void {
    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > MAX_ENTRIES) {
      this.consoleEntries.shift();
    }
  }

  pushNetwork(entry: NetworkEntry): void {
    this.networkEntries.push(entry);
    if (this.networkEntries.length > MAX_ENTRIES) {
      this.networkEntries.shift();
    }
  }

  getConsole(level: ConsoleFilterLevel = 'all', clear = false): ConsoleEntry[] {
    const filtered = this.consoleEntries.filter((entry) => {
      if (level === 'all') return true;
      if (level === 'error') return entry.level === 'error' || entry.level === 'pageerror';
      if (level === 'warn') {
        return entry.level === 'warn' || entry.level === 'error' || entry.level === 'pageerror';
      }
      return true;
    });
    if (clear) {
      this.consoleEntries = [];
    }
    return filtered;
  }

  getNetwork(failedOnly = false, clear = false): NetworkEntry[] {
    const filtered = failedOnly
      ? this.networkEntries.filter((entry) => entry.failed)
      : [...this.networkEntries];
    if (clear) {
      this.networkEntries = [];
    }
    return filtered;
  }

  getCounts(): { consoleErrors: number; consoleWarnings: number; networkErrors: number } {
    let consoleErrors = 0;
    let consoleWarnings = 0;
    for (const entry of this.consoleEntries) {
      if (entry.level === 'error' || entry.level === 'pageerror') {
        consoleErrors += 1;
      } else if (entry.level === 'warn') {
        consoleWarnings += 1;
      }
    }
    const networkErrors = this.networkEntries.filter((entry) => entry.failed).length;
    return { consoleErrors, consoleWarnings, networkErrors };
  }

  clearAll(): void {
    this.consoleEntries = [];
    this.networkEntries = [];
  }
}
