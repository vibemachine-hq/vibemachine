// The generated configuration reference (task VM-11): docs/CONFIG.md must match the setting metadata.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { settingsIndex } from './meta.js';
import { configReference } from './reference.js';

const FILE = join(import.meta.dirname, '..', '..', '..', '..', 'docs', 'CONFIG.md');

describe('configuration reference (VM-11)', () => {
  it('lists every setting with its default, grouped like the settings pages', () => {
    const md = configReference();
    for (const { path } of settingsIndex()) expect(md).toContain(`| \`${path}\` |`);
    expect(md).toContain('## How agents work');
    // Table rows stay one line each, whatever the description holds.
    for (const line of md.split('\n').filter((l) => l.startsWith('| `'))) {
      expect(line.split(/(?<!\\)\|/).length, line).toBe(7);
    }
  });

  it('docs/CONFIG.md is up to date (pnpm docs:config writes it)', () => {
    const md = `${configReference()}\n`;
    if (process.env.VIBEM_UPDATE_CONFIG_DOCS === '1') writeFileSync(FILE, md);
    expect(readFileSync(FILE, 'utf8'), 'docs/CONFIG.md is stale: run pnpm docs:config').toBe(md);
  });
});
