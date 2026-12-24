import { afterEach, describe, expect, it } from 'vitest';
import { masterNow, noteMasterTime } from './masterClock.js';

const T = Date.parse('2026-12-24T10:00:00.000Z');
const date = 'Thu, 24 Dec 2026 10:00:00 GMT';

afterEach(() => noteMasterTime('POST', date, T));

describe('masterClock (VM-2626)', () => {
  it('follows the Date of an answer to a write, in both directions', () => {
    noteMasterTime('POST', date, T + 120_000);
    expect(masterNow(T + 125_000)).toBe(T + 5000);
    noteMasterTime('PATCH', date, T - 90_000);
    expect(masterNow(T - 90_000)).toBe(T);
  });

  it('ignores a GET (it may be cached), a missing or broken header, and a second or two', () => {
    noteMasterTime('GET', date, T + 120_000);
    noteMasterTime('POST', null, T + 120_000);
    noteMasterTime('POST', 'soon', T + 120_000);
    noteMasterTime('POST', date, T + 1900);
    expect(masterNow(T)).toBe(T);
  });
});
