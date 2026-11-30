// Stick-to-bottom by intent (task VM-114): slow upward touch/wheel/keys unpin at once; growth while unpinned or while
// a finger is down never follows; the very end (or a jump) pins again.
import { describe, expect, it } from 'vitest';
import { attachIntent, StickToBottom } from './stick-bottom.js';

const at = (top: number, scrollHeight = 5000, height = 800) => ({ top, height, scrollHeight });

describe('StickToBottom', () => {
  it('a slow upward swipe (1–5 px steps) with rows growing in between never snaps back', () => {
    const s = new StickToBottom();
    let height = 5000;
    let top = height - 800;
    s.scroll(at(top, height));
    s.touchStart(400);
    expect(s.canFollow()).toBe(false); // finger down: nothing scrolls on its own
    for (let i = 1; i <= 20; i++) {
      s.touchMove(400 + i * 3); // finger down → content up
      top -= 3;
      s.scroll(at(top, height));
      height += 40; // a row measured / text streamed meanwhile
      expect(s.canFollow(), `step ${i}`).toBe(false);
    }
    s.touchEnd();
    // Momentum and later growth: still unpinned (only 60 px from where it was, well inside the old 120 px zone).
    s.scroll(at(top - 10, height));
    expect(s.canFollow()).toBe(false);
  });

  it('at the end new content follows; a tap without movement keeps it pinned', () => {
    const s = new StickToBottom();
    s.scroll(at(4200));
    expect(s.canFollow()).toBe(true);
    s.touchStart(300);
    s.touchMove(300);
    s.touchEnd();
    expect(s.canFollow()).toBe(true);
    // Our own follow scroll and a mobile bar collapsing (clientHeight grows, top clamps down) keep it pinned.
    s.expectScroll();
    s.scroll(at(4300, 5100));
    s.scroll(at(4250, 5100, 850));
    expect(s.canFollow()).toBe(true);
  });

  it('wheel up, PageUp/ArrowUp/Home and scrolling up unpin; only the very end or a jump re-pins', () => {
    for (const act of [
      (s: StickToBottom) => s.wheel(-1),
      (s: StickToBottom) => s.key('PageUp'),
      (s: StickToBottom) => s.key('ArrowUp'),
      (s: StickToBottom) => s.key('Home'),
      (s: StickToBottom) => s.scroll(at(4100)),
    ]) {
      const s = new StickToBottom();
      s.scroll(at(4200));
      act(s);
      expect(s.pinned).toBe(false);
    }
    const s = new StickToBottom();
    s.scroll(at(4200));
    s.wheel(-5);
    s.scroll(at(4150));
    s.scroll(at(4190)); // 10 px from the end: not yet
    expect(s.pinned).toBe(false);
    s.wheel(10); // scrolling down does not pin by itself
    expect(s.pinned).toBe(false);
    s.scroll(at(4197)); // within 4 px
    expect(s.pinned).toBe(true);
    s.wheel(-1);
    s.pin(); // "New messages" / "Jump to latest"
    expect(s.canFollow()).toBe(true);
  });

  it('attachIntent wires touch, wheel and keys and cleans up', () => {
    const target = new EventTarget();
    const s = new StickToBottom();
    const off = attachIntent(target, s);
    const touch = (type: string, y?: number) => {
      const e = new Event(type) as Event & { touches: { clientY: number }[] };
      Object.defineProperty(e, 'touches', { value: y === undefined ? [] : [{ clientY: y }] });
      target.dispatchEvent(e);
    };
    touch('touchstart', 100);
    expect(s.touching).toBe(true);
    touch('touchmove', 104);
    expect(s.pinned).toBe(false);
    touch('touchend');
    expect(s.touching).toBe(false);
    s.pin();
    target.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: -3 }));
    expect(s.pinned).toBe(false);
    s.pin();
    // ArrowUp typed in the composer is not a scroll gesture.
    const key = Object.assign(new Event('keydown'), { key: 'ArrowUp' });
    Object.defineProperty(key, 'target', { value: { tagName: 'TEXTAREA' } });
    target.dispatchEvent(key);
    expect(s.pinned).toBe(true);
    off();
    target.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: -3 }));
    expect(s.pinned).toBe(true);
  });
});
