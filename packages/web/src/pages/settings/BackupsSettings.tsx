/**
 * Settings › Updates & backups (task VM-579; SPEC §15 "Backups", task VM-6): the backups in the backup directory
 * (`GET /backups`, newest first — name, time, size, trigger, migrations, "key not included" when the vault key comes
 * from the environment), Back up now (`POST /backup`, a `backup` job followed until it ends), the `backups.*` keys as
 * config rows sharing the page's Save bar, and how to restore (`vibem-master restore` on the stopped master). All of it
 * is owner-only.
 *
 * Parts (VM-1531 on the API of VM-1530): Back up now opens a dialog with a checkbox per part and its size now
 * (`GET /backups/estimate`; ticked = the scheduled selection), all or chosen built-in git repos, and a sensitivity note
 * for the vault key; the followed job shows its progress. Each backup lists its parts with sizes, a `sensitive` badge
 * when it holds the vault key, a download link (`GET /backups/:name/download`, a tar) and Delete with a confirm.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Backup, BackupEstimate, BackupList, BackupPartId, Job } from '@vibem/shared';
import { Archive, Download, LoaderCircle, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, Pill, StatusPill, QueryLoadError } from '../../ui/kit.js';
import { bytes } from '../containers/model.js';
import { Button, Dialog } from '../controls.js';
import { MoveMasterCard } from './MoveMasterCard.js';

export const BACKUPS_KEY = ['backups'] as const;

/** The `updates.*` keys (VM-1334), the update smoke check (VM-1132) and the `backups.*` keys inline, in this order. */
export const BACKUP_KEYS = [
  'updates.check',
  'updates.channel',
  'updates.interval_hours',
  'updates.command',
  'whats_new.smoke_check',
  'backups.interval_hours',
  'backups.keep',
  'backups.path',
  'backups.transcripts',
  'backups.registry',
  'backups.project_files',
  'backups.parts',
] as const;

/** Part names as the page shows them (VM-1531), in the API's order. */
export const PART_LABELS: Record<BackupPartId, string> = {
  database: 'Database',
  vault_key: 'Vault key',
  tls: 'Internal TLS',
  git: 'Built-in git repos',
  artifacts: 'Artifacts',
  transcripts: 'Transcripts',
  registry: 'Registry images',
  node: 'Node settings',
  project_files: 'Project files',
};

const PART_HINTS: Partial<Record<BackupPartId, string>> = {
  database: 'projects, tasks, runs, settings and the encrypted secrets',
  vault_key: 'sensitive: whoever has the backup can read every secret in it',
  tls: 'the CA your nodes pin',
  registry: 'large; images can be rebuilt',
  node: "the in-process node's identity, accounts and settings",
  project_files: 'large files of the projects; can take as much space again as on the master',
};

const CODE = 'rounded-sm bg-s2 px-1 font-mono text-[0.92em]';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

const TRIGGER: Record<string, string> = {
  manual: 'by hand',
  scheduled: 'scheduled',
  admin: 'vibem-master backup',
};

export const triggerLabel = (t: string) => TRIGGER[t] ?? t;

/** "Every 24 h into /data/backups, the newest 7 kept" — the schedule line under the card header. */
export function scheduleLine(list: Pick<BackupList, 'dir' | 'interval_hours' | 'keep'>): string {
  const where = list.dir ? ` into ${list.dir}` : '';
  const keep = `the newest ${list.keep} kept`;
  return list.interval_hours === null
    ? `No scheduled backups${where}; ${keep}.`
    : `Every ${list.interval_hours} h${where}, ${keep}.`;
}

export function useBackups() {
  return useQuery({ queryKey: BACKUPS_KEY, queryFn: () => api.ops.getBackups({}) as Promise<BackupList> });
}

function useBackupJob(id: string | null) {
  return useQuery({
    queryKey: ['jobs', 'one', id],
    enabled: id !== null,
    queryFn: () => api.ops.getJob({ params: { id: id! } }) as Promise<Job>,
    refetchInterval: (q) => (q.state.data && TERMINAL.has(q.state.data.status) ? false : 2000),
  });
}

