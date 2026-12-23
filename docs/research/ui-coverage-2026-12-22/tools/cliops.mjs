// UI coverage audit VM-2225: which API operations each `vibem` command calls (its own code and the local functions it uses).
//   node docs/research/ui-coverage-2026-12-22/tools/cliops.mjs <out.json>      (after `pnpm build`; about 2 s)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const ROOT = new URL('../../../..', import.meta.url).pathname;
const ts = createRequire(join(ROOT, 'package.json'))('typescript');
const { routes } = await import(join(ROOT, 'packages/shared/dist/api/routes.js'));
const dir = join(ROOT, 'packages/cli/src/commands');
const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.test.'));
const fns = new Map();
const cmds = [];
const uses = (node) => {
  const ops = new Set();
  const ids = new Set();
  const visit = (n) => {
    if (ts.isStringLiteralLike(n) && n.text in routes) ops.add(n.text);
    if (ts.isPropertyAccessExpression(n) && n.name.text in routes) ops.add(n.name.text);
    if (ts.isIdentifier(n)) ids.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return { ops, ids };
};
for (const f of files) {
  const src = ts.createSourceFile(f, readFileSync(join(dir, f), 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) fns.set(n.name.text, uses(n));
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const i = n.initializer;
      if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) fns.set(n.name.text, uses(i));
    }
    if (ts.isObjectLiteralExpression(n)) {
      const p = n.properties.find((x) => ts.isPropertyAssignment(x) && x.name.getText() === 'path' && ts.isArrayLiteralExpression(x.initializer));
      if (p) cmds.push({ cmd: p.initializer.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : `\${${e.getText()}}`)).join(' '), file: f, ...uses(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
}
const out = {};
for (const c of cmds) {
  const ops = new Set(c.ops);
  const done = new Set();
  let todo = [...c.ids];
  for (let depth = 0; depth < 3; depth++) {
    const next = [];
    for (const id of todo) {
      if (done.has(id) || !fns.has(id)) continue;
      done.add(id);
      fns.get(id).ops.forEach((o) => ops.add(o));
      next.push(...fns.get(id).ids);
    }
    todo = next;
  }
  out[c.cmd] = { file: c.file, own: [...c.ops], all: [...ops] };
}
writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
console.log(`${cmds.length} commands, ${Object.values(out).filter((x) => !x.all.length).length} without an operation`);
