import crypto from 'node:crypto';
import type { Locator, Page } from 'playwright';

/** 假游標覆蓋層的自訂元素標籤（截圖時以 CSS 隱藏） */
export const CURSOR_TAG = 'playpilot-cursor';
/** 截圖標記的自訂元素標籤（截圖後立即移除） */
export const MARKER_TAG = 'playpilot-marker';

const CURSOR_MOVE_MS = 350;
const LOCATE_TIMEOUT_MS = 2_000;
const FAST_LOCATE_TIMEOUT_MS = 250;

/** click 會顯示點擊波紋；move 只移動游標（如 hover） */
export type PointerKind = 'click' | 'move';

/** 最後一次互動的位置：x/y 為 viewport 座標，pageX/pageY 為文件座標 */
export interface ActionPoint {
  x: number;
  y: number;
  pageX: number;
  pageY: number;
  url: string;
}

interface CursorRenderArgs {
  tag: string;
  x: number;
  y: number;
  kind: PointerKind;
  animate: boolean;
  moveMs: number;
}

/** 於頁面內執行：視需要畫出／移動假游標，並回傳當下捲動位移（須自包含，會被序列化） */
function renderCursorInPage(args: CursorRenderArgs): Promise<{ scrollX: number; scrollY: number }> {
  const scroll = { scrollX: window.scrollX, scrollY: window.scrollY };
  const root = document.documentElement;
  if (!args.animate || !root) {
    return Promise.resolve(scroll);
  }

  // 只用 DOM API 與 CSSOM 設定樣式，避免被頁面 CSP / Trusted Types 擋下
  let host = document.querySelector(args.tag) as HTMLElement | null;
  let pointer: HTMLElement | null = null;
  let isNew = false;
  if (host?.shadowRoot) {
    pointer = host.shadowRoot.getElementById('pointer');
  }
  if (!host || !pointer) {
    host?.remove();
    isNew = true;
    host = document.createElement(args.tag);
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '0',
      height: '0',
      zIndex: '2147483647',
      pointerEvents: 'none',
    });
    const shadow = host.attachShadow({ mode: 'open' });
    pointer = document.createElement('div');
    pointer.id = 'pointer';
    Object.assign(pointer.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '24px',
      height: '24px',
      pointerEvents: 'none',
      filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.4))',
    });
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '24');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', 'M2 2 L2 19 L6.5 14.5 L10 22 L13 20.6 L9.6 13.2 L16 13.2 Z');
    path.setAttribute('fill', '#111');
    path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '1.5');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    pointer.appendChild(svg);
    shadow.appendChild(pointer);
    root.appendChild(host);
  }

  const shadow = host.shadowRoot as ShadowRoot;
  const cursor = pointer as HTMLElement;
  // 箭頭尖端位於 SVG 的 (2,2)
  const toTransform = (x: number, y: number): string => `translate(${x - 2}px, ${y - 2}px)`;
  const target = toTransform(args.x, args.y);

  if (isNew) {
    cursor.style.transition = 'none';
    cursor.style.transform = toTransform(window.innerWidth / 2, window.innerHeight / 2);
    cursor.getBoundingClientRect();
  }
  const moved = cursor.style.transform !== target;
  cursor.style.transition = `transform ${args.moveMs}ms ease-in-out`;
  cursor.style.transform = target;

  const showRipple = (): void => {
    if (args.kind !== 'click') return;
    const ripple = document.createElement('div');
    Object.assign(ripple.style, {
      position: 'fixed',
      left: `${args.x - 14}px`,
      top: `${args.y - 14}px`,
      width: '28px',
      height: '28px',
      boxSizing: 'border-box',
      borderRadius: '50%',
      border: '2px solid rgba(239,68,68,0.9)',
      background: 'rgba(239,68,68,0.25)',
      transform: 'scale(0.4)',
      opacity: '1',
      pointerEvents: 'none',
      transition: 'transform 450ms ease-out, opacity 450ms ease-out',
    });
    shadow.insertBefore(ripple, cursor);
    ripple.getBoundingClientRect();
    ripple.style.transform = 'scale(1.8)';
    ripple.style.opacity = '0';
    setTimeout(() => ripple.remove(), 500);
  };

  return new Promise((resolve) => {
    setTimeout(
      () => {
        showRipple();
        resolve(scroll);
      },
      moved ? args.moveMs : 0,
    );
  });
}

