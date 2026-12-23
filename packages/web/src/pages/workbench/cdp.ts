/**
 * A minimal Chrome DevTools Protocol client for the Workbench browser pane (task 166, SPEC §14.1): one WebSocket to
 * a page target through the master's CDP proxy (`/api/v1/browsers/<id>/cdp/devtools/page/<target>`, owner cookie),
 * request/response by id and event listeners. Pure helpers map the owner's pointer and keys on the scaled live view to
 * CDP `Input.*` events.
 */

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

/** What `Page.screencastFrame` reports about the frame (CSS pixels of the page). */
export interface FrameMetadata {
  deviceWidth: number;
  deviceHeight: number;
  pageScaleFactor?: number;
  offsetTop?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

type Listener = (params: Record<string, unknown>) => void;

/** The WebSocket the client needs (the browser's, or a fake in tests). */
export interface SocketLike {
  readyState: number;
  onopen: ((ev: never) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: never) => void) | null;
  onerror: ((ev: never) => void) | null;
  send(data: string): void;
  close(): void;
}

export class CdpSession {
  private next = 1;
  private readonly waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  readonly opened: Promise<void>;
  closed = false;
  onClose: (() => void) | null = null;

  constructor(private readonly socket: SocketLike) {
    this.opened = new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('could not connect to the browser'));
    });
    socket.onmessage = (ev) => this.receive(String(ev.data));
    socket.onclose = () => {
      this.closed = true;
      for (const w of this.waiting.values()) w.fail(new Error('the browser connection closed'));
      this.waiting.clear();
      this.onClose?.();
    };
  }

  private receive(text: string) {
    let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const w = this.waiting.get(msg.id);
      this.waiting.delete(msg.id);
      if (msg.error) w?.fail(new Error(msg.error.message ?? 'CDP error'));
      else w?.ok(msg.result ?? {});
      return;
    }
    if (msg.method) {
      for (const l of this.listeners.get(msg.method) ?? []) l((msg.params ?? {}) as Record<string, unknown>);
    }
  }

  async send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.opened;
    if (this.closed) throw new Error('the browser connection closed');
    const id = this.next++;
    return new Promise<T>((ok, fail) => {
      this.waiting.set(id, { ok: ok as (v: unknown) => void, fail });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Fire and forget (input events): errors are ignored. */
  post(method: string, params: Record<string, unknown> = {}): void {
    this.send(method, params).catch(() => undefined);
  }

  on(method: string, listener: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  close(): void {
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      // already closed
    }
  }
}

/** The master's CDP proxy base of a session (`cdp_path`), as an absolute HTTP URL. */
export function cdpHttp(cdpPath: string, rest: string): string {
  return `${cdpPath.replace(/\/$/, '')}${rest}`;
}

/**
 * The WebSocket URL of a page target. The master rewrites `/json/list` URLs to itself; a target without one (or an
 * unrewritten container address, bug 363) is rebuilt from the proxy path.
 */
export function targetSocketUrl(t: CdpTarget, cdpPath: string, location: { protocol: string; host: string }): string {
  const ws = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const own = t.webSocketDebuggerUrl;
  if (own && own.includes(cdpPath)) return own;
  return `${ws}//${location.host}${cdpPath.replace(/\/$/, '')}/devtools/page/${encodeURIComponent(t.id)}`;
}

/** Page targets only (no service workers, iframes or the browser target), in the browser's order. */
export function pageTargets(list: readonly CdpTarget[]): CdpTarget[] {
  return list.filter((t) => t.type === 'page');
}

/**
 * Tabs in a stable left-to-right order (task 451): Chrome lists the most recently active target first, so a new tab
 * would jump to the left. Known ids keep their place (`order`, updated in place), new ones are appended oldest first.
 */
export function stableTabs(order: string[], pages: readonly CdpTarget[]): CdpTarget[] {
  const live = new Set(pages.map((p) => p.id));
  for (let i = order.length - 1; i >= 0; i--) if (!live.has(order[i]!)) order.splice(i, 1);
  for (const p of [...pages].reverse()) if (!order.includes(p.id)) order.push(p.id);
  return [...pages].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

/** What the owner typed in the URL bar → a URL to navigate to (scheme added; plain words search nothing). */
export function normalizeUrl(input: string): string | null {
  const v = input.trim();
  if (!v) return null;
  if (/^(https?|about|data|file|chrome):/i.test(v)) return v;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i.test(v)) return `http://${v}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/|$)/.test(v)) return `https://${v}`;
  return null;
}

/**
 * A point on the displayed image (`x`, `y` in its CSS box, the frame drawn with `object-contain object-top`)
 * → page CSS coordinates for `Input.dispatchMouseEvent`; null outside the drawn frame.
 */
export function toPagePoint(
  x: number,
  y: number,
  box: { width: number; height: number },
  frame: { width: number; height: number },
  meta: FrameMetadata,
): { x: number; y: number } | null {
  if (!frame.width || !frame.height || !box.width || !box.height) return null;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const drawnW = frame.width * scale;
  const drawnH = frame.height * scale;
  // Drawn with `object-contain object-top`: centred horizontally, at the top.
  const left = (box.width - drawnW) / 2;
  const top = 0;
  const fx = (x - left) / drawnW;
  const fy = (y - top) / drawnH;
  if (fx < 0 || fy < 0 || fx > 1 || fy > 1) return null;
  return { x: Math.round(fx * meta.deviceWidth), y: Math.round(fy * meta.deviceHeight) };
}

/** CDP modifier bit field: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** Mouse button name for CDP from `MouseEvent.button`. */
export function buttonName(button: number): 'left' | 'middle' | 'right' | 'none' {
  return button === 0 ? 'left' : button === 1 ? 'middle' : button === 2 ? 'right' : 'none';
}

/** CDP `clickCount` from `MouseEvent.detail`: 2 selects a word, 3 a line; a press is at least one click, a move none. */
export function clickCount(type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', detail: number): number {
  return type === 'mouseMoved' ? 0 : Math.max(1, detail);
}

/**
 * The keys that paste: Ctrl/Cmd+V (with Shift: as plain text) and Shift+Insert. On a non-Latin layout `key` is that
 * layout's letter, so the physical key counts there.
 */
export function isPasteShortcut(e: {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (e.altKey) return false;
  if (e.key === 'Insert') return e.shiftKey && !e.ctrlKey && !e.metaKey;
  if (e.ctrlKey === e.metaKey) return false;
  return e.key.toLowerCase() === 'v' || (e.code === 'KeyV' && e.key.length === 1 && e.key.charCodeAt(0) > 127);
}

const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

/**
 * `Input.dispatchKeyEvent` params for a DOM key event. Printable characters carry `text` (so they type); Enter
 * types a carriage return like Chrome does; shortcuts with Ctrl/Meta send no text.
 */
export function keyEventParams(
  type: 'keyDown' | 'keyUp',
  e: { key: string; code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
): Record<string, unknown> {
  const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey;
  const code = KEY_CODES[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase().charCodeAt(0) : 0);
  const text = type === 'keyDown' ? (printable ? e.key : e.key === 'Enter' ? '\r' : undefined) : undefined;
  return {
    type: type === 'keyDown' ? (text !== undefined ? 'keyDown' : 'rawKeyDown') : 'keyUp',
    key: e.key,
    code: e.code,
    modifiers: modifiers(e),
    windowsVirtualKeyCode: code,
    nativeVirtualKeyCode: code,
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  };
}
