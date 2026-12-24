/**
 * `vibem admin db …` (task VM-461, SPEC §15 "Database maintenance"): copies, integrity, migrations, a node's status,
 * the secret scan and single SQL statements on the master database. Owner; the global controller in danger mode (a
 * SQL write from it waits for the owner's confirmation: repeat the call with --confirm <item>). `admin db stats`
 * (task VM-1135) is read-only numbers, also for both controllers.
 */
import type { DbBackup, DbRepairResult, DbSqlResult, DbStats, DbTableStats } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { bytes } from './containers.js';
import { textArg } from './inbox.js';
import { clean, line } from '../output.js';

const backupLine = (b: DbBackup) => line(b.name, bytes(b.bytes), b.created_at);
const repairLines = (r: DbRepairResult) => [r.what, `copy first: ${r.backup.path}`];

function sqlLines(r: DbSqlResult): string[] {
  if (!r.read_only) {
    const more = [
      ...(r.removed?.length ? [`deleted: ${r.removed.map((t) => `${t.table} ${t.rows}`).join(', ')}`] : []),
      ...(r.cleared?.length ? [`references cleared in: ${r.cleared.join(', ')}`] : []),
    ].map(clean);
    return r.dry_run
      ? [`dry run (rolled back): ${r.changes} row(s) would change`, ...more]
      : [`${r.changes} row(s) changed`, ...more, ...(r.backup ? [`copy first: ${r.backup.path}`] : [])];
  }
  if (!r.columns.length) return ['ok'];
  return [
    r.columns.join('\t'),
    ...r.rows.map((row) => row.map((v) => (v === null ? 'NULL' : clean(String(v)))).join('\t')),
    ...(r.truncated ? [`… more rows (raise --limit, at most 1000)`] : []),
  ];
}

/** History ranges of `admin db stats` (DB_STATS_RANGES; kept here, the CLI bundle is zod-free). */
const STATS_RANGES = ['24h', '7d', '30d'] as const;

const signed = (n: number, unit: (v: number) => string) => `${n < 0 ? '-' : '+'}${unit(Math.abs(n))}/day`;
const count = (n: number) => String(Math.round(n));

function tableLine(t: DbTableStats, extra?: string): string {
  const growth = [
    t.rows_per_day !== null ? `${signed(t.rows_per_day, count)} rows` : null,
    t.bytes_per_day !== null ? signed(t.bytes_per_day, bytes) : null,
  ].filter(Boolean);
  return line(
    `  ${t.name}`,
    `${t.rows} rows`,
    t.bytes !== null ? bytes(t.bytes) : null,
    growth.length ? growth.join(', ') : null,
    extra,
  );
}

const ms = (v: number | null) => (v === null ? '-' : `${v} ms`);

/** Query timing (task VM-1136): the last minute and the statements with the most total time. */
function timingLines(s: DbStats): string[] {
  if (!s.queries) return ['query timing: off (VIBEM_DB_TIMING=0)'];
  const t = s.timing;
  return [
    t
      ? `last minute: ${t.write_count ?? 0} write tx p50 ${ms(t.write_p50_ms)} p95 ${ms(t.write_p95_ms)} max ${ms(t.write_max_ms)}; ` +
        `${t.read_count ?? 0} reads p95 ${ms(t.read_p95_ms)}; lock failures ${t.lock_failures ?? 0}`
      : 'last minute: no full minute sampled yet',
    `slowest statements by total time since ${s.queries.since} (${s.queries.statements} distinct):`,
    ...s.queries.top.map((q) =>
      line(
        `  ${q.kind}`,
        `${q.count}×`,
        `total ${ms(q.total_ms)}`,
        `p95 ${ms(q.p95_ms)}`,
        `max ${ms(q.max_ms)}`,
        clean(q.sql),
      ),
    ),
  ];
}

/** The `admin db stats` text: file, WAL, pages, growth, the biggest and the unbounded tables, the cost. */
export function dbStatsLines(s: DbStats): string[] {
  const free = s.freelist_pages * s.page_size;
  return [
    line(s.file, bytes(s.file_bytes), `WAL ${bytes(s.wal_bytes)}`, `journal ${s.journal_mode}`),
    `pages: ${s.page_count} × ${s.page_size} B, ${s.freelist_pages} free (${bytes(free)})`,
    s.file_bytes_per_day !== null
      ? `growth: ${signed(s.file_bytes_per_day, bytes)} over ${s.history.range}`
      : `growth: not enough history yet (an hour of samples in ${s.history.range})`,
    `tables: ${s.table_count}, sizes from ${s.sizes_from}${s.tables_at ? ` measured ${s.tables_at}` : ''}; biggest:`,
    ...s.tables.slice(0, 10).map((t) => tableLine(t)),
    'growing with use (retention):',
    ...s.unbounded.map((u) =>
      tableLine(u, `${u.label}; ${u.bounded ? '' : 'unbounded: '}${u.retention}${u.setting ? ` [${u.setting}]` : ''}`),
    ),
    ...timingLines(s),
    `cost: sample ${s.cost_ms.sample ?? '-'} ms, tables ${s.cost_ms.tables ?? '-'} ms; ${s.history.samples.length} sample(s) of ${s.history.by}`,
  ];
}

