/**
 * Repos tab (task 339, DESIGN §5 `Repos`): a card per repository of the project — role (workspace / code /
 * reference), remote, default branch → merge target, path, read-only, credential, push rules and mirrors (with
 * "Push now") — plus add / edit / remove dialogs (If-Match) and the project's SSH deploy key (copy, rotate).
 * Credentials, remotes and mirrors are owner-only on the master (tasks 335, 337); this page is the owner's.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DeployKey, GitAccount, GitAccountReissue, Project, Repo, Secret } from '@vibem/shared';
import { Copy, KeyRound, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, EmptyState, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog, INPUT, Segmented } from '../controls.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { useGitProvider, useGitProviders } from '../../ui/git.js';
import {
  integrationBlock,
  mirrorStatus,
  repoBody,
  repoForm,
  repoHosting,
  REPO_ROLE_HINT,
  type RepoForm,
} from './model.js';
import { ReviewsCard } from './Reviews.js';

export const reposKey = (projectId: string) => ['repos', 'list', projectId] as const;
export const deployKeyKey = (projectId: string) => ['repos', 'deploy-key', projectId] as const;
export const gitAccountKey = (projectId: string) => ['repos', 'git-account', projectId] as const;

function useRepos(projectId: string) {
  return useQuery({
    queryKey: reposKey(projectId),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: projectId }, query: { limit: 100 } as never })).items as Repo[],
  });
}

const ROLE_TONE = { workspace: 'ac', code: 'blue', reference: 'tx2' } as const;

const GIT_KIND_LABEL: Record<string, string> = { builtin: 'Built-in git server', gitea: 'Gitea', none: 'No provider' };

/**
 * The git provider of a project (tasks 383, 413): the provider it was created with (`Project.git_provider`), else the
 * default. Reachability is known for the default provider only (others: Settings › Git › Test).
 */
export function useProjectGitProvider(project: Pick<Project, 'git_provider'>) {
  const def = useGitProvider().data;
  const list = useGitProviders().data;
  const entry = list?.find((g) => g.name === project.git_provider);
  if (!def) return undefined;
  if (!entry || entry.is_default) return { ...def, name: entry?.name ?? null, checked: true };
  return {
    kind: entry.kind,
    url: entry.url,
    owner: entry.owner,
    ok: true,
    error: null,
    poll_minutes: def.poll_minutes,
    capabilities: entry.capabilities,
    name: entry.name,
    checked: false,
  };
}

/** Where the project's repos live (task 383): its git provider, URL and owner, reachability. */
function ProviderLine({ project }: { project: Project }) {
  const g = useProjectGitProvider(project);
  if (!g) return null;
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2" aria-label="Git provider">
      <span className="text-tx3">provider</span>
      <span className="font-semibold text-tx">{GIT_KIND_LABEL[g.kind] ?? g.kind}</span>
      {g.name && g.name !== g.kind ? <span className="font-mono text-tx3">{g.name}</span> : null}
      {g.url ? <span className="min-w-0 truncate font-mono">{g.url}</span> : null}
      {g.owner ? <span className="font-mono text-tx3">{`owner ${g.owner}`}</span> : null}
      {g.checked ? (
        <Pill tone={g.ok ? 'green' : 'red'} title={g.error ?? undefined}>
          {g.ok ? 'reachable' : 'unreachable'}
        </Pill>
      ) : null}
      <Link to="/settings?section=git" className="text-blue hover:underline">
        Settings › Git
      </Link>
    </p>
  );
}

/**
 * The project's machine account on its provider (task VM-795): runs get scoped tokens of it at start and lose them at
 * the end (no long-lived project token, task 238). "Re-issue tokens" deletes the account with every token after a
 * suspected leak; the master refuses it while runs are live. Hidden without a provider; one line in regular mode.
 */
