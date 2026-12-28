/**
 * Settings › Diagnostics › Database (task VM-2835; SPEC §15 "Database maintenance"), expert mode, owner only: integrity
 * check, copies with Copy now, pending migrations with Apply, the scan for secrets in plain text (where, never what), and SQL…
 * ({@link SqlDialog}).
 * An action blocks the master while it runs. The master keeps how each one ended (`GET /admin/db/last`) and answers that
 * after the running one, so a page reloaded meanwhile shows the action as running (a mark in this tab), then its result.
 * The node page's repair of a stored status ({@link NodeStatusDialog}) ends up in the same record.
 */
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  DbBackup,
  DbBackupList,
  DbIntegrity,
  DbMaintenanceLast,
  DbMigrations,
  DbRepairResult,
  DbSecretScan,
  Node,
  NodeStatus,
} from '@vibem/shared';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { dbBytes } from './DatabaseCard.js';
import { SqlDialog } from './DatabaseSql.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

export const DB_MAINTENANCE_ID = 'database';
const ROOT = 'admin-db';
export const DB_LAST_KEY = [ROOT, 'last'] as const;
export const DB_COPIES_KEY = [ROOT, 'copies'] as const;
export const DB_MIGRATIONS_KEY = [ROOT, 'migrations'] as const;

type Action = Exclude<keyof DbMaintenanceLast, 'node_status'>;
type LastRun<K extends keyof DbMaintenanceLast> = NonNullable<DbMaintenanceLast[K]>;

const CALLS: Record<Action, () => Promise<unknown>> = {
  integrity: () => api.ops.getDbIntegrity({}),
  backup: () => api.ops.createDbBackup({ body: {} }),
  migrations: () => api.ops.applyDbMigrations({}),
  scan: () => api.ops.scanDbSecrets({}),
};

/** The action this tab started and has seen no end of: survives a reload. */
export interface RunningMark {
  action: Action;
  at: number;
}
const MARK_KEY = 'vibem.db-maintenance';

export function readMark(): RunningMark | null {
  try {
    const m = JSON.parse(sessionStorage.getItem(MARK_KEY) ?? 'null') as RunningMark | null;
    return m && Object.hasOwn(CALLS, m.action) && typeof m.at === 'number' ? m : null;
  } catch {
    return null;
  }
}
function writeMark(m: RunningMark | null): void {
  try {
    if (m) sessionStorage.setItem(MARK_KEY, JSON.stringify(m));
    else sessionStorage.removeItem(MARK_KEY);
  } catch {
    // No storage: only the progress after a reload is lost, the result comes from the master.
  }
}

const isRefused = (err: unknown) => err instanceof ApiError && (err.status === 401 || err.status === 403);

function useDbAction(action: Action) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: [ROOT, action],
    mutationFn: CALLS[action],
    onMutate: () => writeMark({ action, at: Date.now() }),
    // Pending until the card has the new state: the button and the result change together.
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: [ROOT] });
      writeMark(null);
    },
  });
}

