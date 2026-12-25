/**
 * A repo's push-only mirrors on the Repos page (task 335, VM-869, VM-870): name, URL, credential, the `auto` switch,
 * the last scan and the last push per mirror, plus add / edit / remove dialogs and "Push now" with a branch choice.
 * Every edit sends the repo's whole mirror list (`PATCH …/repos/:repo` with If-Match): the other mirrors go back as
 * they are, credentials by vault name. Mirrors are owner-only on the master; everybody else sees them read-only.
 * When the project's gates hold `push_public`, a note says auto pushes still ask for approval.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Repo, RepoMirror } from '@vibem/shared';
import { Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { SecretField } from '../../ui/SecretField.js';
import { ExpertOnly } from '../../ui/simple.js';
import { Button, ConfirmDialog, Dialog, INPUT, Toggle } from '../controls.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import { useProjectConfig } from '../settings/ProjectSettings.js';
import {
  credentialOf,
  hasCredential,
  jobWaits,
  mirrorForm,
  mirrorFormError,
  mirrorsBody,
  mirrorStatus,
  pushLine,
  type MirrorDivergence,
  type MirrorForm,
  type MirrorStatus,
} from './model.js';

const mono = 'font-mono text-[12px]';
const commits = (n: number) => `${n} ${n === 1 ? 'commit' : 'commits'}`;

type MirrorJobs = Parameters<typeof mirrorStatus>[0];

/**
 * The newest `mirror_push` jobs of each mirror of a repo (task VM-869), followed while one runs. Asked per mirror: among
 * the newest of the whole project a mirror pushed long ago has none and read "never pushed" (VM-2696).
 */
function useMirrorJobs(projectId: string, repo: Repo) {
  const names = repo.mirrors.map((m) => m.name);
  return useQuery({
    queryKey: ['mirror-jobs', projectId, repo.id, ...names],
    enabled: names.length > 0,
    queryFn: async (): Promise<MirrorJobs> => {
      const lists = await Promise.all(
        names.map((mirror) =>
          api.ops.listJobs({
            query: { project: projectId, kind: 'mirror_push', repo: repo.id, mirror, limit: 100 } as never,
          }),
        ),
      );
      return lists.flatMap((l) => l.items as unknown as MirrorJobs);
    },
    refetchInterval: (q) => (q.state.data?.some((j) => j.status === 'queued' || j.status === 'running') ? 3000 : false),
  });
}

/** Writes the repo's mirror list (one mirror added, changed or removed) with If-Match. */
function useSaveMirrors(project: Project, repo: Repo) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mirrors: Record<string, unknown>[]) =>
      api.ops.updateRepo(
        { params: { id: project.id, repo: repo.id }, body: { mirrors } as never },
        { ifVersion: repo.version },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SECRETS_KEY }); // a pasted credential created or rotated a secret
      // Awaited: the next change needs the new version.
      return qc.invalidateQueries({ queryKey: ['repos'] });
    },
  });
}

function saveError(err: unknown): string | null {
  if (!err) return null;
  if (err instanceof ApiError && err.code === 'version_conflict') return 'The repo changed meanwhile — try again.';
  return errorMessage(err);
}

