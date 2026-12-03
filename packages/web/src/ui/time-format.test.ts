// Times are 24 h everywhere (VM-365): an en-US browser must never get "04:04 AM". Every call that formats an hour uses
// `hourCycle: 'h23'` (or `ui/format.ts`'s helpers, or the en-GB locale, which is 24 h).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clock } from './format.js';

const SRC = join(import.meta.dirname, '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Each `toLocaleTimeString(` / `toLocaleString(` call with its argument text (up to the matching parenthesis). */
function calls(text: string): string[] {
  const out: string[] = [];
  const re = /\.(toLocaleTimeString|toLocaleString)\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    out.push(text.slice(m.index, i));
  }
  return out;
}

describe('24 h times (VM-365)', () => {
  it('no hour is formatted without hourCycle h23 outside the en-GB locale', () => {
    const bad: string[] = [];
    for (const file of files(SRC)) {
      for (const call of calls(readFileSync(file, 'utf8'))) {
        const hours = call.startsWith('.toLocaleTimeString') || /\bhour\b|timeStyle/.test(call);
        if (!hours) continue;
        if (/hourCycle: 'h23'|'en-GB'/.test(call)) continue;
        bad.push(`${relative(SRC, file)}: ${call.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('clock is 24 h in an en-US default locale', () => {
    expect(clock('2026-12-03T22:04:00')).toBe('22:04');
  });
});
