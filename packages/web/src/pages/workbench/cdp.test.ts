// CDP client of the Workbench browser pane (task 166): request/response, events, input mapping.
import { describe, expect, it } from 'vitest';
import {
  CdpSession,
  clickCount,
  isPasteShortcut,
  keyEventParams,
  modifiers,
  normalizeUrl,
  pageTargets,
  stableTabs,
  targetSocketUrl,
  toPagePoint,
  type CdpTarget,
  type SocketLike,
} from './cdp.js';

function fakeSocket() {
  const sent: { id: number; method: string; params: unknown }[] = [];
  const s: SocketLike & { sent: typeof sent; emit(msg: unknown): void; open(): void; drop(): void } = {
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    sent,
    send: (d: string) => void sent.push(JSON.parse(d) as (typeof sent)[number]),
    close: () => s.drop(),
    emit: (msg) => s.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent),
    open: () => s.onopen?.(undefined as never),
    drop: () => s.onclose?.(undefined as never),
  };
  return s;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('CdpSession', () => {
  it('sends after open, matches answers by id, rejects CDP errors, delivers events', async () => {
    const sock = fakeSocket();
    const cdp = new CdpSession(sock);
    const a = cdp.send('Page.enable');
    const b = cdp.send('Page.navigate', { url: 'https://example.org' });
    sock.open();
    await flush();
    expect(sock.sent.map((m) => m.method)).toEqual(['Page.enable', 'Page.navigate']);
    sock.emit({ id: sock.sent[1]!.id, error: { message: 'Cannot navigate to invalid URL' } });
    sock.emit({ id: sock.sent[0]!.id, result: {} });
    await expect(a).resolves.toEqual({});
    await expect(b).rejects.toThrow('Cannot navigate to invalid URL');
    const frames: unknown[] = [];
    const off = cdp.on('Page.screencastFrame', (p) => frames.push(p.sessionId));
    sock.emit({ method: 'Page.screencastFrame', params: { sessionId: 7 } });
    off();
    sock.emit({ method: 'Page.screencastFrame', params: { sessionId: 8 } });
    expect(frames).toEqual([7]);
  });

  it('a closed connection fails what is pending and later sends', async () => {
    const sock = fakeSocket();
    const cdp = new CdpSession(sock);
    let closed = false;
    cdp.onClose = () => (closed = true);
    sock.open();
    const p = cdp.send('Page.reload');
    await flush();
    sock.drop();
    await expect(p).rejects.toThrow('closed');
    await expect(cdp.send('Page.reload')).rejects.toThrow('closed');
    expect(closed).toBe(true);
  });
});

