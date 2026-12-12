#!/usr/bin/env node
/**
 * Docs ↔ UI path check (task VM-1667): every `A › B` UI path in README, INSTALL* and OPERATIONS must name a page of the
 * navigation (`packages/web/src/shell/nav.ts`), and a path into Settings or Integrations a section that exists
 * (`SETTINGS_NAV` in `GlobalSettings.tsx`, `INTEGRATION_TABS` in `integrations/model.ts`). Fails with the file:line of
 * a stale one.
 *
 *   node scripts/docs-ui-paths.mjs
 *
 * What is checked: the capitalized word right before a `›` is a page (`Nodes › Add node`); a lowercase phrase before
 * it (`the node page › System`) is a place in a page, not a navigation entry, and is left alone. Deeper segments
 * (buttons, dialogs, tabs of other pages) are not checked: their labels live in many components.
 */
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAV = 'packages/web/src/shell/nav.ts';
const SETTINGS = 'packages/web/src/pages/settings/GlobalSettings.tsx';
const INTEGRATIONS = 'packages/web/src/pages/integrations/model.ts';

/** The docs checked: README.md, docs/INSTALL*.md, docs/OPERATIONS.md (relative to the repo root). */
export function docFiles(root) {
  const docs = readdirSync(join(root, 'docs'))
    .filter((f) => /^INSTALL.*\.md$/.test(f) || f === 'OPERATIONS.md')
    .sort()
    .map((f) => `docs/${f}`);
  return ['README.md', ...docs];
}

/** `label: '…'` values of a source text, optionally only within the array literal that follows `marker`. */
export function labelsOf(source, marker) {
  let text = source;
  if (marker) {
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`docs-ui-paths: ${marker} not found`);
    const open = source.indexOf('= [', start);
    const end = source.indexOf('\n];', open);
    text = source.slice(open, end < 0 ? undefined : end);
  }
  return [...text.matchAll(/label: '((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"));
}

/** The UI the docs may name: navigation labels, settings sections, integration tabs. */
export function uiOf(root) {
  const read = (f) => readFileSync(join(root, f), 'utf8');
  const nav = labelsOf(read(NAV));
  return {
    pages: new Set([...nav, 'More']),
    sections: {
      Settings: labelsOf(read(SETTINGS), 'SETTINGS_NAV'),
      Integrations: labelsOf(read(INTEGRATIONS), 'INTEGRATION_TABS'),
    },
  };
}

/**
 * Stale paths of one doc: `{line, path, why}` for each `A › B` whose `A` is not a page, or whose `B` is not a section of
 * `A` where the sections of `A` are known. `B` matches when the text after the `›` starts with a section label.
 */
export function stalePaths(text, ui) {
  const out = [];
  for (const m of text.matchAll(/(?<!›\s*)(^|[^\w'’])([A-Z][\w-]*)\s+›\s+(?=([^\n›]*(?:\n[^\n›]*)?))/g)) {
    const page = m[2];
    const rest = m[3].replace(/\s+/g, ' ').trim();
    const line = text.slice(0, m.index + m[1].length).split('\n').length;
    const shown = `${page} › ${rest
      .split(/[,.;:()*`]/)[0]
      .split(' ')
      .slice(0, 4)
      .join(' ')}`;
    if (!ui.pages.has(page)) {
      out.push({ line, path: shown, why: `"${page}" is not in the navigation` });
      continue;
    }
    const sections = ui.sections[page];
    if (!sections) continue;
    const hit = sections.some((s) => rest === s || (rest.startsWith(s) && !/[\w&]/.test(rest[s.length] ?? '')));
    if (!hit) out.push({ line, path: shown, why: `${page} has no section like that (${sections.join(', ')})` });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const ui = uiOf(root);
  let stale = 0;
  let files = 0;
  for (const f of docFiles(root)) {
    files++;
    for (const p of stalePaths(readFileSync(join(root, f), 'utf8'), ui)) {
      stale++;
      console.error(`${f}:${p.line}: stale UI path "${p.path}": ${p.why}`);
    }
  }
  const note = stale ? `${stale} stale UI path(s)` : `UI paths of ${files} docs match the navigation`;
  console.log(`docs-paths: ${note}`);
  if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${note}\n`);
  process.exit(stale ? 1 : 0);
}
