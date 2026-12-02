// Checks the master's drizzle-kit migration journal (task VM-455).
// `node scripts/migrations-check.mjs`        fails on a broken journal: entries out of order (`when` not strictly
//                                            increasing), idx/tag numbering gaps, duplicate tags, missing or stray
//                                            SQL files. Warns when this branch's new migrations are stamped before a
//                                            migration already on the merge target (origin/$VIBEM_MERGE_TO, else
//                                            origin/main, else main): re-stamp them when merging.
// `node scripts/migrations-check.mjs --fix`  re-stamps every entry not stamped after the one before it (prev + 1);
//                                            for merge runs after renumbering the merged journal.
// The master applies every unapplied entry whatever its stamp (packages/master/src/db/database.ts), but drizzle-kit
// and older masters expect stamps in journal order, so the journal is kept ordered.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS = 'packages/master/drizzle';
const JOURNAL = `${MIGRATIONS}/meta/_journal.json`;

/**
 * Problems of a journal. `files` are the `.sql` names in the folder (null = do not check files).
 * @param {{entries: {idx:number, when:number, tag:string}[]}} journal
 * @param {string[] | null} files
 * @returns {string[]}
 */
export function journalProblems(journal, files) {
  const problems = [];
  const seen = new Set();
  journal.entries.forEach((e, i) => {
    if (e.idx !== i) problems.push(`entry ${i} (${e.tag}) has idx ${e.idx}, expected ${i}`);
    const num = Number(/^(\d+)_/.exec(e.tag)?.[1]);
    if (num !== i) problems.push(`entry ${i} has tag ${e.tag}, expected the prefix ${String(i).padStart(4, '0')}_`);
    if (seen.has(e.tag)) problems.push(`tag ${e.tag} is listed twice`);
    seen.add(e.tag);
    const prev = journal.entries[i - 1];
    if (prev && !(e.when > prev.when))
      problems.push(
        `${e.tag} (when ${e.when}) is not stamped after ${prev.tag} (when ${prev.when}): re-stamp it (--fix)`,
      );
    if (files && !files.includes(`${e.tag}.sql`)) problems.push(`${e.tag}.sql is missing`);
  });
  for (const f of files ?? []) if (!seen.has(f.replace(/\.sql$/, ''))) problems.push(`${f} is not in the journal`);
  return problems;
}

/**
 * Entries of `head` that are not on `target` (by tag) and stamped at or before `target`'s newest entry: once merged
 * they would sit before it in time (VM-455).
 */
export function staleAgainstTarget(head, target) {
  const onTarget = new Set(target.entries.map((e) => e.tag));
  const newest = target.entries.reduce((m, e) => (e.when > m.when ? e : m), { when: -Infinity, tag: '' });
  return head.entries
    .filter((e) => !onTarget.has(e.tag) && e.when <= newest.when)
    .map((e) => `${e.tag} (when ${e.when}) is stamped before ${newest.tag} on the merge target (when ${newest.when})`);
}

/** Re-stamps entries not after their predecessor to predecessor + 1; returns the tags changed. */
export function restamp(journal) {
  const changed = [];
  journal.entries.forEach((e, i) => {
    const prev = journal.entries[i - 1];
    if (prev && !(e.when > prev.when)) {
      e.when = prev.when + 1;
      changed.push(e.tag);
    }
  });
  return changed;
}

const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });

function targetJournal(env) {
  const mergeTo = env.VIBEM_MERGE_TO || 'main';
  for (const ref of [`origin/${mergeTo}`, mergeTo]) {
    const r = git('show', `${ref}:${JOURNAL}`);
    if (r.status === 0) return { ref, journal: JSON.parse(r.stdout) };
  }
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  process.chdir(root);
  const journal = JSON.parse(readFileSync(JOURNAL, 'utf8'));
  if (process.argv.includes('--fix')) {
    const changed = restamp(journal);
    if (changed.length) writeFileSync(JOURNAL, `${JSON.stringify(journal, null, 2)}\n`);
    console.log(changed.length ? `re-stamped: ${changed.join(', ')}` : 'journal already in order');
  }
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
  const problems = journalProblems(journal, files);
  const target = targetJournal(process.env);
  const stale = target ? staleAgainstTarget(journal, target.journal) : [];
  for (const p of problems) console.error(`migrations: ${p}`);
  for (const s of stale) console.warn(`migrations: warning: ${s}; re-stamp it when merging (--fix after renumbering)`);
  const note = problems.length
    ? `${problems.length} journal problem(s)`
    : stale.length
      ? `${stale.length} migration(s) stamped before ${target.ref}'s newest: re-stamp at merge`
      : `${journal.entries.length} migrations in order`;
  console.log(`migrations: ${note}`);
  if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${note}\n`);
  process.exit(problems.length ? 1 : 0);
}
