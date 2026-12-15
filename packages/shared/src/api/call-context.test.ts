import { describe, expect, it } from 'vitest';
import { decodeCallContext, encodeCallContext } from './call-context.js';

describe('call context header (VM-1767)', () => {
  it('round-trips why, command and title (non-Latin text too); nothing said → no header', () => {
    const v = encodeCallContext({ why: 'Grund: Überlauf — 并行', command: 'vibem config set a 1', title: ' ' });
    expect(v).toMatch(/^[\x21-\x7e]+$/); // a valid header value
    expect(decodeCallContext(v)).toEqual({ why: 'Grund: Überlauf — 并行', command: 'vibem config set a 1' });
    expect(encodeCallContext({ why: '  ' })).toBeUndefined();
  });

  it('malformed values count as nothing said; long texts are cut', () => {
    expect(decodeCallContext('%E0%A4%A')).toEqual({});
    expect(decodeCallContext(encodeURIComponent('[1]'))).toEqual({});
    expect(decodeCallContext(encodeURIComponent('{"why":5,"title":"t"}'))).toEqual({ title: 't' });
    expect(decodeCallContext(undefined)).toEqual({});
    expect(decodeCallContext(encodeCallContext({ why: 'x'.repeat(5000) }))!.why).toHaveLength(2000);
  });

  it('stays small in bytes for long non-ASCII text and never splits a character (VM-2006)', () => {
    const cjk = '交接说明：测试已全部通过，'.repeat(400);
    const emoji = '🚀'.repeat(3000);
    const header = encodeCallContext({ why: cjk, command: emoji, title: cjk })!;
    expect(header.length).toBeLessThan(8 * 1024);
    const back = decodeCallContext(header);
    expect(back.why!.endsWith('…')).toBe(true);
    expect(cjk.startsWith(back.why!.slice(0, -1))).toBe(true);
    expect(Array.from(back.command!.slice(0, -1)).every((c) => c === '🚀')).toBe(true);
  });
});