function GitAccountLine({ project }: { project: Project }) {
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const q = useQuery({
    queryKey: gitAccountKey(project.id),
    queryFn: () => api.ops.getGitAccount({ params: { id: project.id } }) as Promise<GitAccount>,
  });
  const reissue = useMutation({
    mutationFn: () => api.ops.reissueGitAccount({ params: { id: project.id } }) as Promise<GitAccountReissue>,
    onSuccess: (r) => {
      qc.setQueryData(gitAccountKey(project.id), r.account);
      setConfirm(false);
    },
  });
  const a = q.data;
  if (!a || a.mode === 'none') return null;
  if (a.mode === 'regular') {
    return (
      <p className="text-[12px] text-tx3" aria-label="Machine account">
        No machine account: this provider gives runs no scoped tokens; the node clones and pushes with the provider
        token, which never enters a run container.
      </p>
    );
  }
  const live = a.live_runs;
  const state =
    a.error !== null
      ? { tone: 'red' as const, text: 'unknown', title: a.error }
      : a.exists === false
        ? { tone: 'gray' as const, text: 'not created yet', title: 'The first run creates it' }
        : live > 0
          ? { tone: 'green' as const, text: `tokens of ${live} live run${live === 1 ? '' : 's'}`, title: undefined }
          : {
              tone: 'green' as const,
              text:
                a.tokens === null || a.tokens === 0
                  ? 'no live tokens'
                  : `${a.tokens} token${a.tokens === 1 ? '' : 's'}`,
              title: undefined,
            };
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2"
      aria-label="Machine account"
    >
      <span className="text-tx3">machine account</span>
      <span className="min-w-0 font-mono font-semibold text-tx [overflow-wrap:anywhere]">{a.user}</span>
      <Pill tone={state.tone} title={state.title}>
        {state.text}
      </Pill>
      <span className="text-tx3">per-run tokens, revoked when each run ends</span>
      {a.error !== null ? <span className="w-full min-w-0 text-red [overflow-wrap:anywhere]">{a.error}</span> : null}
      <span className="flex-1" />
      {a.exists !== false ? (
        <Button kind="danger" onClick={() => setConfirm(true)}>
          Re-issue tokens…
        </Button>
      ) : null}
      {confirm ? (
        <Dialog
          title="Re-issue the machine account's tokens?"
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="danger" disabled={reissue.isPending || live > 0} onClick={() => reissue.mutate()}>
                Re-issue
              </Button>
            </>
          }
        >
          <p className="[overflow-wrap:anywhere]">
            {`Deletes ${a.user ?? 'the machine account'} on the git server with every token it holds, for a token that may have leaked. The next run creates the account again with fresh tokens. Open terminals and running scripts of this project lose git access.`}
          </p>
          {live > 0 ? (
            <p className="mt-2 text-red">
              {`${live} run${live === 1 ? ' is' : 's are'} live and hold${live === 1 ? 's' : ''} tokens of this account: stop ${live === 1 ? 'it' : 'them'} or wait for the end first.`}
            </p>
          ) : null}
          {reissue.error ? <p className="mt-2 text-red">{errorMessage(reissue.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

export function ReposPage({ project }: { project: Project }) {
  const q = useRepos(project.id);
  const [editing, setEditing] = useState<{ repo: Repo | null } | null>(null);
  const [removing, setRemoving] = useState<Repo | null>(null);
  // What the remote of the repo just added or changed lacks (task VM-69): shown until dismissed.
  const [warned, setWarned] = useState<Repo | null>(null);
  const qc = useQueryClient();
  const secrets = useSecrets();
  const [deleteSecrets, setDeleteSecrets] = useState(true);
  // Its credentials that were created from pasted values and nothing else uses (task VM-68): offered for deletion.
  const owned = removing ? ownedRepoSecrets(removing, project.slug, secrets.data) : [];
  const del = useMutation({
    mutationFn: (r: Repo) =>
      api.ops.deleteRepo(
        {
          params: { id: project.id, repo: r.id },
          ...(owned.length && deleteSecrets ? { query: { delete_secret: true } } : {}),
        },
        { ifVersion: r.version },
      ),
    onSuccess: () => {
      setRemoving(null);
      void qc.invalidateQueries({ queryKey: ['repos'] });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
    },
  });
  const repos = q.data ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[13px] text-tx2">
          Runs clone these repositories into the session workspace; the node pushes the run branch and the master merges
          it into the merge target.
        </p>
        <Button kind="primary" onClick={() => setEditing({ repo: null })}>
          <Plus size={14} aria-hidden="true" />
          Add repo
        </Button>
      </div>
      <ProviderLine project={project} />
      <GitAccountLine project={project} />
      {q.data ? <ReviewsCard project={project} repos={repos} /> : null}
      {warned ? (
        <div
          role="status"
          className="flex min-w-0 items-start gap-3 rounded-md border border-bd bg-s2 px-4 py-3 text-[13px]"
        >
          <div className="min-w-0 flex-1">
            <p className="font-[600] [overflow-wrap:anywhere]">{`${warned.name} is saved; its remote is not ready yet`}</p>
            <ul className="mt-1 list-disc pl-5 text-tx2">
              {warned.warnings!.map((w) => (
                <li key={w.code} className="[overflow-wrap:anywhere]">
                  {w.message}
                </li>
              ))}
            </ul>
          </div>
          <Button onClick={() => setWarned(null)}>Dismiss</Button>
        </div>
      ) : null}
      {q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : repos.length === 0 ? (
        <EmptyState title="No repositories">
          Add code or reference repos to work on. The workspace repo is created with the project.
        </EmptyState>
      ) : (
        <ul className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
          {repos.map((r) => (
            <li key={r.id} className="min-w-0">
              <RepoCard
                repo={r}
                project={project}
                onEdit={() => setEditing({ repo: r })}
                onRemove={() => {
                  setDeleteSecrets(true);
                  setRemoving(r);
                }}
              />
            </li>
          ))}
        </ul>
      )}
      <DeployKeyCard project={project} usesSsh={repos.some((r) => isSsh(r.remote))} />
      {editing ? (
        <RepoDialog
          project={project}
          repo={editing.repo}
          onClose={(saved) => {
            setEditing(null);
            setWarned(saved?.warnings?.length ? saved : null);
          }}
        />
      ) : null}
      {removing ? (
        <Dialog
          title={`Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <Button onClick={() => setRemoving(null)}>Cancel</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate(removing)}>
                Remove
              </Button>
            </>
          }
        >
          <p>Runs stop cloning it. The remote repository itself is not deleted.</p>
          {owned.length ? (
            <label className="mt-3 flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={deleteSecrets}
                onChange={(e) => setDeleteSecrets(e.target.checked)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {'Also delete '}
                <span className="font-mono">{owned.join(', ')}</span> from the vault (created from pasted credentials;
                nothing else uses {owned.length === 1 ? 'it' : 'them'})
              </span>
            </label>
          ) : null}
          {del.error ? <p className="mt-2 text-red">{errorMessage(del.error)}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/** The repo's credential / mirror credentials auto-created for it that no other user references. */
export function ownedRepoSecrets(repo: Repo, slug: string, secrets: readonly Secret[] | undefined): string[] {
  const id = `${slug}/${repo.name}`;
  const names = [repo.credential, ...repo.mirrors.map((m) => m.credential)].filter((n): n is string => !!n);
  return [...new Set(names)].filter((name) => {
    const meta = secrets?.find((s) => s.name === name);
    if (!meta?.created_for) return false;
    return (meta.used_by ?? []).every(
      (u) => (u.kind === 'repo' && u.id === id) || (u.kind === 'repo_mirror' && u.id.startsWith(`${id}/`)),
    );
  });
}

function isSsh(remote: string): boolean {
  return /^ssh:\/\//i.test(remote) || /^[^/@\s]+@[^:\s]+:/.test(remote);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2 text-[13px]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

const mono = 'font-mono text-[12px]';

/** The project's recent `mirror_push` jobs (task VM-869), followed while one runs. */
function useMirrorJobs(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['mirror-jobs', projectId],
    enabled,
    queryFn: async () =>
      (
        await api.ops.listJobs({
          query: { filter: { kind: { eq: 'mirror_push' }, project_id: { eq: projectId } }, limit: 100 } as never,
        })
      ).items as unknown as Parameters<typeof mirrorStatus>[0],
    refetchInterval: (q) => (q.state.data?.some((j) => j.status === 'queued' || j.status === 'running') ? 3000 : false),
  });
}

function RepoCard({
  repo: r,
  project,
  onEdit,
  onRemove,
}: {
  repo: Repo;
  project: Project;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const provider = useProjectGitProvider(project);
  const hosting = repoHosting(r, provider);
  const qc = useQueryClient();
  const mirrorJobs = useMirrorJobs(project.id, r.mirrors.length > 0);
  const push = useMutation({
    mutationFn: (mirror: string) =>
      api.ops.pushRepoMirror({ params: { id: project.id, repo: r.id, mirror }, body: {} }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['mirror-jobs', project.id] }),
  });
  return (
    <Card className="flex h-full flex-col">
      <CardHeader
        title={
          // A long name wraps and the pills follow it, never cutting it (VM-711).
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 whitespace-normal">
            <span className="min-w-0 [overflow-wrap:anywhere]" title={r.name}>
              {r.name}
            </span>
            <Pill tone={ROLE_TONE[r.role]}>{r.role}</Pill>
            {r.readonly ? <Pill tone="tx3">read-only</Pill> : null}
            <Pill tone={hosting.generic ? 'tx2' : 'teal'} title={hosting.features}>
              {hosting.label}
            </Pill>
          </span>
        }
        right={
          <>
            <Button label={`Edit ${r.name}`} onClick={onEdit}>
              <Pencil size={13} aria-hidden="true" />
            </Button>
            {/* The master refuses to remove the workspace repo (a project has exactly one, task VM-411). */}
            {r.role === 'workspace' ? null : (
              <Button kind="danger" label={`Remove ${r.name}`} onClick={onRemove}>
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            )}
          </>
        }
      />
      <dl className="flex flex-col gap-1.5 px-4 py-3">
        <Field label="Remote">
          {r.remote ? (
            <span className={`${mono} text-tx [overflow-wrap:anywhere]`} title={r.remote}>
              <UrlText url={r.remote} />
            </span>
          ) : (
            <span className="text-tx3">none (local only)</span>
          )}
        </Field>
        <Field label="Branches">
          <span className={mono}>{`${r.default_branch} → ${r.merge_to}`}</span>
        </Field>
        <Field label="Path">
          <span className={mono}>{r.path}</span>
        </Field>
        <Field label="Run branches">
          <span className={mono}>{r.agent_branch_pattern}</span>
        </Field>
        {r.credential ? (
          <Field label="Credential">
            <Pill tone="yellow" mono>
              {r.credential}
            </Pill>
          </Field>
        ) : null}
        {r.push_allow.length || r.push_deny.length ? (
          <Field label="Push">
            <span className={mono}>
              {[
                r.push_allow.length ? `allow ${r.push_allow.join(', ')}` : '',
                r.push_deny.length ? `deny ${r.push_deny.join(', ')}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </Field>
        ) : null}
      </dl>
      {r.role === 'reference' || r.readonly ? null : <IntegrationField repo={r} project={project} />}
      {r.mirrors.length ? (
        <div className="mt-auto border-t border-bd px-4 py-2">
          <p className="mb-1 text-[12px] text-tx3">Mirrors (push-only)</p>
          <ul className="flex flex-col gap-1">
            {r.mirrors.map((m) => {
              const st = mirrorStatus(mirrorJobs.data ?? [], r.id, m.name);
              return (
                <li key={m.name} className="flex min-w-0 flex-col gap-0.5 text-[12px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 font-semibold">{m.name}</span>
                    <span className={`min-w-0 flex-1 truncate text-tx3 ${mono}`} title={m.url}>
                      {m.url}
                    </span>
                    {m.auto ? <Pill tone="teal">auto</Pill> : null}
                    <Button
                      label={`Push ${r.merge_to} to ${m.name}`}
                      disabled={push.isPending}
                      onClick={() => push.mutate(m.name)}
                    >
                      <Upload size={13} aria-hidden="true" />
                    </Button>
                  </div>
                  {/* Last pre-push scan and last push (task VM-869). */}
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-tx3">
                    {st.scan ? (
                      <Link
                        to={`/jobs?job=${st.scan.job_id}`}
                        className={`min-w-0 [overflow-wrap:anywhere] hover:underline ${st.scan.status === 'clean' ? 'text-green' : 'text-red'}`}
                        title="Open the job log of this scan"
                      >
                        {`scan: ${st.scan.text} · ${ago(st.scan.at)}`}
                      </Link>
                    ) : (
                      <span>not scanned yet</span>
                    )}
                    <span className="font-mono">
                      {st.push ? `pushed ${st.push.sha.slice(0, 12)} · ${ago(st.push.at)}` : 'never pushed'}
                    </span>
                    {st.active ? <span className="text-blue">push running…</span> : null}
                  </div>
                </li>
              );
            })}
          </ul>
          {push.data ? <p className="mt-1 text-[12px] text-green">Push queued.</p> : null}
          {push.error ? <p className="mt-1 text-[12px] text-red">{errorMessage(push.error)}</p> : null}
        </div>
      ) : null}
    </Card>
  );
}

const INTEGRATION_LABELS = { direct: 'direct', pull_request: 'pull request' } as const;

/**
 * How the repo's run branches reach the merge target (SPEC §17.13, VM-775, DESIGN `RepoCard` "integration segmented
 * direct/PR") and issue sync. Saved at once (If-Match); disabled with the reason when the provider or the remote
 * cannot do pull requests — a repo already set keeps a way back to `direct` / sync off.
 */
function IntegrationField({ repo: r, project }: { repo: Repo; project: Project }) {
  const qc = useQueryClient();
  const block = integrationBlock(r, useProjectGitProvider(project));
  const save = useMutation({
    mutationFn: (body: { integration?: Repo['integration']; issue_sync?: boolean }) =>
      api.ops.updateRepo({ params: { id: project.id, repo: r.id }, body: body as never }, { ifVersion: r.version }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['repos'] }),
  });
  const error =
    save.error instanceof ApiError && save.error.code === 'version_conflict'
      ? 'The repo changed meanwhile — reload the page.'
      : save.error
        ? errorMessage(save.error)
        : null;
  const pr = r.integration === 'pull_request';
  return (
    <div className="flex flex-col gap-2 border-t border-bd px-4 py-3" data-testid="repo-integration">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="w-[110px] shrink-0 text-[13px] text-tx3">Integration</span>
        <Segmented
          label={`Integration of ${r.name}`}
          value={r.integration}
          options={['direct', 'pull_request'] as const}
          labels={INTEGRATION_LABELS}
          disabled={save.isPending || (block !== null && !pr)}
          onChange={(v) => save.mutate({ integration: v })}
        />
      </div>
      <label className="flex min-w-0 items-start gap-2 text-[13px] sm:pl-[122px]">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={r.issue_sync}
          disabled={save.isPending || (block !== null && !r.issue_sync)}
          onChange={(e) => save.mutate({ issue_sync: e.target.checked })}
        />
        <span className="min-w-0">
          Sync issues ⇄ tasks
          <span className="block text-[11px] text-tx3">New issues become tasks; finished tasks close their issue.</span>
        </span>
      </label>
      <p className="text-[12px] text-tx3 sm:pl-[122px]">
        {block
          ? block
          : pr
            ? `Runs open a pull request into ${r.merge_to}; you review and merge it on the provider.`
            : `Runs merge into ${r.merge_to} after the run.`}
      </p>
      {error ? <p className="text-[12px] text-red sm:pl-[122px]">{error}</p> : null}
    </div>
  );
}

// Same enabled look as the other dialog inputs (task 349/355, VM-426: the shared INPUT).
const input = INPUT;

/**
 * A field with its label and hint. `group` renders a plain block for controls that carry their own accessible name
 * (radio groups): wrapped in a `<label>`, every radio would be named "Role Role <hint> workspace" (task 342).
 */
function Labeled({
  label,
  hint,
  group = false,
  children,
}: {
  label: string;
  hint?: string;
  group?: boolean;
  children: ReactNode;
}) {
  const Tag = group ? 'div' : 'label';
  return (
    <Tag className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] text-tx3">{label}</span>
      {children}
      {hint ? <span className="text-[11px] text-tx3">{hint}</span> : null}
    </Tag>
  );
}

/**
 * Roles the Add dialog offers: the workspace repo only comes from project creation (exactly one per project; the
 * server refuses adding another), so it is never offered here (task 346).
 */
export const ADDABLE_ROLES = ['code', 'reference'] as const;

function RepoDialog({
  project,
  repo,
  onClose,
}: {
  project: Project;
  repo: Repo | null;
  onClose: (saved?: Repo) => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<RepoForm>(repoForm(repo));
  const set = <K extends keyof RepoForm>(k: K, v: RepoForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const body = repoBody(form, repo);
  const save = useMutation({
    mutationFn: () =>
      repo
        ? api.ops.updateRepo(
            { params: { id: project.id, repo: repo.id }, body: body as never },
            { ifVersion: repo.version },
          )
        : api.ops.createRepo({ params: { id: project.id }, body: body as never }),
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: ['repos'] });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY }); // a pasted credential created or rotated a secret
      onClose(saved as Repo);
    },
  });
  const ssh = isSsh(form.remote);
  const error =
    save.error instanceof ApiError && save.error.code === 'version_conflict'
      ? 'The repo changed meanwhile — close and open it again.'
      : save.error
        ? errorMessage(save.error)
        : null;
  return (
    <Dialog
      title={repo ? `Edit ${repo.name}` : 'Add a repository'}
      onClose={() => onClose()}
      actions={
        <>
          <Button onClick={() => onClose()}>Cancel</Button>
          <Button
            kind="primary"
            disabled={!form.name.trim() || save.isPending || (repo !== null && Object.keys(body).length === 0)}
            onClick={() => save.mutate()}
          >
            {repo ? 'Save' : 'Add'}
          </Button>
        </>
      }
    >
      {/* The Dialog body scrolls within the screen height (VM-711): no cap of its own that slices the form early. */}
      <div className="flex flex-col gap-3">
        {repo ? null : (
          <>
            <Labeled label="Name">
              <input
                aria-label="Repo name"
                autoComplete="off"
                value={form.name}
                onChange={(e) => set('name', e.target.value)}
                className={input}
              />
            </Labeled>
            <Labeled label="Role" hint={REPO_ROLE_HINT[form.role]} group>
              <Segmented label="Role" value={form.role} options={ADDABLE_ROLES} onChange={(v) => set('role', v)} />
            </Labeled>
          </>
        )}
        <Labeled
          label="Remote"
          hint="Empty = a repo hosted by the git provider. http(s) or ssh URL, or gitea:owner/repo."
        >
          <input
            aria-label="Remote"
            autoComplete="off"
            value={form.remote}
            onChange={(e) => set('remote', e.target.value)}
            placeholder="e.g. https://github.com/me/app.git"
            className={`${input} font-mono`}
          />
        </Labeled>
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={form.readonly} onChange={(e) => set('readonly', e.target.checked)} />
          Read-only (runs never push it)
        </label>
        <div className="grid grid-cols-2 gap-3">
          <Labeled label="Default branch">
            <input
              aria-label="Default branch"
              autoComplete="off"
              value={form.default_branch}
              onChange={(e) => set('default_branch', e.target.value)}
              placeholder="default: main"
              className={`${input} font-mono`}
            />
          </Labeled>
          <Labeled label="Merge target">
            <input
              aria-label="Merge target"
              autoComplete="off"
              value={form.merge_to}
              onChange={(e) => set('merge_to', e.target.value)}
              placeholder={`default: ${form.default_branch.trim() || 'main'}`}
              className={`${input} font-mono`}
            />
          </Labeled>
        </div>
        <Labeled label="Path in the workspace">
          <input
            aria-label="Path"
            value={form.path}
            onChange={(e) => set('path', e.target.value)}
            placeholder={`default: ${form.name || 'the repo name'}` /* the master defaults the path to the name */}
            className={`${input} font-mono`}
          />
        </Labeled>
        {ssh ? (
          <Note>SSH remotes use the project deploy key below, not a credential.</Note>
        ) : (
          <div className="flex min-w-0 flex-col gap-1">
            <SecretField
              label="Credential"
              current={form.credential || null}
              value={form.credentialValue ? { value: form.credentialValue } : null}
              placeholder="Paste user:password or a token"
              hint="For generic http(s) remotes: user:password or a token. Only the node uses it."
              onChange={(v) => {
                if (v === null) set('credentialValue', '');
                else if (typeof v === 'string') setForm((f) => ({ ...f, credential: v, credentialValue: '' }));
                else if ('secret' in v) setForm((f) => ({ ...f, credential: v.secret, credentialValue: '' }));
                else set('credentialValue', v.value);
              }}
            />
            {form.credential ? (
              <span>
                <Button onClick={() => setForm((f) => ({ ...f, credential: '', credentialValue: '' }))}>
                  Remove credential
                </Button>
              </span>
            ) : null}
          </div>
        )}
        {error ? <p className="text-red">{error}</p> : null}
      </div>
    </Dialog>
  );
}