/**
 * 取得目標元素中心點；animate 為 true 時同步在頁面上播放假游標動畫。
 * 全程 best effort：任何失敗都回傳 null，不影響後續真正的動作。
 */
export async function trackPointer(
  page: Page,
  locator: Locator,
  kind: PointerKind,
  animate: boolean,
): Promise<ActionPoint | null> {
  try {
    if (!animate) {
      // 非動畫模式（如預設 headless）避免前置 scroll 與 2 秒阻塞，以單次短逾時 evaluate 取得中心座標
      const pos = await locator.evaluate(
        (el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return null;
          return {
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            scrollX: window.scrollX,
            scrollY: window.scrollY,
          };
        },
        undefined,
        { timeout: FAST_LOCATE_TIMEOUT_MS },
      );
      if (!pos) return null;
      return {
        x: pos.x,
        y: pos.y,
        pageX: pos.x + pos.scrollX,
        pageY: pos.y + pos.scrollY,
        url: page.url(),
      };
    }

    await locator.scrollIntoViewIfNeeded({ timeout: LOCATE_TIMEOUT_MS });
    const box = await locator.boundingBox({ timeout: LOCATE_TIMEOUT_MS });
    if (!box) return null;
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const { scrollX, scrollY } = await page.evaluate(renderCursorInPage, {
      tag: CURSOR_TAG,
      x,
      y,
      kind,
      animate,
      moveMs: CURSOR_MOVE_MS,
    });
    return { x, y, pageX: x + scrollX, pageY: y + scrollY, url: page.url() };
  } catch {
    return null;
  }
}

/** 於頁面內執行：在文件座標畫上紅圈標記（須自包含，會被序列化） */
function drawMarkerInPage(args: { tag: string; markerId: string; pageX: number; pageY: number }): void {
  const root = document.documentElement;
  if (!root) return;
  const marker = document.createElement(args.tag);
  marker.setAttribute('aria-hidden', 'true');
  marker.setAttribute('data-marker-id', args.markerId);
  const size = 30;
  Object.assign(marker.style, {
    position: 'absolute',
    left: `${args.pageX - size / 2}px`,
    top: `${args.pageY - size / 2}px`,
    width: `${size}px`,
    height: `${size}px`,
    boxSizing: 'border-box',
    borderRadius: '50%',
    border: '3px solid #ef4444',
    boxShadow: '0 0 0 2px #fff, inset 0 0 0 2px #fff',
    background: 'rgba(239,68,68,0.18)',
    zIndex: '2147483647',
    pointerEvents: 'none',
    display: 'block',
    margin: '0',
    padding: '0',
  });
  const dot = document.createElement('div');
  Object.assign(dot.style, {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: '6px',
    height: '6px',
    marginLeft: '-3px',
    marginTop: '-3px',
    borderRadius: '50%',
    background: '#ef4444',
  });
  marker.appendChild(dot);
  root.appendChild(marker);
}

function removeMarkerInPage(args: { tag: string; markerId: string }): void {
  for (const el of document.querySelectorAll(args.tag)) {
    if (el.getAttribute('data-marker-id') === args.markerId) {
      el.remove();
    }
  }
}

/** 最後互動位置是否仍適用於目前頁面（導覽或 URL 變更後即失效） */
export function isPointApplicable(point: ActionPoint | null, currentUrl: string): point is ActionPoint {
  return point !== null && point.url === currentUrl;
}

/** 在截圖期間畫上最後互動位置標記，回傳是否有成功標記 */
export async function withActionMarker<T>(
  page: Page,
  point: ActionPoint | null,
  capture: () => Promise<T>,
): Promise<{ result: T; marked: boolean }> {
  let marked = false;
  let markerId: string | null = null;
  if (isPointApplicable(point, page.url())) {
    markerId = crypto.randomUUID();
    try {
      await page.evaluate(drawMarkerInPage, {
        tag: MARKER_TAG,
        markerId,
        pageX: point.pageX,
        pageY: point.pageY,
      });
      marked = true;
    } catch {
      marked = false;
    }
  }
  try {
    return { result: await capture(), marked };
  } finally {
    if (markerId !== null) {
      await page.evaluate(removeMarkerInPage, { tag: MARKER_TAG, markerId }).catch(() => {});
    }
  }
}

/** 截圖時隱藏假游標，避免干擾畫面判讀 */
export const HIDE_CURSOR_STYLE = `${CURSOR_TAG} { display: none !important; }`;
