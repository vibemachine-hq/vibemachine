import { afterEach, describe, expect, it, vi } from 'vitest';
import { fadeIn, resetMainScroll, riseIn, slideFrom } from './motion.js';

function reducedMotion(on: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (q: string) => ({ matches: on && q.includes('reduce'), addEventListener() {}, removeEventListener() {} }) as never,
  );
}

// Unit tests run without a DOM: an element is anything with animate().
function animated() {
  const spy = vi.fn();
  return Object.assign({ animate: spy } as unknown as HTMLElement, { spy });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('slideFrom (VM-1776)', () => {
  it('moves and scales the indicator back to the previous tab', () => {
    expect(slideFrom({ left: 10, width: 40 }, { left: 110, width: 80 })).toBe('translateX(-100px) scaleX(0.5000)');
  });
  it('does nothing when the box did not change or has no width', () => {
    expect(slideFrom({ left: 10, width: 40 }, { left: 10, width: 40 })).toBeNull();
    expect(slideFrom({ left: 10, width: 40 }, { left: 50, width: 0 })).toBeNull();
  });
});

describe('switch animations respect prefers-reduced-motion', () => {
  it('animate normally', () => {
    reducedMotion(false);
    const a = animated();
    const b = animated();
    fadeIn([a]);
    riseIn(b);
    expect(a.spy).toHaveBeenCalledOnce();
    expect(b.spy).toHaveBeenCalledOnce();
  });
  it('are skipped with reduced motion', () => {
    reducedMotion(true);
    const a = animated();
    const b = animated();
    fadeIn([a]);
    riseIn(b);
    expect(a.spy).not.toHaveBeenCalled();
    expect(b.spy).not.toHaveBeenCalled();
  });
});

describe('resetMainScroll', () => {
  it('puts #main back at the top', () => {
    const main = { scrollTop: 300 };
    vi.stubGlobal('document', { getElementById: (id: string) => (id === 'main' ? main : null) });
    resetMainScroll();
    expect(main.scrollTop).toBe(0);
  });
});
