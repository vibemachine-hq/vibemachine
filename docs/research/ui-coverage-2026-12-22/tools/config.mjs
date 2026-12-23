// UI coverage audit VM-2225: every config key with its control, group and flags (from packages/shared/dist).
//   node docs/research/ui-coverage-2026-12-22/tools/config.mjs [out.json]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const ROOT = new URL('../../../..', import.meta.url).pathname;
const s = await import(join(ROOT, 'packages/shared/dist/index.js'));
const rows = s.settingsIndex().map(({ path, meta, default: d }) => ({
  path, label: meta.label, group: meta.group, sub: meta.subgroup, basic: meta.basic, control: meta.control.kind, risk: meta.risk, effect: meta.effect, default: d,
}));
writeFileSync(process.argv[2] ?? '/tmp/ui/config.json', JSON.stringify(rows, null, 1));
const by = (f) => Object.entries(rows.reduce((m, r) => ((m[f(r)] = (m[f(r)] ?? 0) + 1), m), {})).map(([k, n]) => `${k} ${n}`).join(', ');
console.log(`${rows.length} keys\nby control: ${by((r) => r.control)}\nby group: ${by((r) => r.group)}`);
console.log('json controls:', rows.filter((r) => r.control === 'json').map((r) => r.path).join(' '));
