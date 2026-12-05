import type { FullResult, Reporter, TestCase, TestError, TestResult } from '@playwright/test/reporter';

interface CompactTestEntry {
  title: string;
  file: string;
  status: TestResult['status'];
  durationMs: number;
  error?: string;
  attachments?: Array<{ name: string; path: string }>;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

export default class CompactReporter implements Reporter {
  private readonly jsonMode: boolean;
  private readonly entries: CompactTestEntry[] = [];
  private readonly globalErrors: string[] = [];
  private startedAt = 0;

  constructor(options?: { json?: boolean }) {
    this.jsonMode = options?.json ?? process.env['PLAYPILOT_TEST_JSON'] === '1';
  }

  onBegin(): void {
    this.startedAt = Date.now();
  }

  onError(error: TestError): void {
    const rawMsg = error.stack ?? error.message ?? error.value ?? '未知執行錯誤';
    const cleaned = stripAnsi(rawMsg).trim();
    this.globalErrors.push(cleaned);
    if (!this.jsonMode) {
      process.stderr.write(`錯誤: ${cleaned}\n`);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const titlePath = test.titlePath().filter((part) => part.length > 0);
    const title = titlePath.join(' › ');
    const entry: CompactTestEntry = {
      title,
      file: test.location.file,
      status: result.status,
      durationMs: result.duration,
    };

    if (result.errors.length > 0) {
      const firstErr = result.errors[0];
      const rawMsg = firstErr?.message ?? firstErr?.value ?? '未知錯誤';
      entry.error = stripAnsi(rawMsg).trim();
    }

    const fileAttachments = result.attachments
      .filter((att): att is typeof att & { path: string } => typeof att.path === 'string' && att.path.length > 0)
      .map((att) => ({ name: att.name, path: att.path }));
    if (fileAttachments.length > 0) {
      entry.attachments = fileAttachments;
    }

    this.entries.push(entry);

    if (!this.jsonMode) {
      const badge =
        result.status === 'passed'
          ? 'PASS'
          : result.status === 'skipped'
            ? 'SKIP'
            : 'FAIL';
      process.stdout.write(`[${badge}] ${title} (${result.duration}ms)\n`);
      if (entry.error) {
        const lines = entry.error.split('\n').slice(0, 8);
        for (const line of lines) {
          process.stdout.write(`  ${line}\n`);
        }
      }
      if (result.status !== 'passed' && entry.attachments) {
        for (const att of entry.attachments) {
          process.stdout.write(`  附件(${att.name}): ${att.path}\n`);
        }
      }
    }
  }

  onEnd(result: FullResult): void {
    const durationMs = Date.now() - this.startedAt;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const entry of this.entries) {
      if (entry.status === 'passed') passed += 1;
      else if (entry.status === 'skipped') skipped += 1;
      else failed += 1;
    }

    if (this.jsonMode) {
      const payload: Record<string, unknown> = {
        ok: result.status === 'passed' && failed === 0 && this.globalErrors.length === 0,
        status: result.status,
        passed,
        failed,
        skipped,
        durationMs,
        tests: this.entries,
      };
      if (this.globalErrors.length > 0) {
        payload['errors'] = this.globalErrors;
      }
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      process.stdout.write(
        `\n測試總結: 通過 ${passed}、失敗 ${failed}、跳過 ${skipped}（耗時 ${durationMs}ms）\n`,
      );
    }
  }
}