export function BackupsSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const list = useBackups();
  const qc = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const job = useBackupJob(jobId);
  const start = useMutation({
    mutationFn: (body: { parts: BackupPartId[]; repos?: string[] }) =>
      api.ops.runBackup({ body }) as Promise<{ job_id: string; job: Job }>,
    onSuccess: (r) => {
      qc.setQueryData(['jobs', 'one', r.job_id], r.job);
      setJobId(r.job_id);
      setChoosing(false);
    },
  });
  const status = job.data?.status;
  const running = start.isPending || (jobId !== null && (!status || !TERMINAL.has(status)));
  // The list gains the new backup once the job succeeds.
  useEffect(() => {
    if (status === 'succeeded') void qc.invalidateQueries({ queryKey: BACKUPS_KEY });
  }, [status, qc]);
  const forbidden = list.error instanceof ApiError && list.error.status === 403;
  const shownRows = BACKUP_KEYS.map((p) => rows.find((r) => r.path === p)).filter((r): r is ConfigRow => !!r);
  const data = list.data;
  return (
    <>
      <Card>
        <CardHeader
          title="Backups"
          right={
            data?.dir ? (
              <Button kind="primary" disabled={running} onClick={() => setChoosing(true)}>
                {running ? (
                  <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Archive size={14} aria-hidden="true" />
                )}{' '}
                Back up now
              </Button>
            ) : null
          }
        />
        {forbidden ? (
          <p role="alert" className="px-4 py-3 text-[13px] text-red">
            Only the owner sees and takes backups.
          </p>
        ) : list.error ? (
          <QueryLoadError what="the backups" q={list} />
        ) : !data ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : !data.dir ? (
          <p className="px-4 py-3 text-[13px] text-tx2">
            This master keeps its database in memory: there is nothing to back up.
          </p>
        ) : (
          <>
            <p className="border-b border-bd px-4 py-2 text-[12px] break-words text-tx2">
              <span className="block max-w-[72ch]">
                {scheduleLine(data)} A backup holds the database, the vault key, the internal CA, the built-in git
                repos, artifacts and transcripts; Back up now lets you pick the parts. Backups of chosen parts are
                counted apart: they do not delay a scheduled one or push out older full ones.
              </span>
            </p>
            <JobLine jobId={jobId} job={job.data ?? null} error={start.error ?? job.error} />
            {data.items.length === 0 ? (
              <p className="px-4 py-3 text-[13px] text-tx2" data-testid="backups-empty">
                No backups yet.{' '}
                {data.interval_hours === null
                  ? 'Back up now, or set an interval below.'
                  : 'The first scheduled one runs within an hour of the start; Back up now takes one at once.'}
              </p>
            ) : (
              <ul className="divide-y divide-bd" data-testid="backups-list">
                {data.items.map((b) => (
                  <BackupRow key={b.name} backup={b} />
                ))}
              </ul>
            )}
          </>
        )}
      </Card>
      {!forbidden && shownRows.length ? (
        <Card>
          <CardHeader title="Update and backup settings" />
          <ConfigTable
            rows={shownRows}
            allRows={rows}
            layer="global"
            pending={editing.pending}
            selected={editing.selected}
            onSelect={editing.select}
            explainInline
            onEdit={editing.edit}
            onUndo={editing.undo}
            errors={editing.fieldErrors}
            saving={editing.saving}
          />
        </Card>
      ) : null}
      {!forbidden && data?.dir ? <RestoreCard path={restorePath(data.items)} dir={data.dir} /> : null}
      <MoveMasterCard refused={forbidden ? 'Only the owner exports and imports the settings.' : null} />
      {choosing ? (
        <BackUpDialog
          busy={start.isPending}
          error={start.error}
          onClose={() => {
            setChoosing(false);
            start.reset();
          }}
          onStart={(body) => start.mutate(body)}
        />
      ) : null}
      <Card>
        <CardHeader title="Updates" />
        <p className="px-4 py-3 text-[13px] text-tx2">
          <span className="block max-w-[72ch]">
            Node updates are on each node&apos;s page (
            <Link to="/nodes" className="text-blue hover:underline">
              Nodes
            </Link>{' '}
            › a node › System). A native install updates the master with <code className={CODE}>vibem self-update</code>
            , which backs it up first.
          </span>
        </p>
      </Card>
    </>
  );
}

