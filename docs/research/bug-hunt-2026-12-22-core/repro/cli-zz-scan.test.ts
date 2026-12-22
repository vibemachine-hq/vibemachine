// VM-2222 scratch: static scan of command options (deleted afterwards).
import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { loadAllCommands } from '../../../../packages/cli/src/commands/registry.js';
import { optionsOf } from '../../../../packages/cli/src/command.js';

it('scan', async () => {
  const all = await loadAllCommands();
  const out: string[] = [];
  for (const c of all) {
    const src = c.run.toString();
    const name = c.path.join(' ');
    const missing = Object.entries(c.options ?? {})
      .filter(([n, o]) => !o.aliasOf && !o.ignored && !src.includes(`"${n}"`) && !src.includes(`'${n}'`))
      .map(([n]) => n);
    const missingArgs = (c.args ?? []).map((a) => a.name).filter((n) => !src.includes(`"${n}"`) && !src.includes(`'${n}'`) && !src.includes(`args.${n}`));
    if (missing.length) out.push(`OPT  ${name}: ${missing.join(', ')}`);
    if (missingArgs.length) out.push(`ARG  ${name}: ${missingArgs.join(', ')}`);
    if (c.list && !/\.list\(/.test(src)) out.push(`LIST ${name}: no ctx.list`);
    const opts = optionsOf(c);
    const shorts = new Map<string, string[]>();
    for (const [n, o] of Object.entries(opts)) if (o.short) shorts.set(o.short, [...(shorts.get(o.short) ?? []), n]);
    for (const [s, ns] of shorts) if (ns.length > 1) out.push(`SHORT ${name}: -${s} = ${ns.join(',')}`);
  }
  writeFileSync('/tmp/hunt/logs/cli-scan.txt', out.join('\n'));
});