function DeployKeyCard({ project, usesSsh }: { project: Project; usesSsh: boolean }) {
  const qc = useQueryClient();
  const [show, setShow] = useState(usesSsh);
  const [rotating, setRotating] = useState(false);
  const [copied, copy, resetCopied] = useCopied();
  const key = useQuery({
    queryKey: deployKeyKey(project.id),
    queryFn: () => api.ops.getDeployKey({ params: { id: project.id } }) as Promise<DeployKey>,
    enabled: show,
  });
  const rotate = useMutation({
    mutationFn: () => api.ops.rotateDeployKey({ params: { id: project.id } }) as Promise<DeployKey>,
    onSuccess: (k) => {
      qc.setQueryData(deployKeyKey(project.id), k);
      setRotating(false);
      resetCopied();
    },
  });
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <KeyRound size={14} aria-hidden="true" />
            SSH deploy key
          </span>
        }
      />
      <div className="flex flex-col gap-2 px-4 py-3">
        {!show ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 text-[13px] text-tx2">
              For ssh remotes: add this project&apos;s public key to the remote (write access for pushes).
            </p>
            <Button onClick={() => setShow(true)}>Show key</Button>
          </div>
        ) : key.error ? (
          <p className="text-[13px] text-red">{errorMessage(key.error)}</p>
        ) : !key.data ? (
          <p className="text-[13px] text-tx3">Loading…</p>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2">
              <input
                id="deploy-public-key"
                aria-label="Public key"
                readOnly
                value={key.data.public_key}
                onFocus={(e) => e.currentTarget.select()}
                className={`${input} font-mono text-[12px]`}
              />
              <Button label="Copy public key" onClick={() => copy(key.data.public_key, 'deploy-public-key')}>
                <Copy size={14} aria-hidden="true" />
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
            <p className="flex flex-wrap items-center gap-2 text-[12px] text-tx3">
              <span className={`${mono} min-w-0 [overflow-wrap:anywhere]`}>{key.data.fingerprint}</span>
              <span>{`created ${ago(key.data.created_at)}`}</span>
              <span className="flex-1" />
              <Button kind="danger" onClick={() => setRotating(true)}>
                Rotate…
              </Button>
            </p>
          </>
        )}
      </div>
      {rotating ? (
        <Dialog
          title="Rotate the deploy key?"
          onClose={() => setRotating(false)}
          actions={
            <>
              <Button onClick={() => setRotating(false)}>Cancel</Button>
              <Button kind="danger" disabled={rotate.isPending} onClick={() => rotate.mutate()}>
                Rotate
              </Button>
            </>
          }
        >
          <p>The old key stops working at once; runs on ssh remotes fail until you add the new public key.</p>
          {rotate.error ? <p className="mt-2 text-red">{errorMessage(rotate.error)}</p> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** A URL that breaks after its `/` (VM-711), not inside a host or a name; a segment longer than the line still wraps. */
export function UrlText({ url }: { url: string }) {
  const parts = url.split(/(?<=\/)/);
  // Each segment moves to the next line whole when it fits there (hyphens inside a name are no break points then).
  return parts.map((p, i) => (
    <span key={i} className="inline-block max-w-full">
      {p}
    </span>
  ));
}