describe('cdp helpers', () => {
  it('page targets and their WebSocket through the proxy', () => {
    const list = [
      { id: 'A', type: 'page', title: 'Shop', url: 'http://x/' },
      { id: 'W', type: 'service_worker', title: '', url: '' },
      {
        id: 'B',
        type: 'page',
        title: '',
        url: 'about:blank',
        webSocketDebuggerUrl: 'ws://172.17.0.9:9222/devtools/page/B',
      },
    ];
    const pages = pageTargets(list);
    expect(pages.map((t) => t.id)).toEqual(['A', 'B']);
    const loc = { protocol: 'http:', host: '10.0.1.140:3100' };
    const path = '/api/v1/browsers/01BR/cdp';
    expect(targetSocketUrl(pages[0]!, path, loc)).toBe('ws://10.0.1.140:3100/api/v1/browsers/01BR/cdp/devtools/page/A');
    // An unrewritten container address (bug 363) is not used.
    expect(targetSocketUrl(pages[1]!, path, loc)).toBe('ws://10.0.1.140:3100/api/v1/browsers/01BR/cdp/devtools/page/B');
    const rewritten = { ...pages[1]!, webSocketDebuggerUrl: 'wss://vm.lan/api/v1/browsers/01BR/cdp/devtools/page/B' };
    expect(targetSocketUrl(rewritten, path, { protocol: 'https:', host: 'vm.lan' })).toBe(
      'wss://vm.lan/api/v1/browsers/01BR/cdp/devtools/page/B',
    );
  });

  it('URL bar input', () => {
    expect(normalizeUrl('example.org/a')).toBe('https://example.org/a');
    expect(normalizeUrl('localhost:8080')).toBe('http://localhost:8080');
    expect(normalizeUrl('10.0.1.40:21/x')).toBe('http://10.0.1.40:21/x');
    expect(normalizeUrl('about:blank')).toBe('about:blank');
    expect(normalizeUrl('http://a')).toBe('http://a');
    expect(normalizeUrl('just words')).toBeNull();
    expect(normalizeUrl('  ')).toBeNull();
  });

  it('pointer on the letterboxed view → page coordinates', () => {
    // A 1280×800 frame drawn into a 640×640 box: scale 0.5, 400 px tall at the top, a 240 px bar below.
    const box = { width: 640, height: 640 };
    const frame = { width: 1280, height: 800 };
    const meta = { deviceWidth: 1280, deviceHeight: 800 };
    expect(toPagePoint(320, 200, box, frame, meta)).toEqual({ x: 640, y: 400 });
    expect(toPagePoint(0, 0, box, frame, meta)).toEqual({ x: 0, y: 0 });
    expect(toPagePoint(10, 500, box, frame, meta)).toBeNull();
    // A device-pixel frame (2×) maps to CSS pixels of the page.
    expect(toPagePoint(320, 200, box, { width: 2560, height: 1600 }, meta)).toEqual({ x: 640, y: 400 });
  });

  it('clicks: the count of the event (a double click selects a word), none for a move', () => {
    expect(clickCount('mousePressed', 1)).toBe(1);
    expect(clickCount('mousePressed', 2)).toBe(2);
    expect(clickCount('mouseReleased', 3)).toBe(3);
    expect(clickCount('mousePressed', 0)).toBe(1);
    expect(clickCount('mouseMoved', 2)).toBe(0);
  });

  it('paste shortcuts: Ctrl/Cmd+V, with Shift, Shift+Insert, non-Latin layouts; nothing else', () => {
    const k = (key: string, code: string, mods: string) => ({
      key,
      code,
      altKey: mods.includes('a'),
      ctrlKey: mods.includes('c'),
      metaKey: mods.includes('m'),
      shiftKey: mods.includes('s'),
    });
    expect(isPasteShortcut(k('v', 'KeyV', 'c'))).toBe(true);
    expect(isPasteShortcut(k('v', 'KeyV', 'm'))).toBe(true);
    expect(isPasteShortcut(k('V', 'KeyV', 'cs'))).toBe(true);
    expect(isPasteShortcut(k('м', 'KeyV', 'c'))).toBe(true);
    expect(isPasteShortcut(k('Insert', 'Insert', 's'))).toBe(true);
    expect(isPasteShortcut(k('v', 'KeyV', ''))).toBe(false);
    expect(isPasteShortcut(k('Insert', 'Insert', ''))).toBe(false);
    expect(isPasteShortcut(k('Insert', 'Insert', 'c'))).toBe(false);
    expect(isPasteShortcut(k('c', 'KeyC', 'c'))).toBe(false);
    expect(isPasteShortcut(k('v', 'KeyV', 'ca'))).toBe(false);
    // Dvorak: the physical V key types k.
    expect(isPasteShortcut(k('k', 'KeyV', 'c'))).toBe(false);
  });

  it('keys: printable text, Enter, shortcuts without text, modifiers', () => {
    const k = (
      key: string,
      code: string,
      mods: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>> = {},
    ) => ({
      key,
      code,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      ...mods,
    });
    expect(keyEventParams('keyDown', k('ж', 'Semicolon'))).toMatchObject({ type: 'keyDown', text: 'ж' });
    expect(keyEventParams('keyDown', k('Enter', 'Enter'))).toMatchObject({
      type: 'keyDown',
      text: '\r',
      windowsVirtualKeyCode: 13,
    });
    expect(keyEventParams('keyDown', k('a', 'KeyA', { ctrlKey: true }))).toMatchObject({
      type: 'rawKeyDown',
      modifiers: 2,
    });
    expect(keyEventParams('keyDown', k('a', 'KeyA', { ctrlKey: true }))).not.toHaveProperty('text');
    expect(keyEventParams('keyDown', k('ArrowLeft', 'ArrowLeft'))).toMatchObject({
      type: 'rawKeyDown',
      windowsVirtualKeyCode: 37,
    });
    expect(keyEventParams('keyUp', k('a', 'KeyA'))).toMatchObject({ type: 'keyUp' });
    expect(modifiers({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: true })).toBe(13);
  });
});

describe('stable tab order (task 451)', () => {
  const t = (id: string) => ({ id, type: 'page', title: id, url: `https://${id}` }) as CdpTarget;
  it('appends new tabs at the right although Chrome lists the newest first', () => {
    const order: string[] = [];
    expect(stableTabs(order, [t('b'), t('a')]).map((x) => x.id)).toEqual(['a', 'b']);
    expect(stableTabs(order, [t('c'), t('a'), t('b')]).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    // A closed tab leaves; the others keep their places.
    expect(stableTabs(order, [t('c'), t('b')]).map((x) => x.id)).toEqual(['b', 'c']);
  });
});
