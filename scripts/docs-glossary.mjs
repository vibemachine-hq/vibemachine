#!/usr/bin/env node
/** Generate the human-readable glossary from the definitions used by the web UI. */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const entries = JSON.parse(readFileSync(join(root, 'packages/web/src/ui/glossary.json'), 'utf8'));
const lines = [
  '# VibeMachine glossary',
  '',
  'Plain-language definitions shared with the term hints in the web UI. Generated from `packages/web/src/ui/glossary.json` with `pnpm docs:glossary`.',
  '',
];
for (const [key, entry] of Object.entries(entries)) {
  lines.push(`<a id="${key.replaceAll(' ', '-')}"></a>`, `## ${entry.label}`, '', entry.description, '');
}
writeFileSync(join(root, 'docs/GLOSSARY.md'), `${lines.join('\n')}\n`);
