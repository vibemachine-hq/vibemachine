// Deprecations (task VM-862, docs/COMPATIBILITY.md): warnings for deprecated commands, options and routes, and a
// guard that every deprecation in the code follows the window and is listed in the docs.
import { readdirSync, readFileSync } from 'node:fs';
import { deprecationProblems, routes, type Deprecation, type RouteDef } from '@vibem/shared';
import { ROUTE_MANIFEST, type FetchLike } from '@vibem/shared/light';
import { afterEach, describe, expect, it } from 'vitest';
import { optionsOf, type Command } from './command.js';
import { COMMANDS } from './commands/index.js';
import { main } from './index.js';
import { fakeIO } from '../test/io.js';

const DEP: Deprecation = {
  since_version: '0.4.0',
  since_date: '2026-12-06',
  removal_version: '0.6.0',
  removal_date: '2027-02-04',
  use: 'vibem new-thing',
};

const ok: FetchLike = () =>
  Promise.resolve({ status: 200, ok: true, statusText: 'OK', text: () => Promise.resolve('{}') });

const commands: Command[] = [
  {
    path: ['old-thing'],
    summary: 'does the old thing',
    deprecated: DEP,
    options: { shout: { type: 'boolean', description: 'louder' } },
    run: (ctx) => {
      ctx.out('done');
      return Promise.resolve();
    },
  },
  {
    path: ['thing'],
    summary: 'does the thing',
    options: {
      shout: { type: 'boolean', description: 'louder' },
      colour: { type: 'string', value: '<c>', description: 'old spelling', deprecated: { ...DEP, use: '--color' } },
    },
    async run(ctx) {
      await ctx.call('getHealth');
      await ctx.call('getHealth');
      ctx.out('done');
    },
  },
];

async function run(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: 'http://master.test', VIBEM_TOKEN: 't' }, fetch: ok });
  const code = await main(argv, io, commands);
  return { code, out: io.stdout, err: io.stderr };
}

describe('deprecation warnings (task VM-862)', () => {
  afterEach(() => {
    delete (ROUTE_MANIFEST.getHealth as { deprecated?: Deprecation }).deprecated;
  });

  it('a deprecated command warns on stderr with the removal version, date and replacement; stdout stays clean', async () => {
    const r = await run(['old-thing', '--json']);
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['done']);
    expect(r.err).toEqual([
      'warning: deprecated: vibem old-thing — removed in v0.6.0 on or after 2027-02-04; use vibem new-thing',
    ]);
    expect((await run(['help', 'old-thing'])).out.join('\n')).toContain(
      'does the old thing (deprecated: removed in v0.6.0, 2027-02-04; use vibem new-thing)',
    );
    expect((await run(['help'])).out.join('\n')).toMatch(
      /old-thing +does the old thing \(deprecated: removed in v0\.6\.0/,
    );
  });

  it('a deprecated option warns only when used', async () => {
    expect((await run(['thing'])).err).toEqual([]);
    expect((await run(['thing', '--colour', 'red'])).err).toEqual([
      'warning: deprecated: --colour — removed in v0.6.0 on or after 2027-02-04; use --color',
    ]);
  });

  it('a call of a deprecated route warns once per invocation', async () => {
    (ROUTE_MANIFEST.getHealth as { deprecated?: Deprecation }).deprecated = { ...DEP, use: 'GET /status' };
    const r = await run(['thing']);
    expect(r.code).toBe(0);
    expect(r.err).toEqual([
      'warning: deprecated: GET /health — removed in v0.6.0 on or after 2027-02-04; use GET /status',
    ]);
  });
});

describe('deprecation policy guard (task VM-862)', () => {
  const entries: { what: string; kind: string; d: Deprecation }[] = [
    ...COMMANDS.flatMap((c) =>
      c.deprecated ? [{ what: `vibem ${c.path.join(' ')}`, kind: 'command', d: c.deprecated }] : [],
    ),
    ...COMMANDS.flatMap((c) =>
      Object.entries(optionsOf(c)).flatMap(([name, o]) =>
        o.deprecated ? [{ what: `vibem ${c.path.join(' ')} --${name}`, kind: 'option', d: o.deprecated }] : [],
      ),
    ),
    ...(Object.values(routes) as RouteDef[]).flatMap((r) =>
      r.deprecated ? [{ what: `${r.method} ${r.path}`, kind: 'route', d: r.deprecated }] : [],
    ),
  ];
  const doc = readFileSync(new URL('../../../docs/COMPATIBILITY.md', import.meta.url), 'utf8');
  const flat = doc.replace(/ *\| */g, ' | ');

  it('the policy check refuses a short window', () => {
    expect(deprecationProblems(DEP)).toEqual([]);
    expect(deprecationProblems({ ...DEP, removal_date: '2027-01-01' })).toEqual([
      'removal_date is less than 60 days later',
    ]);
    expect(deprecationProblems({ ...DEP, removal_version: '0.5.0' })).toEqual([
      'removal_version is less than 2 releases later',
    ]);
    expect(deprecationProblems({ ...DEP, removal_version: '1.0.0' })).toEqual([]);
  });

  it('every deprecation in the code follows the window and has its row in docs/COMPATIBILITY.md', () => {
    for (const e of entries) {
      expect(deprecationProblems(e.d), e.what).toEqual([]);
      const row = `| \`${e.what}\` | ${e.kind} | ${e.d.since_version} (${e.d.since_date}) | ${e.d.removal_version} | ${e.d.removal_date} | \`${e.d.use}\` |`;
      // Cell padding does not matter (a Markdown formatter may align the table).
      expect(flat, `docs/COMPATIBILITY.md needs the row ${row}`).toContain(row);
    }
    // And the docs list nothing the code does not have.
    const table = doc.slice(doc.indexOf('## Current aliases and deprecations'));
    const rows = table.split('\n').filter((l) => /^\| `/.test(l));
    expect(rows).toHaveLength(entries.length);
  });

  // VM-913: `pkg install|rm` said "deprecated" by hand, without an entry: no dates, no help mark, no docs row.
  it('nothing calls itself deprecated without a Deprecation entry', () => {
    const problems: string[] = [];
    for (const c of COMMANDS) {
      if (!c.deprecated && /\bdeprecated\b/i.test(c.summary)) {
        problems.push(`vibem ${c.path.join(' ')}: summary says deprecated, the command has no entry`);
      }
      for (const [name, o] of Object.entries(optionsOf(c))) {
        if (!o.deprecated && /\bdeprecated\b/i.test(o.description)) {
          problems.push(`vibem ${c.path.join(' ')} --${name}: description says deprecated, the option has no entry`);
        }
      }
    }
    // Hand-written stderr notes (`io.err('… is deprecated …')`): the warning comes from the entry, not the command.
    const dir = new URL('./', import.meta.url);
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    );
    for (const f of files) {
      const src = readFileSync(new URL(f, dir), 'utf8');
      // An err( call up to its statement end that says "deprecated", unless it prints the entry's notice.
      for (const m of src.matchAll(/\berr\([^;]*?\bdeprecated\b[^;]*/gi)) {
        if (m[0].includes('deprecationNotice(')) continue;
        problems.push(`src/${f}: hand-written deprecation note \`${m[0].replace(/\s+/g, ' ').slice(0, 120)}\``);
      }
    }
    expect(problems).toEqual([]);
  });
});
