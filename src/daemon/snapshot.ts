import type { Locator, Page } from 'playwright';
import type { SnapshotData, SnapshotElement } from '../protocol.js';

const REF_ATTR = 'data-playpilot-ref';
const REF_PATTERN = /^@(e\d+)$/;

export async function captureSnapshot(page: Page, interactiveOnly = false): Promise<SnapshotData> {
  const elements = await page.evaluate(
    ({ attr, onlyInteractive }) => {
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
        return rect.width > 0 && rect.height > 0;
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
          const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
          const labelText = label?.textContent?.trim();
          if (labelText) return labelText;
        }

        const placeholder = el.getAttribute('placeholder')?.trim();
        if (placeholder) return placeholder;

        const title = el.getAttribute('title')?.trim();
        if (title) return title;

        const text = (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim();
        if (text) return text.slice(0, 100);

        if (el instanceof HTMLInputElement && el.value) {
          return el.value.slice(0, 80);
        }

        return '';
      };

      const results: SnapshotElement[] = [];
      let counter = 0;

      for (const el of document.querySelectorAll(query)) {
        if (!isVisible(el)) continue;
        const interactive = el.matches(interactiveSelector);
        const name = inferName(el);
        if (!interactive && !name) continue;

        counter += 1;
        const rawRef = `e${counter}`;
        el.setAttribute(attr, rawRef);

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

      return results;
    },
    { attr: REF_ATTR, onlyInteractive: interactiveOnly },
  );

  return {
    url: page.url(),
    title: await page.title(),
    interactiveOnly,
    elements,
  };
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

export function formatSnapshotText(data: SnapshotData): string {
  const lines: string[] = [
    `URL: ${data.url}`,
    `標題: ${data.title || '(無)'}`,
    `元素數量: ${data.elements.length}${data.interactiveOnly ? ' (僅可互動元素)' : ''}`,
  ];
  for (const el of data.elements) {
    const extras: string[] = [];
    if (el.inputType && el.role === 'textbox') extras.push(`type=${el.inputType}`);
    if (el.value !== undefined) extras.push(`value=${JSON.stringify(el.value)}`);
    if (el.checked !== undefined) extras.push(`checked=${el.checked}`);
    if (el.href) extras.push(`href=${el.href}`);
    if (el.disabled) extras.push('disabled');
    const namePart = el.name ? ` ${JSON.stringify(el.name)}` : '';
    const extraPart = extras.length > 0 ? ` (${extras.join(', ')})` : '';
    lines.push(`${el.ref} [${el.role}]${namePart}${extraPart}`);
  }
  return lines.join('\n');
}
