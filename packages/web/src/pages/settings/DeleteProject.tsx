/**
 * Delete project (decision 65, tasks 452/453): the Danger zone card with the deletion dialog — the plan from
 * `GET /projects/:id/deletion-plan` (repos VibeMachine created with a "keep" checkbox each, external remotes listed as
 * unlinked, database rows, secrets, node data), the 7-day trash note, and the project slug typed to confirm — and the
 * Projects › Trash list with Restore and "Delete now" (a second confirmation; purges at once).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DeletionPlan, Project } from '@vibem/shared';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, ErrorLine, Note, QueryLoadError } from '../../ui/kit.js';
import { useTrash } from '../../ui/projects.js';
import { Button, Dialog } from '../controls.js';

/** The typed text confirms when it is the project's slug or name (as the API checks it). */
export function confirmsDeletion(project: Pick<Project, 'slug' | 'name'>, typed: string): boolean {
  const t = typed.trim();
  return t !== '' && (t === project.slug || t === project.name);
}

/** "12 tasks, 3 milestones, …" without the zero counts. */
export function dbSummary(db: DeletionPlan['db']): string {
  const parts = Object.entries(db)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => {
      const noun = k.replace(/_/g, ' ');
      // Mass nouns read wrong as a bare count ('9 memory'): name what is counted (VM-427).
      if (noun === 'memory') return `${n} memory ${n === 1 ? 'entry' : 'entries'}`;
      return `${n} ${n === 1 ? noun.replace(/s$/, '') : noun}`;
    });
  return parts.length ? parts.join(', ') : 'no rows besides the project';
}

/** While live runs block the deletion the dialog asks again, so it goes on once the last one ended (VM-2710). */
export const planRefetchMs = (plan: Pick<DeletionPlan, 'live_runs'> | undefined): number | false =>
  plan && plan.live_runs > 0 ? 3_000 : false;

/**
 * A refusal for live runs holds only until the plan is read again (VM-3001): from then on the plan's own line says
 * whether runs are live. Every other error stays until the next try.
 */
export function refusalStands(error: unknown, triedAt: number, planReadAt: number): boolean {
  if (!error) return false;
  const reason = error instanceof ApiError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
  return reason !== 'live_runs' || planReadAt <= triedAt;
}

