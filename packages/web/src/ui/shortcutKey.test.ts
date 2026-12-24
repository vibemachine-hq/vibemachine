import { describe, expect, it } from 'vitest';
import { shortcutKey } from './shortcutKey.js';

const key = (k: string, code: string) => shortcutKey({ key: k, code });

describe('shortcutKey (VM-2623)', () => {
  it('takes the position of a letter or digit of a layout without Latin letters', () => {
    expect(key('л', 'KeyK')).toBe('k'); // Ukrainian, Russian
    expect(key('Л', 'KeyK')).toBe('k');
    expect(key('ξ', 'KeyJ')).toBe('j'); // Greek
    expect(key('ن', 'KeyK')).toBe('k'); // Arabic
    expect(key('۲', 'Digit2')).toBe('2'); // Persian
  });

  it('keeps what a Latin layout types, wherever the key sits', () => {
    expect(key('K', 'KeyK')).toBe('k');
    expect(key('t', 'KeyK')).toBe('t'); // Dvorak
    expect(key('é', 'Digit2')).toBe('é'); // AZERTY
    expect(key('5', 'Digit5')).toBe('5');
  });

  it('leaves named keys and letters without a Latin counterpart alone', () => {
    expect(key('Escape', 'Escape')).toBe('escape');
    expect(key('ж', 'Semicolon')).toBe('ж');
    expect(key('Process', 'KeyK')).toBe('process');
  });
});
