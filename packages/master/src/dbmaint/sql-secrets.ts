/**
 * Which result columns of a SQL read hold a secret (task VM-2842). The redactor knows vault values and token shapes, but
 * not hashes, sealed values or the owner-only values of inbox items; those are hidden by where they come from. SQLite
 * names the origin of a plain column, also through subqueries, CTEs and views. It names none for an expression and only
 * the first part's for a UNION, so a statement that reads a secret column hides those too.
 */
import { stripSqlComments } from './sql-guard.js';

export const HIDDEN = '[hidden]';

/** Columns with secrets, their hashes or their sealed form. */
export const SECRET_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  api_tokens: ['hash'],
  git_proxy_grants: ['hash'],
  idempotency_keys: ['response'],
  inbox_secrets: ['entries'],
  owner: ['password_hash'],
  pipeline_run_replaced: ['value'],
  probes: ['hash'],
  provision_tokens: ['hash'],
  push_subscriptions: ['endpoint', 'keys'],
  run_git_env: ['value_enc'],
  secrets: ['value_enc'],
  sessions: ['hash'],
};

export interface ResultColumn {
  name: string;
  /** Where it comes from; null for an expression. */
  column: string | null;
  table: string | null;
}

const wordsOf = (sql: string) => new Set(sql.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []);

/**
 * Whether the statement may read a secret column: it names the column's table (or one of `views`, whose text is not
 * looked into) and the column itself or a `*` other than `count(*)`.
 */
export function readsSecrets(statement: string, views: readonly string[] = []): boolean {
  const words = wordsOf(stripSqlComments(statement));
  if (views.some((v) => words.has(v.toLowerCase()))) return true;
  const star = stripSqlComments(statement, true)
    .replace(/\bcount\s*\(\s*\*\s*\)/gi, '')
    .includes('*');
  return Object.entries(SECRET_COLUMNS).some(
    ([table, columns]) => words.has(table) && (star || columns.some((c) => words.has(c))),
  );
}

/** Per result column whether its values are hidden. */
export function hiddenColumns(
  statement: string,
  columns: readonly ResultColumn[],
  views: readonly string[] = [],
): boolean[] {
  if (!readsSecrets(statement, views)) return columns.map(() => false);
  const mixed = /\b(union|intersect|except|values)\b/i.test(stripSqlComments(statement, true));
  return columns.map(
    (c) =>
      mixed ||
      c.table === null ||
      c.column === null ||
      (SECRET_COLUMNS[c.table.toLowerCase()]?.includes(c.column.toLowerCase()) ?? false),
  );
}