export function MirrorsSection({ repo: r, project, owner }: { repo: Repo; project: Project; owner: boolean }) {
  const jobs = useMirrorJobs(project.id, r);
  const config = useProjectConfig(project.id);
  const gates = (config.data?.effective?.['gates'] as string[] | undefined) ?? [];
  const gated = gates.includes('push_public');
  const save = useSaveMirrors(project, r);
  const [editing, setEditing] = useState<{ mirror: RepoMirror | null } | null>(null);
  const [removing, setRemoving] = useState<RepoMirror | null>(null);
  const [pushing, setPushing] = useState<RepoMirror | null>(null);
  // The divergence as it was shown: a newer one does not slip under an open question (VM-2831).
  const [resetting, setResetting] = useState<{ mirror: RepoMirror; diverged: MirrorDivergence } | null>(null);
  // Said until that push has ended; then the mirror's own line has the result (VM-2644).
  const [queued, setQueued] = useState<{ jobId: string; text: string } | null>(null);
  if (!owner && r.mirrors.length === 0) return null;
  // Only auto pushes to public mirrors wait for the push_public approval (VM-1365).
  const autoOn = r.mirrors.some((m) => m.auto && m.public !== false);
  return (
    <section aria-label={`Mirrors of ${r.name}`} className="mt-auto border-t border-bd px-4 py-2">
      <div className="mb-1 flex min-w-0 items-center gap-2">
        <p className="min-w-0 flex-1 text-[12px] text-tx3">Mirrors (push-only)</p>
        {owner ? (
          <Button label={`Add a mirror to ${r.name}`} onClick={() => setEditing({ mirror: null })}>
            <Plus size={13} aria-hidden="true" />
            Mirror
          </Button>
        ) : null}
      </div>
      {r.mirrors.length === 0 ? (
        <p className="text-[12px] text-tx3">
          {`None. A mirror gets ${r.merge_to} pushed to another remote (e.g. a public GitHub repo), on request or after every merge.`}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-bd">
          {r.mirrors.map((m) => (
            <MirrorRow
              key={m.name}
              mirror={m}
              repo={r}
              owner={owner}
              status={mirrorStatus(jobs.data ?? [], r.id, m.name)}
              saving={save.isPending}
              onAuto={(auto) => save.mutate(mirrorsBody(r.mirrors, m.name, { ...mirrorForm(m), auto }))}
              onPush={() => setPushing(m)}
              onEdit={() => setEditing({ mirror: m })}
              onRemove={() => setRemoving(m)}
              onReset={(diverged) => setResetting({ mirror: m, diverged })}
            />
          ))}
        </ul>
      )}
      {gated && (autoOn || owner) ? (
        <p className="mt-1.5 text-[12px] text-tx2" data-testid="mirror-gate-note">
          {
            'push_public is a gated action in this project: auto pushes to public mirrors still ask for your approval in the inbox. '
          }
          <Link
            to={`/projects/${project.slug}/settings?setting=gates`}
            className="text-blue hover:underline"
            title="Project settings › Gated actions"
          >
            Gates setting
          </Link>
        </p>
      ) : null}
      {queued && jobWaits(jobs.data ?? [], queued.jobId) ? (
        <p className="mt-1 text-[12px] text-green">{queued.text}</p>
      ) : null}
      {save.error && !editing && !removing ? (
        <ErrorLine className="mt-1 text-[12px]">{saveError(save.error)}</ErrorLine>
      ) : null}
      {editing ? (
        <MirrorDialog
          project={project}
          repo={r}
          mirror={editing.mirror}
          gated={gated}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {removing ? (
        <RemoveMirrorDialog project={project} repo={r} mirror={removing} onClose={() => setRemoving(null)} />
      ) : null}
      {pushing ? (
        <PushDialog
          project={project}
          repo={r}
          mirror={pushing}
          onClose={(done) => {
            setPushing(null);
            if (done) setQueued({ jobId: done.jobId, text: `Push of ${done.branch} to ${pushing.name} queued.` });
          }}
        />
      ) : null}
      {resetting ? (
        <ResetMirrorDialog
          project={project}
          repo={r}
          mirror={resetting.mirror}
          diverged={resetting.diverged}
          onClose={(jobId) => {
            setResetting(null);
            if (jobId)
              setQueued({ jobId, text: `Reset of ${resetting.diverged.branch} on ${resetting.mirror.name} queued.` });
          }}
        />
      ) : null}
    </section>
  );
}

const RESULT_TONE = {
  pushed: 'text-green',
  blocked: 'text-red',
  failed: 'text-red',
  'awaiting approval': 'text-yellow',
  cancelled: 'text-tx3',
} as const;

function MirrorRow({
  mirror: m,
  repo: r,
  owner,
  status: st,
  saving,
  onAuto,
  onPush,
  onEdit,
  onRemove,
  onReset,
}: {
  mirror: RepoMirror;
  repo: Repo;
  owner: boolean;
  status: MirrorStatus;
  saving: boolean;
  onAuto: (auto: boolean) => void;
  onPush: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onReset: (diverged: MirrorDivergence) => void;
}) {
  const line = pushLine(st);
  return (
    <li className="flex min-w-0 flex-col gap-1 py-1.5 text-[12px]" data-mirror={m.name}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{m.name}</span>
        <span className={`min-w-0 flex-1 basis-40 truncate text-tx3 ${mono}`} title={m.url}>
          {m.url}
        </span>
        {owner ? (
          <span className="flex shrink-0 items-center gap-1">
            <Button label={`Push now to ${m.name}`} title="Push now" square onClick={onPush}>
              <Upload size={13} aria-hidden="true" />
            </Button>
            <Button label={`Edit mirror ${m.name}`} title="Edit" square onClick={onEdit}>
              <Pencil size={13} aria-hidden="true" />
            </Button>
            <Button kind="danger" label={`Remove mirror ${m.name}`} title="Remove" square onClick={onRemove}>
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {owner ? (
          <label className="flex items-center gap-1.5 text-tx2" title={`Push ${r.merge_to} after every merge`}>
            <Toggle on={m.auto} label={`Auto push to ${m.name}`} saving={saving} onChange={onAuto} />
            <span>{m.auto ? `auto after merges into ${r.merge_to}` : 'manual pushes only'}</span>
          </label>
        ) : m.auto ? (
          <Pill tone="teal">auto</Pill>
        ) : (
          <Pill tone="tx3">manual</Pill>
        )}
        {m.public === false ? (
          <Pill tone="tx3" title="Private mirror: auto pushes skip the push_public gate (still scanned)">
            private
          </Pill>
        ) : null}
        {m.force ? (
          <Pill tone="tx3" title="One-way mirror: a diverged branch is overwritten, the dropped commits logged">
            one-way
          </Pill>
        ) : null}
        {m.credential ? (
          <Pill tone="yellow" mono wrap title="Vault secret with the mirror's credential">
            {m.credential}
          </Pill>
        ) : (
          <span className="text-tx3">anonymous</span>
        )}
      </div>
      {/* Last pre-push scan and last push (tasks VM-869, VM-870). */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-tx3">
        {st.scan ? (
          <Link
            to={`/activity/jobs?job=${st.scan.job_id}`}
            className={`min-w-0 [overflow-wrap:anywhere] hover:underline ${st.scan.status === 'clean' ? 'text-green' : 'text-red'}`}
            title="Open the job log of this scan"
          >
            {`scan: ${st.scan.text} · ${ago(st.scan.at)}`}
          </Link>
        ) : (
          <span>not scanned yet</span>
        )}
        {line === 'never' ? (
          <span className="font-mono">never pushed</span>
        ) : line ? (
          <span className="font-mono">{`pushed ${line.sha.slice(0, 12)} · ${ago(line.at)}`}</span>
        ) : null}
        {st.last && st.last.result !== 'pushed' ? (
          <Link
            to={`/activity/jobs?job=${st.last.job_id}`}
            className={`min-w-0 [overflow-wrap:anywhere] hover:underline ${RESULT_TONE[st.last.result]}`}
            title={st.last.error ?? 'Open the job log of the last push'}
          >
            {`last push: ${st.last.result} · ${ago(st.last.at)}`}
          </Link>
        ) : null}
        {st.active ? <span className="text-blue">push running…</span> : null}
      </div>
      {st.last?.error ? (
        <p className="line-clamp-2 min-w-0 text-[11px] text-red [overflow-wrap:anywhere]">{st.last.error}</p>
      ) : null}
      {st.diverged.length > 0 ? (
        <ExpertOnly>
          {st.diverged.map((d) => (
            <div key={d.branch} className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 text-tx2 [overflow-wrap:anywhere]">
                {`${d.branch} has diverged: ${commits(d.dropped_count)} only on the mirror.`}
              </span>
              {owner ? (
                <Button kind="danger" label={`Reset the mirror ${m.name}, ${d.branch}…`} onClick={() => onReset(d)}>
                  Reset the mirror…
                </Button>
              ) : (
                <span className="text-tx3">Only the owner resets a mirror.</span>
              )}
            </div>
          ))}
        </ExpertOnly>
      ) : null}
    </li>
  );
}

function MirrorDialog({
  project,
  repo: r,
  mirror,
  gated,
  onClose,
}: {
  project: Project;
  repo: Repo;
  mirror: RepoMirror | null;
  gated: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<MirrorForm>(mirrorForm(mirror));
  const set = <K extends keyof MirrorForm>(k: K, v: MirrorForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const save = useSaveMirrors(project, r);
  const invalid = mirrorFormError(form, r.mirrors, mirror?.name ?? null);
  const unchanged =
    mirror !== null &&
    form.name.trim() === mirror.name &&
    form.url.trim() === mirror.url &&
    credentialOf(form) === mirror.credential &&
    form.auto === mirror.auto &&
    form.public === (mirror.public !== false) &&
    form.force === (mirror.force === true);
  const id = useId();
  return (
    <Dialog
      size="form"
      title={mirror ? `Edit mirror ${mirror.name}` : `Add a mirror to ${r.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={!!invalid || unchanged || save.isPending}
            onClick={() =>
              save.mutate(mirrorsBody(r.mirrors, mirror?.name ?? null, form), { onSuccess: () => onClose() })
            }
          >
            {mirror ? 'Save' : 'Add'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input
            aria-label="Mirror name"
            autoComplete="off"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
            placeholder="e.g. github"
            className={INPUT}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx3">URL</span>
          <input
            aria-label="Mirror URL"
            autoComplete="off"
            value={form.url}
            onChange={(e) => set('url', e.target.value)}
            placeholder="https://github.com/me/app.git"
            className={`${INPUT} font-mono`}
          />
          <span className="text-[11px] text-tx3">http(s) only; the credential goes below, never into the URL.</span>
        </label>
        <div className="flex min-w-0 flex-col gap-1">
          <SecretField
            label="Credential"
            current={form.credential || null}
            value={form.credentialInput}
            placeholder="Paste a token or user:password"
            hint="A token with push access to the mirror (e.g. a fine-grained GitHub token). Only the master uses it."
            onChange={(v) => set('credentialInput', v)}
          />
          {hasCredential(form) ? (
            <span>
              <Button onClick={() => setForm((f) => ({ ...f, credential: '', credentialInput: null }))}>
                Push anonymously
              </Button>
            </span>
          ) : null}
        </div>
        <div className="flex items-start gap-2 text-[13px]">
          <Toggle on={form.auto} label="Auto push after merges" onChange={(v) => set('auto', v)} />
          <span id={id} className="min-w-0 pt-1.5">
            {`Auto: push ${r.merge_to} after every merge into it.`}
            {gated && form.public ? ' push_public is gated here, so each auto push asks for your approval first.' : ''}
          </span>
        </div>
        <div className="flex items-start gap-2 text-[13px]">
          <Toggle on={form.public} label="Public mirror" onChange={(v) => set('public', v)} />
          <span className="min-w-0 pt-1.5">
            {form.public
              ? 'Public: anyone may read it, so auto pushes go through the push_public gate.'
              : 'Private backup: auto pushes skip the push_public gate. The pre-push scan still runs.'}
          </span>
        </div>
        <div className="flex items-start gap-2 text-[13px]">
          <Toggle on={form.force} label="One-way mirror" onChange={(v) => set('force', v)} />
          <span className="min-w-0 pt-1.5">
            {form.force
              ? 'One-way: commits pushed to the mirror directly are overwritten; the dropped commits go to Activity.'
              : 'A mirror branch that diverged fails the push and asks you before it is reset.'}
          </span>
        </div>
        {invalid && (form.name || form.url) ? <p className="text-[12px] text-tx3">{invalid}</p> : null}
        {save.error ? <ErrorLine>{saveError(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

function RemoveMirrorDialog({
  project,
  repo: r,
  mirror,
  onClose,
}: {
  project: Project;
  repo: Repo;
  mirror: RepoMirror;
  onClose: () => void;
}) {
  const save = useSaveMirrors(project, r);
  return (
    <Dialog
      title={`Remove mirror ${mirror.name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="danger"
            disabled={save.isPending}
            onClick={() => save.mutate(mirrorsBody(r.mirrors, mirror.name, null), { onSuccess: () => onClose() })}
          >
            Remove
          </Button>
        </>
      }
    >
      <p className="[overflow-wrap:anywhere]">
        {`VibeMachine stops pushing ${r.name} to ${mirror.url}. The remote repository and the vault secret are kept.`}
      </p>
      {save.error ? <ErrorLine className="mt-2">{saveError(save.error)}</ErrorLine> : null}
    </Dialog>
  );
}

/** What Push now does: a one-way mirror (`force`) loses the commits only it has (VM-2689). */
export function pushMirrorText(mirror: Pick<RepoMirror, 'url' | 'force'>, branch: string): string {
  const b = branch || 'the branch';
  const push = `A job scans the new commits for secrets, then pushes ${b} to ${mirror.url}`;
  return mirror.force
    ? `${push}. This is a one-way mirror: commits that exist only on the mirror's ${branch || 'branch'} are overwritten; the dropped commits go to Activity.`
    : `${push} without force.`;
}

function PushDialog({
  project,
  repo: r,
  mirror,
  onClose,
}: {
  project: Project;
  repo: Repo;
  mirror: RepoMirror;
  onClose: (queued?: { jobId: string; branch: string }) => void;
}) {
  const qc = useQueryClient();
  const [branch, setBranch] = useState(r.merge_to);
  const listId = useId();
  const push = useMutation({
    mutationFn: (b: string) =>
      api.ops.pushRepoMirror({ params: { id: project.id, repo: r.id, mirror: mirror.name }, body: { branch: b } }),
    onSuccess: (res, b) => {
      void qc.invalidateQueries({ queryKey: ['mirror-jobs', project.id] });
      onClose({ jobId: res.job_id, branch: b });
    },
  });
  const b = branch.trim();
  return (
    <Dialog
      title={`Push to ${mirror.name}`}
      onClose={() => onClose()}
      actions={
        <>
          <Button onClick={() => onClose()}>Cancel</Button>
          <Button kind="primary" disabled={!b || push.isPending} onClick={() => push.mutate(b)}>
            <Upload size={13} aria-hidden="true" />
            Push now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx3">Branch</span>
          <input
            aria-label="Branch to push"
            autoComplete="off"
            list={listId}
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            className={`${INPUT} font-mono`}
          />
          <datalist id={listId}>
            {[...new Set([r.merge_to, r.default_branch])].map((x) => (
              <option key={x} value={x} />
            ))}
          </datalist>
        </label>
        <p className="[overflow-wrap:anywhere]">{pushMirrorText(mirror, b)}</p>
        {push.error ? <ErrorLine>{errorMessage(push.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

/**
 * The question before a diverged mirror branch is overwritten (VM-2831): both heads and the commits that are lost. It
 * sends the mirror head shown here (`reset_from`), so the master refuses when somebody pushed to the mirror since.
 */
export function ResetMirrorDialog({
  project,
  repo: r,
  mirror,
  diverged: d,
  onClose,
  initialError = null,
}: {
  project: Pick<Project, 'id'>;
  repo: Pick<Repo, 'id' | 'name'>;
  mirror: Pick<RepoMirror, 'name' | 'url'>;
  diverged: MirrorDivergence;
  /** With the id of the queued push. */
  onClose: (jobId?: string) => void;
  /** For tests: a failed request. */
  initialError?: unknown;
}) {
  const qc = useQueryClient();
  const reset = useMutation({
    mutationFn: () =>
      api.ops.pushRepoMirror({
        params: { id: project.id, repo: r.id, mirror: mirror.name },
        body: { branch: d.branch, reset_from: d.mirror_sha },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ['mirror-jobs', project.id] });
      onClose(res.job_id);
    },
  });
  const more = d.dropped_count - d.dropped.length;
  const head = (label: string, sha: string) => (
    <div className="flex min-w-0 flex-wrap gap-x-2">
      <dt className="w-[130px] shrink-0 text-tx3">{label}</dt>
      <dd className={`min-w-0 text-tx ${mono}`} title={sha}>
        {sha.slice(0, 12)}
      </dd>
    </div>
  );
  return (
    <ConfirmDialog
      title={`Reset ${d.branch} on ${mirror.name}?`}
      action={`Reset and lose ${commits(d.dropped_count)}`}
      pending={reset.isPending}
      error={reset.error ?? initialError}
      onConfirm={() => reset.mutate()}
      onClose={() => onClose()}
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p>{`VibeMachine overwrites ${d.branch} on ${mirror.url} with ${d.branch} of ${r.name}.`}</p>
        <dl className="flex flex-col gap-1 text-[12px]">
          {head('On the mirror', d.mirror_sha)}
          {head(`${r.name}, last push`, d.sha)}
        </dl>
        <div>
          <p className="font-semibold text-tx">{`Lost from the mirror: ${commits(d.dropped_count)}`}</p>
          <ul aria-label="Commits that are lost" className="mt-1 flex flex-col divide-y divide-bd text-[12px]">
            {d.dropped.map((c) => (
              <li key={c.sha} className="flex min-w-0 flex-col py-1.5">
                <span className="text-tx">{c.subject || '(no message)'}</span>
                <span className="text-tx3">
                  <span className="font-mono">{c.sha.slice(0, 12)}</span>
                  {` · ${c.author || 'unknown author'} · ${c.date.slice(0, 10)}`}
                </span>
              </li>
            ))}
          </ul>
          {more > 0 ? <p className="mt-1 text-[12px] text-tx3">{`… and ${commits(more)} more.`}</p> : null}
          <Link to={`/activity/jobs?job=${d.job_id}`} className="text-[12px] text-blue hover:underline">
            Job log of the failed push
          </Link>
        </div>
        <p className="text-[12px] text-tx3">
          To keep them, push them to the source first. If somebody pushes to the mirror before the reset, it stops and
          the new commits show here.
        </p>
      </div>
    </ConfirmDialog>
  );
}
