/**
 * Settings › Updates & backups (task VM-579; SPEC §15 "Backups", task VM-6): the backups in the backup directory
 * (`GET /backups`, newest first — name, time, size, trigger, migrations, "key not included" when the vault key comes
 * from the environment), Back up now (`POST /backup`, a `backup` job followed until it ends), the `backups.*` keys as
 * config rows sharing the page's Save bar, and how to restore (`vibem-master restore` on the stopped master). All of it
 * is owner-only.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Backup, BackupList, Job } from '@vibem/shared';
import { Archive, LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, Pill, StatusPill } from '../../ui/kit.js';
import { bytes } from '../containers/model.js';
import { Button } from '../controls.js';

export const BACKUPS_KEY = ['backups'] as const;

/** The `updates.*` keys (VM-1334), the update smoke check (VM-1132) and the `backups.*` keys inline, in this order. */
export const BACKUP_KEYS = [
  'updates.check',
  'updates.channel',
  'updates.interval_hours',
  'updates.auto_apply',
  'whats_new.smoke_check',
  'backups.interval_hours',
  'backups.keep',
  'backups.path',
  'backups.transcripts',
  'backups.registry',
] as const;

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
  const job = useBackupJob(jobId);
  const start = useMutation({
    mutationFn: () => api.ops.runBackup({ body: {} }) as Promise<{ job_id: string; job: Job }>,
    onSuccess: (r) => {
      qc.setQueryData(['jobs', 'one', r.job_id], r.job);
      setJobId(r.job_id);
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
              <Button kind="primary" disabled={running} onClick={() => start.mutate()}>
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
        {list.error ? (
          <p role="alert" className="px-4 py-3 text-[13px] text-red">
            {forbidden ? 'Only the owner sees and takes backups.' : errorMessage(list.error)}
          </p>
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
                repos, artifacts and transcripts.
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
      {!forbidden && data?.dir ? <RestoreCard path={data.items[0]?.path ?? null} dir={data.dir} /> : null}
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
            : 'Backing up…'}
      </span>
      <Link to={`/activity/jobs?job=${job.id}`} className="ml-auto text-blue hover:underline">
        Open job
      </Link>
    </div>
  );
}

function BackupRow({ backup: b }: { backup: Backup }) {
  return (
    <li className="flex min-w-0 flex-col gap-1 px-4 py-2.5 text-[13px]" data-testid="backup-row">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere]" title={b.path}>
          {b.name}
        </span>
        {b.vault_key === 'external' ? (
          <span title="The vault key comes from VIBEM_MASTER_KEY_FILE: keep a copy of that file yourself, the backup cannot be restored without it.">
            <Pill tone="yellow">key not included</Pill>
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx2">
        <span title={fullTime(b.created_at)}>{ago(b.created_at)}</span>
        <span className="font-mono">{bytes(b.bytes)}</span>
        <span>{triggerLabel(b.trigger)}</span>
        <span>{plural(b.migrations, 'migration')}</span>
        <span className="font-mono">v{b.vibem_version}</span>
      </div>
    </li>
  );
}

const Cmd = ({ children }: { children: string }) => (
  <pre className="overflow-x-auto rounded-md bg-s2 px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre">
    {children}
  </pre>
);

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
          {path ? ' The commands use the newest backup.' : null}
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
