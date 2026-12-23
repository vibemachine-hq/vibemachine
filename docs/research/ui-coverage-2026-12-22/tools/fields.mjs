// UI coverage audit VM-2225: response fields whose name occurs nowhere in the web sources (state the UI never shows).
//   node docs/research/ui-coverage-2026-12-22/tools/fields.mjs      (after `pnpm build`; names used for other things are missed)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const ROOT = new URL('../../../..', import.meta.url).pathname;
const { routes } = await import(join(ROOT, 'packages/shared/dist/api/routes.js'));
const dir = join(ROOT, 'packages/web/src');
const src = readdirSync(dir, { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f)).map((f) => readFileSync(join(dir, f), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')).join('\n');
const words = new Set(src.match(/[A-Za-z_][A-Za-z0-9_]*/g));
const walk = (s, path, out, depth = 0) => {
  for (let i = 0; s && i < 10; i++) {
    if (s.shape) {
      if (depth > 3) return;
      for (const [k, v] of Object.entries(s.shape)) {
        const p = path ? `${path}.${k}` : k;
        if (words.has(k)) walk(v, p, out, depth + 1);
        else out.push(p);
      }
      return;
    }
    const d = s.def ?? {};
    if (d.type === 'array') { s = d.element; continue; }
    if (d.options) { d.options.forEach((o) => walk(o, path, out, depth)); return; }
    if (d.type === 'record') { s = d.valueType; continue; }
    s = d.innerType ?? d.in;
  }
};
const seen = new Map();
for (const r of Object.values(routes)) {
  if (!r.scopes.includes('owner') || r.deprecated) continue;
  const out = [];
  walk(r.response, '', out);
  const key = [...new Set(out)].join(' ');
  if (key) seen.set(key, [...(seen.get(key) ?? []), r.operationId]);
}
for (const [k, ops] of seen) console.log(`${ops.slice(0, 4).join(',')}${ops.length > 4 ? ` +${ops.length - 4}` : ''}: ${k}`);