export function DeleteProjectCard({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  return (
    <Card className="border-red/50">
      <CardHeader title="Delete project" />
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <p className="min-w-0 flex-1 text-[13px] text-tx2">
          Moves the project to the trash for a few days, then removes its repos VibeMachine created, its data on every
          node and in the database. Archive keeps everything instead.
        </p>
        <Button kind="danger" onClick={() => setOpen(true)} disabled={project.internal}>
          Delete project…
        </Button>
      </div>
      {open ? <DeleteProjectDialog project={project} onClose={() => setOpen(false)} /> : null}
    </Card>
  );
}

function DeleteProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [typed, setTyped] = useState('');
  const planKey = ['projects', project.id, 'deletion-plan'];
  const plan = useQuery({
    queryKey: planKey,
    queryFn: () => api.ops.getDeletionPlan({ params: { id: project.id }, query: {} }) as Promise<DeletionPlan>,
    refetchInterval: (q) => planRefetchMs(q.state.data),
  });
  const del = useMutation({
    mutationFn: () =>
      api.ops.deleteProject({
        params: { id: project.id },
        body: { confirm: typed.trim(), ...(keep.size ? { keep_repos: [...keep] } : {}) },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      onClose();
      void navigate('/projects?status=trash');
    },
    // Refused, e.g. for a run that started meanwhile: the plan says so.
    onError: () => void qc.invalidateQueries({ queryKey: planKey }),
  });
  const p = plan.data;
  const ok = confirmsDeletion(project, typed) && p !== undefined && p.live_runs === 0;
  const toggle = (name: string, on: boolean) => {
    const next = new Set(keep);
    if (on) next.add(name);
    else next.delete(name);
    setKeep(next);
  };
  return (
    <Dialog
      size="wide"
      title={`Delete ${project.name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={!ok || del.isPending} onClick={() => del.mutate()}>
            Delete project
          </Button>
        </>
      }
    >
      <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
        {plan.error ? (
          <ErrorLine>{errorMessage(plan.error)}</ErrorLine>
        ) : !p ? (
          <p>Loading the deletion plan…</p>
        ) : (
          <>
            <p>
              The project goes to the <b className="text-tx">trash for {plural(p.retention_days, 'day')}</b>: hidden, no
              runs or chats, restorable from Projects › Trash. Then it is purged:
            </p>
            <section aria-label="Repos">
              <h3 className="mb-1 text-[12px] font-semibold tracking-wide text-tx3 uppercase">Repos</h3>
              {p.repos.length === 0 ? <p>No repos.</p> : null}
              <ul className="flex flex-col gap-1.5">
                {p.repos.map((r) => (
                  <li key={r.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-mono text-tx">{r.name}</span>
                    {r.action === 'unlink' ? (
                      <span className="text-tx3">external remote — unlinked, not deleted</span>
                    ) : (
                      <label className="flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={keep.has(r.name)}
                          onChange={(e) => toggle(r.name, e.target.checked)}
                        />
                        <span>Keep on the git provider</span>
                        <span className="text-tx3">{keep.has(r.name) ? '(kept)' : '(deleted at purge)'}</span>
                      </label>
                    )}
                    <span className="w-full truncate font-mono text-[11px] text-tx3" title={r.remote}>
                      {r.remote || '(no remote)'}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
            <section aria-label="Data">
              <h3 className="mb-1 text-[12px] font-semibold tracking-wide text-tx3 uppercase">Data</h3>
              <ul className="list-disc pl-5">
                <li>Database: {dbSummary(p.db)}.</li>
                <li>Every node: {p.node_data.join(', ')}.</li>
                {p.secrets.length ? (
                  <li className="[overflow-wrap:anywhere]">Secrets used only here: {p.secrets.join(', ')}.</li>
                ) : null}
              </ul>
            </section>
            {p.live_runs ? (
              // A plain red line, aligned with the rest of the dialog (VM-427: the Note's card padding indented it).
              <p role="alert" className="text-[13px] text-red">
                {`${plural(p.live_runs, 'run')} still live — stop ${p.live_runs === 1 ? 'it' : 'them'} before deleting.`}
              </p>
            ) : null}
            <label className="flex flex-col gap-1">
              <span>
                Type <b className="font-mono text-tx">{project.slug}</b> to confirm
              </span>
              <input
                data-discard-ok
                aria-label="Project slug"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                className="h-9 w-full rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx max-md:h-11"
              />
            </label>
          </>
        )}
        {refusalStands(del.error, del.submittedAt, plan.dataUpdatedAt) ? (
          <ErrorLine>{errorMessage(del.error)}</ErrorLine>
        ) : null}
      </div>
    </Dialog>
  );
}

/** Projects › Trash: restore or purge now. */
export function TrashList() {
  const qc = useQueryClient();
  const trash = useTrash();
  const [purging, setPurging] = useState<Project | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['projects'] });
  const restore = useMutation({
    mutationFn: (id: string) => api.ops.restoreProject({ params: { id } }),
    onSuccess: refresh,
  });
  const purge = useMutation({
    mutationFn: (id: string) => api.ops.purgeProject({ params: { id } }),
    onSuccess: () => {
      setPurging(null);
      refresh();
    },
  });
  const items = trash.data ?? [];
  if (trash.error) return <QueryLoadError what="the trash" q={trash} />;
  if (trash.isPending) return <Note>Loading…</Note>;
  if (!items.length) {
    return <EmptyState title="The trash is empty">Deleted projects stay here until they are purged.</EmptyState>;
  }
  return (
    <Card>
      <ul className="divide-y divide-bd" aria-label="Trash">
        {items.map((p) => (
          <li key={p.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-semibold text-tx">{p.name}</div>
              <div className="text-[12px] text-tx3">
                deleted {ago(p.deleted_at)} · purge on <span title={fullTime(p.purge_at)}>{fullTime(p.purge_at)}</span>
              </div>
            </div>
            <Button disabled={restore.isPending} onClick={() => restore.mutate(p.id)}>
              Restore
            </Button>
            <Button
              kind="danger"
              onClick={() => {
                openClean(purge);
                setPurging(p);
              }}
            >
              Delete now…
            </Button>
          </li>
        ))}
      </ul>
      {restore.error ? <ErrorLine className="px-4 pb-3 text-[13px]">{errorMessage(restore.error)}</ErrorLine> : null}
      {purging ? (
        <Dialog
          title={`Delete ${purging.name} now?`}
          onClose={() => setPurging(null)}
          actions={
            <>
              <Button onClick={() => setPurging(null)}>Cancel</Button>
              <Button kind="danger" disabled={purge.isPending} onClick={() => purge.mutate(purging.id)}>
                Delete now
              </Button>
            </>
          }
        >
          <p>It is purged at once and cannot be restored afterwards.</p>
          {purge.error ? <ErrorLine className="mt-2">{errorMessage(purge.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