export const dbMaintenanceCommands: Command[] = [
  {
    path: ['admin', 'db', 'reset-queries'],
    summary: 'start the slow statement list of `admin db stats` again from now (owner)',
    async run(ctx) {
      const r = await ctx.call('resetDbQueries', {});
      ctx.print(r, () => [`query timing reset at ${r.since}`]);
    },
  },
  {
    path: ['admin', 'db', 'stats'],
    summary: 'database size, WAL, pages, biggest tables, growth per day and unbounded tables (no SQL; controllers too)',
    options: { range: { type: 'string', value: '<24h|7d|30d>', description: 'history range (default 24h)' } },
    async run(ctx) {
      const range = ctx.str('range');
      if (range !== undefined && !(STATS_RANGES as readonly string[]).includes(range)) {
        throw new UsageError(`--range must be one of ${STATS_RANGES.join('|')}`, ctx.command);
      }
      const s = await ctx.call('getDbStats', { query: range ? { range: range as (typeof STATS_RANGES)[number] } : {} });
      ctx.print(s, () => dbStatsLines(s));
    },
  },
  {
    path: ['admin', 'db', 'backup'],
    summary: "copy the master's database now (<db>.bak-<stamp> in the backups directory)",
    options: { reason: { type: 'string', value: '<text>', description: 'why (audit)' } },
    async run(ctx) {
      const b = await ctx.call('createDbBackup', { body: ctx.str('reason') ? { reason: ctx.str('reason') } : {} });
      ctx.print(b, () => [`copied to ${b.path} (${bytes(b.bytes)})`]);
    },
  },
  {
    path: ['admin', 'db', 'backups'],
    summary: 'database copies taken by maintenance, newest first',
    async run(ctx) {
      const list = await ctx.call('getDbBackups', {});
      ctx.print(list, () =>
        list.items.length ? list.items.map(backupLine) : [`no copies in ${list.dir || 'the backups directory'}`],
      );
    },
  },
  {
    path: ['admin', 'db', 'last'],
    summary: 'what each maintenance action last did since the master started',
    async run(ctx) {
      const last = await ctx.call('getDbMaintenanceLast', {});
      ctx.print(last, () =>
        Object.entries(last).map(([action, r]) =>
          r ? line(action, r.at, `${r.ms} ms`, r.error ? `failed: ${r.error}` : 'done') : line(action, 'not run'),
        ),
      );
    },
  },
  {
    path: ['admin', 'db', 'integrity'],
    summary: 'SQLite integrity and foreign key check',
    async run(ctx) {
      const r = await ctx.call('getDbIntegrity', {});
      return ctx.printOutcome(r, !r.ok, () =>
        r.ok
          ? ['ok']
          : [
              ...r.integrity,
              ...r.foreign_keys.map((f) => `foreign key: ${f.table} row ${f.rowid ?? '?'} → ${f.parent}`),
            ],
      );
    },
  },
  {
    path: ['admin', 'db', 'migrations'],
    summary: 'migrations of this build: applied, pending, out of order',
    options: { apply: { type: 'boolean', description: 'apply the pending ones (a copy is taken first)' } },
    async run(ctx) {
      if (ctx.flag('apply')) {
        const r = await ctx.call('applyDbMigrations', {});
        ctx.print(r, () => repairLines(r));
        return;
      }
      const m = await ctx.call('getDbMigrations', {});
      ctx.print(m, () => [
        `${m.migrations.length - m.pending.length} of ${m.migrations.length} applied`,
        ...m.migrations
          .filter((x) => !x.applied)
          .map((x) => `pending: ${x.tag}${x.out_of_order ? ' (out of order: a newer one is applied)' : ''}`),
        ...(m.unknown ? [`${m.unknown} applied row(s) unknown to this build (a newer version ran on it)`] : []),
      ]);
    },
  },
  {
    path: ['admin', 'db', 'node-status'],
    summary: "repair a node's stored status (a copy is taken first)",
    args: [
      { name: 'node', required: true },
      { name: 'status', required: true },
    ],
    options: { reason: { type: 'string', value: '<text>', description: 'why (required, audited)' } },
    async run(ctx) {
      const reason = ctx.str('reason');
      if (!reason?.trim()) throw new UsageError('--reason is required', ctx.command);
      const r = await ctx.call('setDbNodeStatus', {
        params: { id: ctx.arg('node') as string },
        body: { status: ctx.arg('status') as never, reason },
      });
      ctx.print(r, () => repairLines(r));
    },
  },
  {
    path: ['admin', 'db', 'scan-secrets'],
    summary: 'where token-shaped values are stored: table, column, rows (never the values)',
    async run(ctx) {
      const r = await ctx.call('scanDbSecrets', {});
      ctx.print(r, () => [
        `${r.values} values in ${r.tables} tables scanned`,
        ...(r.findings.length
          ? r.findings.map((f) => line(`${f.table}.${f.column}`, `${f.rows} row(s)`, f.expected ? 'expected' : 'LEAK?'))
          : ['nothing found']),
      ]);
    },
  },
  {
    path: ['admin', 'db', 'sql'],
    summary: 'one SQL statement: reads (secrets redacted); --write for changes (try --dry-run first)',
    args: [{ name: 'statement', required: true }],
    options: {
      write: { type: 'boolean', description: 'the statement may change data (a copy is taken first)' },
      'dry-run': { type: 'boolean', description: 'with --write: run it rolled back and show how many rows change' },
      limit: { type: 'string', value: '<n>', description: 'rows at most (default 200, max 1000)' },
    },
    async run(ctx) {
      const statement = await textArg(ctx, ctx.arg('statement'));
      if (!statement?.trim()) throw new UsageError('give a statement (text, - for stdin, @file)', ctx.command);
      if (ctx.flag('dry-run') && !ctx.flag('write')) throw new UsageError('--dry-run needs --write', ctx.command);
      const limit = ctx.int('limit', { min: 1, max: 1000 });
      const r = await ctx.call('runDbSql', {
        body: {
          statement,
          read_only: !ctx.flag('write'),
          ...(ctx.flag('dry-run') ? { dry_run: true } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      });
      ctx.print(r, () => sqlLines(r));
    },
  },
];