/** Seconds since `at`, counting. */
function Elapsed({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{`${Math.max(0, Math.round((now - at) / 1000))} s`}</>;
}

export function DatabaseMaintenanceCard() {
  const me = useMe().data;
  const notOwner = !!me && me.scope !== 'owner';
  const last = useQuery({
    queryKey: DB_LAST_KEY,
    queryFn: () => api.ops.getDbMaintenanceLast({}) as Promise<DbMaintenanceLast>,
    enabled: !notOwner,
  });
  const copies = useQuery({
    queryKey: DB_COPIES_KEY,
    queryFn: () => api.ops.getDbBackups({}) as Promise<DbBackupList>,
    enabled: !notOwner,
  });
  const migrations = useQuery({
    queryKey: DB_MIGRATIONS_KEY,
    queryFn: () => api.ops.getDbMigrations({}) as Promise<DbMigrations>,
    enabled: !notOwner,
  });
  const integrity = useDbAction('integrity');
  const backup = useDbAction('backup');
  const apply = useDbAction('migrations');
  const scan = useDbAction('scan');
  const [confirming, setConfirming] = useState(false);
  const [asking, setAsking] = useState(false);
  // Also one started before this card was left and opened again.
  const pending = useMutationState({
    filters: { mutationKey: [ROOT], status: 'pending' },
    select: (m): RunningMark => ({ action: m.options.mutationKey![1] as Action, at: m.state.submittedAt }),
  })[0];
  const [mark] = useState(readMark);
  // After a reload: the master answers `last` once the action has ended.
  const answered = !!last.data || !!last.error;
  const running = pending ?? (answered ? null : mark);
  useEffect(() => {
    if (answered && !pending) writeMark(null);
  }, [answered, pending]);

  const refused = notOwner || [last, copies, migrations].some((q) => isRefused(q.error));
  const noCopies = !!copies.data && !copies.data.dir;
  const off = refused || !!running;
  const why = refused ? NOT_ALLOWED : undefined;
  const run = <K extends Action>(action: K): LastRun<K> | null => (last.data?.[action] as LastRun<K> | null) ?? null;
  const copyFirst = `A copy of the database is taken first${copies.data?.dir ? `, into ${copies.data.dir}` : ''}. The result names it.`;
  const count = migrations.data?.pending.length ?? 0;
  const unread = !refused ? last.error : null;

  return (
    <Card id={DB_MAINTENANCE_ID}>
      <CardHeader title="Database" />
      <p className="px-4 pt-3 text-[12px] text-tx3">
        {refused
          ? NOT_ALLOWED
          : 'While a check, copy or scan runs the master answers nothing else, usually for a few seconds. Results stay here until the master restarts.'}
      </p>
      {unread ? <Note tone="red">{`Earlier results could not be read: ${errorMessage(unread)}`}</Note> : null}
      <div className="divide-y divide-bd">
        <Section
          title="Integrity"
          text="Looks for damaged pages and rows that point at missing ones. Changes nothing."
          button={
            <Button disabled={off} {...(why ? { title: why } : {})} onClick={() => integrity.mutate()}>
              Check integrity
            </Button>
          }
          busy={
            running?.action === 'integrity' ? (
              <>
                Checking… <Elapsed at={running.at} />
              </>
            ) : null
          }
          error={integrity.error}
          last={run('integrity')}
        >
          {(r: DbIntegrity) => <IntegrityResult result={r} />}
        </Section>

        <Section
          title="Copies"
          text={
            noCopies
              ? 'This master has no database file to copy.'
              : `A consistent copy next to the running master${copies.data ? `; the newest ${copies.data.keep} are kept` : ''}.`
          }
          button={
            <Button disabled={off || noCopies} {...(why ? { title: why } : {})} onClick={() => backup.mutate()}>
              Copy now
            </Button>
          }
          busy={
            running?.action === 'backup' ? (
              <>
                Copying… <Elapsed at={running.at} />
              </>
            ) : null
          }
          error={backup.error}
          last={run('backup')}
          below={
            refused ? null : copies.error ? (
              <ErrorLine className="text-[12px]">{errorMessage(copies.error)}</ErrorLine>
            ) : copies.data ? (
              <CopyList items={copies.data.items} />
            ) : (
              <p className="text-[12px] text-tx3">Loading…</p>
            )
          }
        >
          {(r: DbBackup) => <p>{`Copied to ${r.name} (${dbBytes(r.bytes)}).`}</p>}
        </Section>

        <Section
          title="Migrations"
          text={
            refused
              ? 'Changes of the database layout that a new version brings.'
              : migrations.error
                ? 'The state of the migrations could not be read.'
                : !migrations.data
                  ? 'Loading…'
                  : count
                    ? `${plural(count, 'migration')} of this version not applied. ${copyFirst}`
                    : `All ${migrations.data.migrations.length} migrations of this version are applied.`
          }
          button={
            count || refused ? (
              <Button
                disabled={off || noCopies}
                {...(why ? { title: why } : {})}
                onClick={() => {
                  apply.reset();
                  setConfirming(true);
                }}
              >
                Apply…
              </Button>
            ) : null
          }
          busy={
            running?.action === 'migrations' ? (
              <>
                Copying, then applying… <Elapsed at={running.at} />
              </>
            ) : null
          }
          error={apply.error}
          last={run('migrations')}
          below={
            refused ? null : (
              <>
                {migrations.error ? (
                  <ErrorLine className="text-[12px]">{errorMessage(migrations.error)}</ErrorLine>
                ) : null}
                {count ? <PendingList migrations={migrations.data!} /> : null}
                {migrations.data?.unknown ? (
                  <p className="text-[12px] text-yellow">
                    {`${plural(migrations.data.unknown, 'applied migration')} unknown to this version: a newer one ran on this database.`}
                  </p>
                ) : null}
              </>
            )
          }
        >
          {(r: DbRepairResult) => <RepairResult result={r} />}
        </Section>

        <Section
          title="Secrets in plain text"
          text="Looks in every text column for values that look like tokens or are in the vault. Shows only where they are, never the value."
          button={
            <Button
              disabled={off}
              {...(why ? { title: why } : {})}
              label="Scan for secrets in plain text"
              onClick={() => scan.mutate()}
            >
              Scan for secrets
            </Button>
          }
          busy={
            running?.action === 'scan' ? (
              <>
                Scanning… <Elapsed at={running.at} />
              </>
            ) : null
          }
          error={scan.error}
          last={run('scan')}
        >
          {(r: DbSecretScan) => <ScanResult result={r} />}
        </Section>

        <Section
          title="SQL"
          text="For a question no page answers. Reads by default; columns with secrets are hidden."
          button={
            <Button disabled={off} {...(why ? { title: why } : {})} onClick={() => setAsking(true)}>
              SQL…
            </Button>
          }
          busy={null}
          error={null}
          last={null}
        >
          {() => null}
        </Section>

        {last.data?.node_status && !refused ? (
          <div className="px-4 py-3 text-[13px]">
            <p className="font-[600] text-tx">Node status</p>
            <LastResult last={last.data.node_status}>{(r) => <RepairResult result={r} />}</LastResult>
          </div>
        ) : null}
      </div>
      {asking && !refused ? <SqlDialog copyDir={copies.data?.dir || null} onClose={() => setAsking(false)} /> : null}
      {confirming && migrations.data ? (
        <Dialog
          title={`Apply ${plural(count, 'migration')}?`}
          onClose={() => setConfirming(false)}
          actions={
            <>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button
                kind="primary"
                disabled={off || !count}
                onClick={() => {
                  setConfirming(false);
                  apply.mutate();
                }}
              >
                Copy and apply
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-2 [overflow-wrap:anywhere]">
            <PendingList migrations={migrations.data} />
            <p>{copyFirst}</p>
            <p>Without a copy nothing is applied.</p>
          </div>
        </Dialog>
      ) : null}
    </Card>
  );
}

/** One action: what it does, its button, then its progress or how it last ended. */
function Section<R>({
  title,
  text,
  button,
  busy,
  error,
  last,
  below,
  children,
}: {
  title: string;
  text: string;
  button: ReactNode;
  busy: ReactNode;
  /** Of this page's own call; the master's record of the failure is shown instead when there is one. */
  error: unknown;
  last: { at: string; ms: number; error: string | null; result: R | null } | null;
  below?: ReactNode;
  children: (result: R) => ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-[220px]">
          <h3 className="font-[600] text-tx">{title}</h3>
          <p className="text-tx2 [overflow-wrap:anywhere]">{text}</p>
        </div>
        {button}
      </div>
      {busy ? (
        <p role="status" className="text-blue">
          {busy}
        </p>
      ) : (
        <>
          {error && !last?.error ? <ErrorLine className="text-[12px]">{errorMessage(error)}</ErrorLine> : null}
          {last ? <LastResult last={last}>{children}</LastResult> : null}
        </>
      )}
      {below}
    </section>
  );
}

function LastResult<R>({
  last,
  children,
}: {
  last: { at: string; ms: number; error: string | null; result: R | null };
  children: (result: R) => ReactNode;
}) {
  return (
    <div role="status" className="min-w-0 text-tx2 [overflow-wrap:anywhere]">
      {last.error ? <p className="text-red">{`Failed: ${last.error}`}</p> : null}
      {last.result ? children(last.result) : null}
      <p className="text-[11.5px] text-tx3" title={fullTime(last.at)}>
        {`${ago(last.at)}, took ${last.ms < 1000 ? `${last.ms} ms` : `${(last.ms / 1000).toFixed(1)} s`}`}
      </p>
    </div>
  );
}

const LIST = 'flex max-h-60 min-w-0 flex-col gap-1 overflow-y-auto font-mono text-[12px] [overflow-wrap:anywhere]';

function IntegrityResult({ result: r }: { result: DbIntegrity }) {
  if (r.ok) return <p className="text-green">No problems found.</p>;
  const n = r.integrity.length + r.foreign_keys.length;
  return (
    <>
      <p className="text-red">{`${plural(n, 'problem')} found. Take a copy before you repair anything.`}</p>
      <ul aria-label="Integrity problems" className={`mt-1 ${LIST}`}>
        {r.integrity.map((line, i) => (
          <li key={`i${i}`}>{line}</li>
        ))}
        {r.foreign_keys.map((f, i) => (
          <li key={`f${i}`}>{`${f.table} row ${f.rowid ?? '?'} points at a missing row of ${f.parent}`}</li>
        ))}
      </ul>
    </>
  );
}

export function RepairResult({ result: r }: { result: DbRepairResult }) {
  return (
    <>
      <p>{r.what}</p>
      <p>
        Copy taken first: <span className="font-mono text-[12px]">{r.backup.path}</span>
      </p>
    </>
  );
}

function CopyList({ items }: { items: readonly DbBackup[] }) {
  if (!items.length) return <p className="text-[12px] text-tx3">No copies yet.</p>;
  return (
    <ul aria-label="Database copies" className="divide-y divide-bd rounded-md border border-bd">
      {items.map((c) => (
        <li key={c.name} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-[12px]">
          <span className="text-tx" title={fullTime(c.created_at)}>
            {ago(c.created_at)}
          </span>
          {/* A copy that ran out of space stays as an empty file (VM-2466). */}
          {c.bytes === 0 ? (
            <Pill tone="red">empty, not usable</Pill>
          ) : (
            <span className="text-tx2">{dbBytes(c.bytes)}</span>
          )}
          <span className="min-w-0 basis-full font-mono text-tx3 [overflow-wrap:anywhere]">{c.path}</span>
        </li>
      ))}
    </ul>
  );
}

function PendingList({ migrations }: { migrations: DbMigrations }) {
  return (
    <ul aria-label="Pending migrations" className={LIST}>
      {migrations.migrations
        .filter((m) => !m.applied)
        .map((m) => (
          <li key={m.tag}>
            {m.tag}
            {m.out_of_order ? <span className="font-sans text-tx3"> (skipped: a newer one is applied)</span> : null}
          </li>
        ))}
    </ul>
  );
}

function ScanResult({ result: r }: { result: DbSecretScan }) {
  const found = r.findings.filter((f) => !f.expected);
  const expected = r.findings.filter((f) => f.expected);
  const rows = (list: DbSecretScan['findings'], label: string) => (
    <ul aria-label={label} className={`mt-1 ${LIST}`}>
      {list.map((f) => (
        <li key={`${f.table}.${f.column}`}>
          {`table ${f.table}, column ${f.column}`}
          <span className="font-sans text-tx3">{` · ${plural(f.rows, 'row')}`}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {found.length ? (
        <>
          <p className="text-yellow">{`${plural(found.length, 'column')} with values that look like secrets:`}</p>
          {rows(found, 'Secrets in plain text')}
        </>
      ) : (
        <p className="text-green">No secrets where they do not belong.</p>
      )}
      {expected.length ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-[12px] text-tx2 max-md:py-3">
            {`${plural(expected.length, 'column')} in tables that hold credentials by design`}
          </summary>
          {rows(expected, 'Credential tables')}
        </details>
      ) : null}
      <p className="text-[12px] text-tx3">{`${r.values.toLocaleString('en-US')} values in ${plural(r.tables, 'table')} scanned.`}</p>
    </>
  );
}

const STATUSES: { value: NodeStatus; text: string }[] = [
  { value: 'ready', text: 'ready: takes runs' },
  { value: 'cordoned', text: 'cordoned: takes no new runs' },
  { value: 'draining', text: 'draining: active runs finish, no new ones' },
  { value: 'unreachable', text: 'unreachable: until its next heartbeat' },
];
const REASON_MIN = 3;

/** Node page › Set status…: repairs a stored status that is wrong (a stuck cordon, a node left draining). */
export function NodeStatusDialog({ node, onClose }: { node: Node; onClose: () => void }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const refused = !!me && me.scope !== 'owner';
  const [was] = useState(node.status);
  const [status, setStatus] = useState<NodeStatus>(was === 'ready' ? 'cordoned' : 'ready');
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api.ops.setDbNodeStatus({
        params: { id: node.id },
        body: { status, reason: reason.trim() },
      }) as Promise<DbRepairResult>,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['nodes'] }),
    onSettled: () => void qc.invalidateQueries({ queryKey: [ROOT] }),
  });
  const ok = !refused && !save.isPending && status !== was && reason.trim().length >= REASON_MIN;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok) save.mutate();
  };
  if (save.data)
    return (
      <Dialog title={`Status of ${node.name} set`} onClose={onClose} actions={<Button onClick={onClose}>Close</Button>}>
        <div role="status" className="flex flex-col gap-2 [overflow-wrap:anywhere]">
          <RepairResult result={save.data} />
        </div>
      </Dialog>
    );
  return (
    <Dialog
      title={`Set status of ${node.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok} onClick={() => submit()}>
            {save.isPending ? 'Copying, then setting…' : 'Copy and set status'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p>
          {`Only for a stored status that is wrong; it is “${was}” now. Cordon, Uncordon and Drain are the normal way.`}
        </p>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          New status
          <select
            className={INPUT}
            value={status}
            disabled={refused}
            onChange={(e) => setStatus(e.target.value as NodeStatus)}
          >
            {STATUSES.map((s) => (
              <option key={s.value} value={s.value} disabled={s.value === was}>
                {s.text}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          Reason (kept in Activity)
          <input
            className={INPUT}
            value={reason}
            disabled={refused}
            maxLength={500}
            placeholder="stuck after a failed update"
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <p className="text-[12px]">
          A copy of the database is taken first; the result names it. Without a copy nothing changes.
        </p>
        {refused ? <p className="text-[12px] text-tx3">{NOT_ALLOWED}</p> : null}
        {save.error ? <ErrorLine className="text-[12px]">{errorMessage(save.error)}</ErrorLine> : null}
      </form>
    </Dialog>
  );
}
