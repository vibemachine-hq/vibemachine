// Account colours (task VM-348): 64 fixed, distinct, readable on both themes, reproducible from the generator.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ACCOUNT_COLORS } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import {
  AccountColorField,
  AccountColorPicker,
  accountColor,
  AccountLabel,
  accountTextOn,
  ACCOUNT_PALETTE,
  contrast,
} from './accountColors.js';

const css = readFileSync(fileURLToPath(new URL('../styles.css', import.meta.url)), 'utf8');
/** A token of a theme block of styles.css (`.vm-dark` is also `:root`). */
function token(theme: 'vm-dark' | 'vm-light', name: string): string {
  const block = css.slice(css.indexOf(`.${theme} {`));
  const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  if (!m) throw new Error(`no --${name} in .${theme}`);
  return m[1]!;
}

describe('account palette (task VM-348)', () => {
  it('has one distinct colour per index', () => {
    expect(ACCOUNT_PALETTE).toHaveLength(ACCOUNT_COLORS);
    expect(new Set(ACCOUNT_PALETTE.map((c) => c.toUpperCase())).size).toBe(ACCOUNT_COLORS);
    for (const c of ACCOUNT_PALETTE) expect(c).toMatch(/^#[0-9A-F]{6}$/);
  });

  it('every colour keeps 3:1 on the surfaces of both themes and carries text at 4.5:1', () => {
    const surfaces = (['vm-dark', 'vm-light'] as const).flatMap((t) => ['bg', 's1', 's2'].map((n) => token(t, n)));
    expect(surfaces).toContain('#ffffff');
    const weak: string[] = [];
    ACCOUNT_PALETTE.forEach((c, i) => {
      for (const s of surfaces) if (contrast(c, s) < 3) weak.push(`${i} ${c} on ${s}: ${contrast(c, s).toFixed(2)}`);
      const text = accountTextOn(i);
      if (contrast(c, text) < 4.5) weak.push(`${i} ${c} under ${text} text: ${contrast(c, text).toFixed(2)}`);
    });
    expect(weak).toEqual([]);
  });

  it('unknown indices fall back to the gray token', () => {
    expect(accountColor(0)).toBe(ACCOUNT_PALETTE[0]);
    expect(accountColor(64)).toBe('var(--gray)');
    expect(accountColor(null)).toBe('var(--gray)');
    expect(accountTextOn(undefined)).toBe('var(--tx)');
  });

  it('is the output of scripts/account-palette.mjs', () => {
    const script = fileURLToPath(new URL('../../../../scripts/account-palette.mjs', import.meta.url));
    expect(JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }))).toEqual([...ACCOUNT_PALETTE]);
  });
});

describe('account colour UI (task VM-348)', () => {
  it('the label puts the dot in front of the name; the dot is decorative', () => {
    const html = renderToString(<AccountLabel name="claude-max" color={3} />);
    expect(html).toContain('aria-hidden="true" data-account-color="3"');
    expect(html).toContain(`background:${ACCOUNT_PALETTE[3]}`);
    expect(html).toContain('title="claude-max">claude-max</span>');
  });

  it('the field is one square with Change; the swatches wait in its popover (VM-2802)', () => {
    const html = renderToString(<AccountColorField value={5} onChange={() => undefined} />);
    expect(html).toContain('aria-label="Change colour (now 5)"');
    expect(html).toContain('aria-expanded="false"');
    expect(html.match(/data-account-color/g)).toHaveLength(1);
    expect(html).not.toContain('role="radio"');
  });

  it('the picker is a radio group of 64 swatches; the selected one is checked, used ones are named', () => {
    const html = renderToString(
      <AccountColorPicker value={5} onChange={() => undefined} usedBy={new Map([[2, ['codex-a', 'codex-b']]])} />,
    );
    expect(html).toContain('role="radiogroup" aria-label="Colour"');
    expect(html.match(/role="radio"/g)).toHaveLength(64);
    expect(html).toMatch(/aria-checked="true" aria-label="Colour 5"/);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Colour 2, used by codex-a, codex-b"');
  });
});
