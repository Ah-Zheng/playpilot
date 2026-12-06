import type { Locator, Page } from 'playwright';
import { shortenUrl, truncateText } from '../format.js';
import type { SnapshotData, SnapshotElement, SnapshotOptions } from '../protocol.js';

const REF_ATTR = 'data-playpilot-ref';
const REF_PATTERN = /^@(e\d+)$/;

/** 將 snapshot 的 scope 參數（@eN 或 CSS selector）轉為 querySelector 可用的 selector */
export function scopeToSelector(scope: string): string {
  const trimmed = scope.trim();
  const match = REF_PATTERN.exec(trimmed);
  return match && match[1] ? `[${REF_ATTR}="${match[1]}"]` : trimmed;
}

export async function captureSnapshot(page: Page, options: SnapshotOptions = {}): Promise<SnapshotData> {
  const interactiveOnly = options.interactiveOnly ?? false;
  const viewportOnly = options.viewportOnly ?? false;
  const limit = options.limit && options.limit > 0 ? Math.floor(options.limit) : 0;
  const scope = options.scope?.trim() || undefined;

  const result = await page.evaluate(
    ({ attr, onlyInteractive, onlyViewport, maxItems, scopeSelector }) => {
      // 需在清除舊編號前解析 scope，才能支援以 @eN 指定範圍
      let root: ParentNode = document;
      if (scopeSelector) {
        let found: Element | null;
        try {
          found = document.querySelector(scopeSelector);
        } catch {
          return { error: `scope 不是合法的 CSS selector：${scopeSelector}` };
        }
        if (!found) {
          return { error: `找不到 scope 元素：${scopeSelector}，請確認 selector 或重新執行 playpilot snapshot` };
        }
        root = found;
      }

      // 清除舊編號
      for (const prev of document.querySelectorAll(`[${attr}]`)) {
        prev.removeAttribute(attr);
      }

      const interactiveSelector = [
        'a[href]',
        'button',
        'input:not([type="hidden"])',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="textbox"]',
        '[role="searchbox"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="switch"]',
        '[role="combobox"]',
        '[role="menuitem"]',
        '[role="tab"]',
        '[tabindex]:not([tabindex="-1"])',
      ].join(',');

      const structuralSelector = 'h1,h2,h3,h4,h5,h6,[role="heading"],[role="alert"],[role="status"]';
      const query = onlyInteractive ? interactiveSelector : `${interactiveSelector},${structuralSelector}`;

      const isVisible = (el: Element): boolean => {
        const htmlEl = el as HTMLElement;
        const style = window.getComputedStyle(htmlEl);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = htmlEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (onlyViewport) {
          return (
            rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth
          );
        }
        return true;
      };

      const inferRole = (el: Element): string => {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        if (tag === 'a') return 'link';
        if (tag === 'button') return 'button';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') return 'combobox';
        if (tag === 'input') {
          const type = (el.getAttribute('type') || 'text').toLowerCase();
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
          return 'textbox';
        }
        if (/^h[1-6]$/.test(tag)) return `heading`;
        return tag;
      };

      const labelByFor = new Map<string, string>();
      for (const label of document.querySelectorAll('label[for]')) {
        const targetId = label.getAttribute('for');
        const labelText = label.textContent?.trim();
        if (targetId && labelText && !labelByFor.has(targetId)) {
          labelByFor.set(targetId, labelText);
        }
      }

      const inferName = (el: Element): string => {
        const ariaLabel = el.getAttribute('aria-label')?.trim();
        if (ariaLabel) return ariaLabel;

        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const parts = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
            .filter(Boolean);
          if (parts.length > 0) return parts.join(' ');
        }

        const id = el.getAttribute('id');
        if (id) {
          const labelText = labelByFor.get(id);
          if (labelText) return labelText;
        }

        const placeholder = el.getAttribute('placeholder')?.trim();
        if (placeholder) return placeholder;

        const title = el.getAttribute('title')?.trim();
        if (title) return title;

        const text = (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim();
        if (text) return text.slice(0, 100);

        if (el instanceof HTMLInputElement && el.type !== 'password' && el.value) {
          return el.value.slice(0, 80);
        }

        return '';
      };

      const results: SnapshotElement[] = [];
      const pendingRefs: Array<[Element, string]> = [];
      let counter = 0;
      let total = 0;

      for (const el of root.querySelectorAll(query)) {
        if (!isVisible(el)) continue;
        const interactive = onlyInteractive || el.matches(interactiveSelector);
        // 超過上限且為互動元素時直接計數，略過昂貴的 inferName（含 innerText）
        if (maxItems > 0 && counter >= maxItems) {
          if (interactive || inferName(el)) {
            total += 1;
          }
          continue;
        }
        const name = inferName(el);
        if (!interactive && !name) continue;

        total += 1;
        counter += 1;
        const rawRef = `e${counter}`;
        pendingRefs.push([el, rawRef]);

        const tag = el.tagName.toLowerCase();
        const item: SnapshotElement = {
          ref: `@${rawRef}`,
          role: inferRole(el),
          name,
          tag,
          interactive,
        };

        if (el instanceof HTMLInputElement) {
          item.inputType = el.type;
          if (el.type === 'checkbox' || el.type === 'radio') {
            item.checked = el.checked;
          } else if (el.type !== 'password' && el.value) {
            item.value = el.value.slice(0, 80);
          }
          if (el.disabled) item.disabled = true;
        } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          if (el.value) item.value = el.value.slice(0, 80);
          if (el.disabled) item.disabled = true;
        } else if (el instanceof HTMLButtonElement) {
          if (el.disabled) item.disabled = true;
        } else if (el instanceof HTMLAnchorElement) {
          const href = el.getAttribute('href');
          if (href) item.href = href;
        }

        results.push(item);
      }

      // 批次寫入 ref 屬性，避免與迴圈內的版面讀取交錯造成 Layout Thrashing
      for (const [el, rawRef] of pendingRefs) {
        el.setAttribute(attr, rawRef);
      }

      return { elements: results, total };
    },
    {
      attr: REF_ATTR,
      onlyInteractive: interactiveOnly,
      onlyViewport: viewportOnly,
      maxItems: limit,
      scopeSelector: scope ? scopeToSelector(scope) : '',
    },
  );

  if ('error' in result) {
    throw new Error(result.error);
  }

  const data: SnapshotData = {
    url: page.url(),
    title: await page.title(),
    interactiveOnly,
    viewportOnly,
    total: result.total,
    elements: result.elements,
  };
  if (scope) data.scope = scope;
  return data;
}