/** The followed Back up now job: running (with a link to the job), done, or why it failed. */
function JobLine({ jobId, job, error }: { jobId: string | null; job: Job | null; error: unknown }) {
  if (error)
    return (
      <p role="alert" className="border-b border-bd px-4 py-2 text-[12px] break-words text-red">
        {errorMessage(error)}
      </p>
    );
  if (!jobId || !job) return null;
  const done = job.status === 'succeeded';
  return (
    <div
      role="status"
      data-testid="backup-job"
      className="flex flex-wrap items-center gap-2 border-b border-bd px-4 py-2 text-[12px]"
    >
      <StatusPill status={job.status} />
      <span className={job.status === 'failed' ? 'min-w-0 break-words text-red' : 'text-tx2'}>
        {done
          ? 'Backup taken.'
          : job.status === 'failed' || job.status === 'cancelled'
            ? `Backup ${job.status}${job.error ? `: ${job.error}` : '.'}`
            : `Backing up… ${Math.round(job.progress.percent)}%${job.progress.message ? ` (${job.progress.message})` : ''}`}
      </span>
      <Link to={`/activity/jobs?job=${job.id}`} className="ml-auto text-blue hover:underline">
        Open job
      </Link>
    </div>
  );
}

function BackupRow({ backup: b }: { backup: Backup }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.ops.deleteBackup({ params: { name: b.name } }),
    onSuccess: () => {
      setConfirming(false);
      void qc.invalidateQueries({ queryKey: BACKUPS_KEY });
    },
  });
  // Opens clean: the error of an earlier try is not one of this dialog (VM-2679).
  const confirm = () => {
    if (!remove.isPending) remove.reset();
    setConfirming(true);
  };
  return (
    <li className="flex min-w-0 flex-col gap-1 px-4 py-2.5 text-[13px]" data-testid="backup-row">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere]" title={b.path}>
          {b.name}
        </span>
        {b.sensitive ? (
          <span title="It holds the vault key: whoever has this backup can read every secret in it. Keep downloads safe.">
            <Pill tone="red">sensitive</Pill>
          </span>
        ) : null}
        {b.vault_key === 'external' ? (
          <span title="The vault key comes from VIBEM_MASTER_KEY_FILE: keep a copy of that file yourself, the backup cannot be restored without it.">
            <Pill tone="yellow">key not included</Pill>
          </span>
        ) : null}
        {b.vault_key === 'excluded' ? (
          <span title="Left out on request: the secrets in its database open only with this master's key.">
            <Pill tone="yellow">no vault key</Pill>
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <a
            href={api.url('downloadBackup', { params: { name: b.name } })}
            download={`${b.name}.tar`}
            aria-label={`Download ${b.name}`}
            title="Download as a tar archive"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-bd bg-s2 text-tx hover:bg-s3 max-md:h-11 max-md:w-11"
          >
            <Download size={14} aria-hidden="true" />
          </a>
          <Button square label={`Delete ${b.name}`} title="Delete this backup" onClick={confirm}>
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        </span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx2">
        <span title={fullTime(b.created_at)}>{ago(b.created_at)}</span>
        <span className="font-mono">{bytes(b.bytes)}</span>
        <span>{triggerLabel(b.trigger)}</span>
        <span>{plural(b.migrations, 'migration')}</span>
        <span className="font-mono">v{b.vibem_version}</span>
      </div>
      <div className="flex flex-wrap gap-1 text-[11px]" data-testid="backup-parts">
        {b.parts.map((part) => {
          const size = b.sizes.find((s) => s.part === part);
          const repos = part === 'git' && b.repos ? `: ${b.repos.join(', ')}` : '';
          return (
            <span
              key={part}
              className="max-w-full rounded-sm bg-s2 px-1.5 py-0.5 text-tx2 [overflow-wrap:anywhere]"
              title={size ? `${plural(size.files, 'file')}, ${bytes(size.bytes)}` : undefined}
            >
              {PART_LABELS[part] ?? part}
              {repos}
              {size ? <span className="ml-1 font-mono text-tx3">{bytes(size.bytes)}</span> : null}
            </span>
          );
        })}
      </div>
      {confirming ? (
        <Dialog
          title="Delete backup"
          onClose={() => setConfirming(false)}
          actions={
            <>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button kind="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          <p className="[overflow-wrap:anywhere]">
            Delete <span className="font-mono text-tx">{b.name}</span> ({bytes(b.bytes)}) from the backup directory?
            This cannot be undone.
          </p>
          {remove.error ? (
            <p role="alert" className="mt-2 text-red">
              {errorMessage(remove.error)}
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </li>
  );
}

/** Back up now (VM-1531): the parts with their size now, all or chosen built-in repos. */
function BackUpDialog({
  busy,
  error,
  onClose,
  onStart,
}: {
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onStart: (body: { parts: BackupPartId[]; repos?: string[] }) => void;
}) {
  const estimate = useQuery({
    queryKey: ['backups', 'estimate'],
    queryFn: () => api.ops.getBackupEstimate({}) as Promise<BackupEstimate>,
    staleTime: 0,
  });
  const [picked, setPicked] = useState<Set<BackupPartId> | null>(null);
  const [pickRepos, setPickRepos] = useState(false);
  const [repos, setRepos] = useState<Set<string>>(new Set());
  const e = estimate.data;
  // Ticked at first: the scheduled selection, of what is there.
  const parts = picked ?? new Set(e?.parts.filter((p) => p.scheduled && p.available).map((p) => p.part) ?? []);
  const toggle = (part: BackupPartId, on: boolean) => {
    const next = new Set(parts);
    if (on) next.add(part);
    else next.delete(part);
    setPicked(next);
  };
  const ordered = e ? e.parts.filter((p) => parts.has(p.part)).map((p) => p.part) : [];
  const gitBytes = pickRepos
    ? (e?.repos.filter((r) => repos.has(r.name)).reduce((n, r) => n + r.bytes, 0) ?? 0)
    : (e?.parts.find((p) => p.part === 'git')?.bytes ?? 0);
  const total =
    e?.parts.filter((p) => parts.has(p.part)).reduce((n, p) => n + (p.part === 'git' ? gitBytes : p.bytes), 0) ?? 0;
  const needRepos = parts.has('git') && pickRepos && repos.size === 0;
  return (
    <Dialog
      title="Back up now"
      onClose={onClose}
      anchor="top"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={busy || !e || ordered.length === 0 || needRepos}
            onClick={() =>
              onStart({
                parts: ordered,
                ...(parts.has('git') && pickRepos ? { repos: [...repos].sort() } : {}),
              })
            }
          >
            {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : null}
            Back up {e ? bytes(total) : ''}
          </Button>
        </>
      }
    >
      {estimate.error ? (
        <p role="alert" className="text-red">
          {errorMessage(estimate.error)}
        </p>
      ) : !e ? (
        <p className="text-tx3">Measuring the parts…</p>
      ) : (
        <div className="flex flex-col gap-1" role="group" aria-label="Parts">
          {e.parts.map((p) => (
            <div key={p.part} className="flex min-w-0 flex-col">
              <label className="flex min-w-0 items-start gap-2 py-1 max-md:min-h-11 max-md:items-center">
                <input
                  type="checkbox"
                  className="mt-0.5 max-md:mt-0"
                  checked={parts.has(p.part)}
                  disabled={!p.available}
                  onChange={(ev) => toggle(p.part, ev.target.checked)}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className={p.available ? 'text-tx' : 'text-tx3'}>{PART_LABELS[p.part]}</span>
                    <span className="font-mono text-[12px] text-tx3">
                      {p.available ? bytes(p.part === 'git' && pickRepos ? gitBytes : p.bytes) : 'nothing here'}
                    </span>
                  </span>
                  {PART_HINTS[p.part] ? (
                    <span
                      className={`text-[12px] ${p.part === 'vault_key' && parts.has('vault_key') ? 'text-red' : 'text-tx3'}`}
                    >
                      {PART_HINTS[p.part]}
                    </span>
                  ) : null}
                </span>
              </label>
              {p.part === 'git' && parts.has('git') && e.repos.length > 0 ? (
                <div className="ml-6 flex flex-col gap-1 pb-1">
                  <label className="inline-flex items-center gap-2 max-md:min-h-11">
                    <input type="checkbox" checked={pickRepos} onChange={(ev) => setPickRepos(ev.target.checked)} />
                    <span className="text-tx">Only some repos</span>
                  </label>
                  {pickRepos ? (
                    <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto" role="group" aria-label="Repos">
                      {e.repos.map((r) => (
                        <label key={r.name} className="flex min-w-0 items-center gap-2 max-md:min-h-11">
                          <input
                            type="checkbox"
                            checked={repos.has(r.name)}
                            onChange={(ev) => {
                              const next = new Set(repos);
                              if (ev.target.checked) next.add(r.name);
                              else next.delete(r.name);
                              setRepos(next);
                            }}
                          />
                          <span className="min-w-0 font-mono text-[12px] text-tx [overflow-wrap:anywhere]">
                            {r.name}
                          </span>
                          <span className="ml-auto shrink-0 font-mono text-[12px] text-tx3">{bytes(r.bytes)}</span>
                        </label>
                      ))}
                    </div>
                  ) : null}
                  {needRepos ? <span className="text-[12px] text-red">Choose at least one repo.</span> : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-red">
          {errorMessage(error)}
        </p>
      ) : null}
    </Dialog>
  );
}

const Cmd = ({ children }: { children: string }) => (
  <pre className="overflow-x-auto rounded-md bg-s2 px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre">
    {children}
  </pre>
);

/** The newest backup with the database: a copy of chosen parts without it does not bring the master back (VM-2384). */
export function restorePath(items: readonly Pick<Backup, 'path' | 'parts'>[]): string | null {
  return items.find((b) => b.parts.includes('database'))?.path ?? null;
}

/** How to restore: `vibem-master restore` on the stopped master (README "Backups"). */
function RestoreCard({ path, dir }: { path: string | null; dir: string }) {
  const target = path ?? `${dir}/vibem-backup-<time>`;
  return (
    <Card>
      <CardHeader title="Restore" />
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3 text-[13px] text-tx2">
        <p className="max-w-[72ch]">
          A restore replaces the master&apos;s state with a backup: stop the master, run the restore with its admin
          command, start it again. It checks the backup before changing anything; <code className={CODE}>--force</code>{' '}
          moves the current state aside (<code className={CODE}>pre-restore-&lt;time&gt;</code> in the data dir).
          Pending migrations run at the next start.
          {path ? ' The commands use the newest backup with the database.' : null}
        </p>
        <p className="text-tx">Docker Compose</p>
        <Cmd>{`docker compose --profile master stop master
docker compose --profile master run --rm --no-deps master \\
  vibem-master restore ${target} --force
docker compose --profile master start master`}</Cmd>
        <p className="text-tx">Native install</p>
        <Cmd>{`sudo systemctl stop vibemachine-master
sudo vibem-master restore ${target} --force
sudo systemctl start vibemachine-master`}</Cmd>
        <p className="text-[12px] text-tx3">
          Run the restore as the user the master service runs as (root by default).
        </p>
      </div>
    </Card>
  );
}
