// UI coverage audit VM-2225: every `vibem` command with its options and the API operations its file calls.
//   node docs/research/ui-coverage-2026-12-22/tools/cli.mjs [out.json]      (after `pnpm build`)
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const ROOT = new URL('../../../..', import.meta.url).pathname;
const m = await import(join(ROOT, 'packages/cli/dist/commands/index.js'));
const list = Object.values(m).find((v) => Array.isArray(v) && v[0]?.path) ?? (await (m.allCommands ?? m.loadCommands)?.());
const rows = list.map((c) => ({
  cmd: c.path.join(' '), summary: c.summary, args: (c.args ?? []).map((a) => a.name), options: Object.keys(c.options ?? {}),
  hidden: !!c.hidden, deprecated: !!c.deprecated, list: !!c.list,
}));
writeFileSync(process.argv[2] ?? '/tmp/ui/cli.json', JSON.stringify(rows, null, 1));
console.log(`${rows.length} commands, ${rows.reduce((n, r) => n + r.options.length, 0)} options`);
