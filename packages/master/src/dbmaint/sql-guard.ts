/**
 * What `POST /admin/db/sql` may run (task VM-461). SQLite's own "read-only" flag is not enough: it reports PRAGMA
 * assignments (`foreign_keys=OFF`, `writable_schema=1`, `query_only=0`), ATTACH/DETACH, transaction control and
 * `PRAGMA optimize` as read-only, and running them changes the master's live connection or creates files. So the
 * statement's kind is checked by its first keyword, on the text with comments removed — and before it is prepared,
 * because SQLite applies PRAGMA settings while compiling them ({@link precheckSql}):
 * - a read is SELECT / WITH / VALUES / EXPLAIN (and SQLite must agree that it only reads and returns rows), or a
 *   reading PRAGMA from an allowlist: introspection pragmas with at most one argument in parentheses, value pragmas
 *   only without an argument (an argument or `=` sets them);
 * - a write is INSERT / UPDATE / DELETE / REPLACE / WITH / CREATE / DROP / ALTER that SQLite reports as writing;
 * - everything else (other PRAGMAs, ATTACH/DETACH, VACUUM, BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE, ANALYZE, REINDEX)
 *   is refused for everyone: copies, integrity and migrations have endpoints of their own.
 */

/** Pragmas that only report; an argument in parentheses names what to report on. */
const INTROSPECTION_PRAGMAS: ReadonlySet<string> = new Set([
  'collation_list',
  'compile_options',
  'database_list',
  'foreign_key_check',
  'foreign_key_list',
  'function_list',
  'index_info',
  'index_list',
  'index_xinfo',
  'integrity_check',
  'module_list',
  'pragma_list',
  'quick_check',
  'table_info',
  'table_list',
  'table_xinfo',
]);

/** Pragmas that report a setting without an argument and change it with one: read only bare. */
const VALUE_PRAGMAS: ReadonlySet<string> = new Set([
  'application_id',
  'auto_vacuum',
  'automatic_index',
  'busy_timeout',
  'cache_size',
  'cache_spill',
  'cell_size_check',
  'data_version',
  'defer_foreign_keys',
  'encoding',
  'foreign_keys',
  'freelist_count',
  'journal_mode',
  'journal_size_limit',
  'locking_mode',
  'max_page_count',
  'mmap_size',
  'page_count',
  'page_size',
  'query_only',
  'recursive_triggers',
  'schema_version',
  'secure_delete',
  'synchronous',
  'temp_store',
  'trusted_schema',
  'user_version',
  'wal_autocheckpoint',
]);

const READ_KEYWORDS: ReadonlySet<string> = new Set(['select', 'with', 'values', 'explain']);
const WRITE_KEYWORDS: ReadonlySet<string> = new Set([
  'insert',
  'update',
  'delete',
  'replace',
  'with',
  'create',
  'drop',
  'alter',
]);

/**
 * The statement with comments replaced by a space; string literals and quoted identifiers are kept as they are (a
 * `--` or `/*` inside them is not a comment). An unterminated literal or comment runs to the end.
 */
export function stripSqlComments(sql: string, blankLiterals = false): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      i = end < 0 ? sql.length : end + 1;
      out += ' ';
    } else if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += ' ';
    } else if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === close) {
          // A doubled quote is an escaped one (not for brackets).
          if (close !== ']' && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      out += blankLiterals
        ? `${c}${' '.repeat(Math.max(0, Math.min(j, sql.length) - i - 1))}${close}`
        : sql.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const IDENT = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]*"|\[[^\]]*\]|\x60[^\x60]*\x60)`;
const ARG = String.raw`(?:[A-Za-z0-9_]+|'(?:[^']|'')*'|"[^"]*")`;
/** `PRAGMA [schema.]name [( arg )]`, nothing else (no `=`, no second argument). */
const PRAGMA_RE = new RegExp(String.raw`^pragma\s+(?:${IDENT}\s*\.\s*)?(${IDENT})\s*(\(\s*${ARG}\s*\))?\s*;?\s*$`, 'i');

const unquote = (id: string) => id.replace(/^["[`]|["\]`]$/g, '').toLowerCase();

/** Whether a PRAGMA only reads (see the module comment). */
export function isReadingPragma(statement: string): boolean {
  const m = PRAGMA_RE.exec(statement.trim());
  if (!m) return false;
  const name = unquote(m[1]!);
  if (INTROSPECTION_PRAGMAS.has(name)) return true;
  return VALUE_PRAGMAS.has(name) && m[2] === undefined;
}

export type SqlKind = { kind: 'read' } | { kind: 'write' } | { kind: 'refused'; reason: string };

const PRAGMA_REASON =
  'only reading PRAGMAs run here (table_info, index_list, foreign_keys, … without a value); PRAGMA settings change the live connection';

const keywordOf = (text: string) => (/^[A-Za-z]+/.exec(text)?.[0] ?? '').toLowerCase();

/**
 * The check on the text alone, which must pass BEFORE the statement is prepared: SQLite applies many PRAGMA settings
 * (`foreign_keys=OFF`, `query_only`, `writable_schema`, …) while compiling them — also inside `EXPLAIN` and in the
 * first statement of a multi-statement string. So: one statement (no `;` followed by more), an allowed first keyword,
 * and a PRAGMA keyword anywhere only as a whole reading PRAGMA. null = may be prepared.
 */
export function precheckSql(statement: string): string | null {
  const text = stripSqlComments(statement).trim();
  const code = stripSqlComments(statement, true).trim();
  const semi = code.indexOf(';');
  if (semi >= 0 && code.slice(semi + 1).trim() !== '') return 'one statement at a time';
  const keyword = keywordOf(code);
  if (keyword === 'pragma' || /\bpragma\b/i.test(code)) return isReadingPragma(text) ? null : PRAGMA_REASON;
  if (!READ_KEYWORDS.has(keyword) && !WRITE_KEYWORDS.has(keyword)) return refusedKind(keyword);
  return null;
}

const refusedKind = (keyword: string) =>
  `${keyword ? keyword.toUpperCase() : 'this statement'} does not run here: reads are SELECT/WITH/VALUES/EXPLAIN or a reading PRAGMA, writes INSERT/UPDATE/DELETE/REPLACE/CREATE/DROP/ALTER (no ATTACH/DETACH, VACUUM, ANALYZE, REINDEX or transaction control; copies and checks have their own endpoints)`;

/**
 * Classifies a statement that passed {@link precheckSql} once prepared, by its text and SQLite's `readonly` /
 * `reader` flags (a read must return rows and change nothing; a write must be one SQLite reports as writing).
 */
export function classifySql(statement: string, flags: { readonly: boolean; reader: boolean }): SqlKind {
  const early = precheckSql(statement);
  if (early) return { kind: 'refused', reason: early };
  const keyword = keywordOf(stripSqlComments(statement, true).trim());
  if (keyword === 'pragma') {
    // The allowlist decides (SQLite calls a bare `journal_mode` writing, `foreign_keys=OFF` read-only).
    return flags.reader ? { kind: 'read' } : { kind: 'refused', reason: PRAGMA_REASON };
  }
  if (flags.readonly) {
    if (flags.reader && READ_KEYWORDS.has(keyword)) return { kind: 'read' };
  } else if (WRITE_KEYWORDS.has(keyword)) {
    return { kind: 'write' };
  }
  return { kind: 'refused', reason: refusedKind(keyword) };
}