export async function resolveLocator(page: Page, target: string): Promise<Locator> {
  const match = REF_PATTERN.exec(target.trim());
  if (match && match[1]) {
    const locator = page.locator(`[${REF_ATTR}="${match[1]}"]`);
    const count = await locator.count();
    if (count === 0) {
      throw new Error(`找不到元素 ${target}，頁面可能已變更，請先重新執行 playpilot snapshot`);
    }
    return locator.first();
  }
  return page.locator(target).first();
}

const TEXT_NAME_MAX = 50;
const TEXT_VALUE_MAX = 40;
const TEXT_HREF_MAX = 60;

export interface SnapshotTextOptions {
  /** 不截斷名稱與 href（預設會截斷以節省 Token） */
  full?: boolean;
}

export function formatSnapshotText(data: SnapshotData, options: SnapshotTextOptions = {}): string {
  const full = options.full ?? false;
  const clip = (text: string, max: number): string => (full ? text : truncateText(text, max));

  const filters: string[] = [];
  if (data.interactiveOnly) filters.push('僅可互動元素');
  if (data.viewportOnly) filters.push('僅視窗內');
  if (data.scope) filters.push(`範圍 ${data.scope}`);
  const countPart =
    data.total > data.elements.length ? `${data.elements.length}/${data.total}` : String(data.elements.length);

  const lines: string[] = [
    `URL: ${data.url}`,
    `標題: ${data.title || '(無)'}`,
    `元素數量: ${countPart}${filters.length > 0 ? ` (${filters.join('、')})` : ''}`,
  ];
  for (const el of data.elements) {
    const extras: string[] = [];
    if (el.inputType && el.role === 'textbox') extras.push(`type=${el.inputType}`);
    if (el.value !== undefined) extras.push(`value=${JSON.stringify(clip(el.value, TEXT_VALUE_MAX))}`);
    if (el.checked !== undefined) extras.push(`checked=${el.checked}`);
    if (el.href) extras.push(`href=${full ? el.href : shortenUrl(el.href, TEXT_HREF_MAX)}`);
    if (el.disabled) extras.push('disabled');
    const namePart = el.name ? ` ${JSON.stringify(clip(el.name, TEXT_NAME_MAX))}` : '';
    const extraPart = extras.length > 0 ? ` (${extras.join(', ')})` : '';
    lines.push(`${el.ref} [${el.role}]${namePart}${extraPart}`);
  }
  const omitted = data.total - data.elements.length;
  if (omitted > 0) {
    lines.push(`…另有 ${omitted} 個元素未列出，可用 --scope <selector|@eN>、--viewport 縮小範圍，或 --limit 0 取得全部`);
  }
  return lines.join('\n');
}
