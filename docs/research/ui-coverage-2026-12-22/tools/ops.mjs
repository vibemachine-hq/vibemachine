// UI coverage audit VM-2225: which API operations, and which of their body/query fields, the web UI and the CLI use.
// Reads the sources with the TypeScript parser (no type check, a few seconds). Research tooling, not product code.
//   node docs/research/ui-coverage-2026-12-22/tools/ops.mjs [out.json]     (after `pnpm build`: the routes come from packages/shared/dist)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = new URL('../../../..', import.meta.url).pathname;
const ts = createRequire(join(ROOT, 'package.json'))('typescript');
const { routes } = await import(join(ROOT, 'packages/shared/dist/api/routes.js'));

const files = (dir) =>
  readdirSync(join(ROOT, dir), { recursive: true })
    .map((f) => join(dir, String(f)))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));

/** Every key written in the object literals of an expression (spreads and conditionals included). */
function keys(node, into = new Set()) {
  const visit = (n) => {
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) into.add(n.name.getText().replace(/['"]/g, ''));
    ts.forEachChild(n, visit);
  };
  visit(node);
  return into;
}

/** operationId -> { at: [file:line], keys: [...] } for calls `api.ops.X(…)`, `ctx.call('X', …)`, `request('X', …)`. */
function scan(dirs) {
  const out = {};
  for (const f of dirs.flatMap(files)) {
    const src = ts.createSourceFile(f, readFileSync(join(ROOT, f), 'utf8'), ts.ScriptTarget.Latest, true);
    const add = (id, node, args) => {
      if (!(id in routes)) return;
      const line = src.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const o = (out[id] ??= { at: [], keys: new Set() });
      o.at.push(`${relative(ROOT, join(ROOT, f))}:${line}`);
      args.forEach((a) => keys(a, o.keys));
    };
    const visit = (n) => {
      if (ts.isPropertyAccessExpression(n) && n.name.text in routes && /(^|\.)ops$/.test(n.expression.getText()))
        add(n.name.text, n, ts.isCallExpression(n.parent) && n.parent.expression === n ? [...n.parent.arguments] : []);
      if (ts.isStringLiteral(n) && n.text in routes)
        add(n.text, n, ts.isCallExpression(n.parent) ? [...n.parent.arguments].slice(1) : []);
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}

const shapeOf = (s) => {
  for (let i = 0; s && i < 8; i++) {
    if (s.shape) return Object.keys(s.shape);
    const d = s.def ?? s._zod?.def ?? {};
    if (d.options) return [...new Set(d.options.flatMap((o) => shapeOf(o) ?? []))];
    s = d.innerType ?? d.in ?? d.schema;
  }
  return [];
};

const [web, cli] = [scan(['packages/web/src']), scan(['packages/cli/src'])];
const rows = Object.values(routes).map((r) => {
  const [w, c] = [web[r.operationId], cli[r.operationId]];
  const fields = [...shapeOf(r.body).map((k) => `body.${k}`), ...shapeOf(r.query).map((k) => `query.${k}`)];
  const miss = (u) => (u ? fields.filter((k) => !u.keys.has(k.split('.')[1])) : fields);
  return {
    op: r.operationId, method: r.method, path: r.path, scopes: r.scopes, tag: r.tags?.[0], summary: r.summary,
    deprecated: !!r.deprecated, web: w?.at ?? [], cli: c?.at ?? [], fields, webMissing: miss(w), cliMissing: miss(c),
  };
});
writeFileSync(process.argv[2] ?? '/tmp/ui/ops.json', JSON.stringify(rows, null, 1));
const no = rows.filter((r) => !r.web.length);
console.log(`${rows.length} operations: ${rows.length - no.length} called by the web UI, ${no.length} not`);
for (const r of no) console.log(`${r.op}\t${r.method} ${r.path}\t${r.scopes.join(',')}${r.deprecated ? '\tDEPRECATED' : ''}\tcli:${r.cli.length}`);
