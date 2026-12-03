/**
 * `vibem admin db …` (task VM-461, SPEC §15 "Database maintenance"): copies, integrity, migrations, a node's status,
 * the secret scan and single SQL statements on the master database. Owner; the global controller in danger mode (a
 * SQL write from it waits for the owner's confirmation: repeat the call with --confirm <item>).
 */
import type { DbBackup, DbRepairResult, DbSqlResult } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { bytes } from './containers.js';
import { textArg } from './inbox.js';
import { clean, line } from '../output.js';

const backupLine = (b: DbBackup) => line(b.name, bytes(b.bytes), b.created_at);
const repairLines = (r: DbRepairResult) => [r.what, `copy first: ${r.backup.path}`];

function sqlLines(r: DbSqlResult): string[] {
  if (!r.read_only) {
    return r.dry_run
      ? [`dry run (rolled back): ${r.changes} row(s) would change`]
      : [`${r.changes} row(s) changed`, ...(r.backup ? [`copy first: ${r.backup.path}`] : [])];
  }
  if (!r.columns.length) return ['ok'];
  return [
    r.columns.join('\t'),
    ...r.rows.map((row) => row.map((v) => (v === null ? 'NULL' : clean(String(v)))).join('\t')),
    ...(r.truncated ? [`… more rows (raise --limit, at most 1000)`] : []),
  ];
}

export const dbMaintenanceCommands: Command[] = [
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
    path: ['admin', 'db', 'integrity'],
    summary: 'SQLite integrity and foreign key check',
    async run(ctx) {
      const r = await ctx.call('getDbIntegrity', {});
      ctx.print(r, () =>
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
