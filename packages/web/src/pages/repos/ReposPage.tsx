/**
 * Repos tab (task 339, DESIGN §5 `Repos`): a card per repository of the project — role (workspace / code /
 * reference), remote, default branch → merge target, path, read-only, credential, push rules and mirrors (managed
 * in `Mirrors.tsx`, VM-870) — plus add / edit / remove dialogs (If-Match) and the project's SSH deploy key (copy, rotate).
 * Credentials, remotes and mirrors are owner-only on the master (tasks 335, 337); this page is the owner's.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  repoSshKeyName,
  type DeployKey,
  type GitAccount,
  type GitAccountReissue,
  type GitWebhookInstallResult,
  type Project,
  type ProjectIntegrations,
  type Repo,
  type Secret,
  type SecretInput,
} from '@vibem/shared';
import { isSshRemoteUrl } from '@vibem/shared/light';
import { ChevronDown, ChevronRight, Copy, KeyRound, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage, ApiError, errorField } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago } from '../../ui/format.js';
import { ErrorLine, Pill, Card, CardHeader, EmptyState, Note, QueryLoadError } from '../../ui/kit.js';
import { Button, Dialog, INPUT, Segmented } from '../controls.js';
import { SECRETS_KEY } from '../settings/GlobalSettings.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { SshKeyField } from '../../ui/SshKeyField.js';
import { repoNameFromUrl } from '../FirstProjectFields.js';
import { RepoAccess } from './RepoAccess.js';
import { PROVIDER_KIND, useGitProvider, useGitProviders } from '../../ui/git.js';
import {
  DEFAULT_RUN_BRANCH,
  hasCredential,
  integrationBlock,
  issueSyncBlock,
  pushRuleProblems,
  remoteHint,
  remoteProblem,
  repoBody,
  repoDefaults,
  repoForm,
  repoHosting,
  choosesHost,
  gitHosts,
  REPO_ROLE_HINT,
  WEBHOOK_KINDS,
  WEBHOOK_PING_WAIT_S,
  webhookPingText,
  type PushRuleField,
  type RepoForm,
  withRemote,
} from './model.js';
import { CiSection } from './Ci.js';
import { ReviewsCard } from './Reviews.js';
import { BlockingRuleNote, BranchRules } from './BranchRules.js';
import { projectRolesKey, providerLabel } from '../integrations/model.js';
import { MoveProvider } from './MoveProvider.js';
import { MirrorsSection } from './Mirrors.js';
import { PushRules } from './PushRules.js';
import { ExpertOnly } from '../../ui/simple.js';
import { useMe } from '../../auth/AuthGate.js';
import { reposKey } from './queryKeys.js';
import { useIntegrations } from '../integrations/query.js';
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
 * default. Reachability is known for the default provider only (others: Integrations › Git › Test).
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

/**
 * The git provider of one repo (VM-3117): its own host, else the project's. A host only integrations know (Forgejo,
 * Bitbucket) opens pull requests like the others. undefined = loading, null = the host is gone or off.
 */
function useRepoGitProvider(project: Project, r: Pick<Repo, 'host'>) {
  const own = useProjectGitProvider(project);
  const entry = useGitProviders().data?.find((g) => g.name === r.host);
  const integrations = useIntegrations().data;
  const row = integrations?.find((i) => i.name === r.host && i.enabled && !i.migrated_from);
  if (!r.host) return own;
  const poll_minutes = own?.poll_minutes ?? 0;
  if (entry) return { kind: entry.kind, url: entry.url, poll_minutes, capabilities: entry.capabilities };
  if (!row) return integrations ? null : undefined;
  return { kind: row.provider, url: row.url, poll_minutes, capabilities: { pull_requests: true } };
}

/** Where the project's repos live (task 383): its git provider, URL and owner, reachability. */
function ProviderLine({ project }: { project: Project }) {
  const g = useProjectGitProvider(project);
  if (!g) return null;
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2"
      aria-label="Git provider"
      role="group"
    >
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
      <Link to="/integrations/git" className="text-blue hover:underline">
        Integrations › Git
      </Link>
      <ExpertOnly>
        <MoveProvider project={project} />
      </ExpertOnly>
    </div>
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
        <Button
          kind="danger"
          onClick={() => {
            openClean(reissue);
            setConfirm(true);
          }}
        >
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
          {reissue.error ? <ErrorLine className="mt-2">{errorMessage(reissue.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/** Tone classes of the webhook install result. */
const PING_TONE = { green: 'text-green', red: 'text-red', tx3: 'text-tx3' } as const;

/**
 * The project's webhooks on its git server (VM-2195): Install webhooks creates or updates one signed hook per provider
 * repo, sends a test delivery and waits for it, so the owner learns at once whether the git server reaches
 * VibeMachine. Owner only; hidden for providers without webhooks.
 */
function WebhooksLine({ project }: { project: Project }) {
  const g = useProjectGitProvider(project);
  const [base, setBase] = useState('');
  const install = useMutation({
    mutationFn: () =>
      api.ops.installGitWebhooks({
        params: { id: project.id },
        body: { wait_s: WEBHOOK_PING_WAIT_S, ...(base.trim() ? { base_url: base.trim() } : {}) },
      }) as Promise<GitWebhookInstallResult>,
  });
  if (!g || !WEBHOOK_KINDS.has(g.kind)) return null;
  const r = install.data;
  const ping = r ? webhookPingText(r, g.kind) : null;
  const baseErr = base.trim() && !/^https?:\/\/[^\s/@]+(?:\/[^\s@]*)?$/.test(base.trim()) ? 'An http(s) URL.' : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2" aria-label="Webhooks">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-tx3">webhooks</span>
        <span className="min-w-0">Pushes, pull requests and CI results reach VibeMachine at once.</span>
        <span className="flex-1" />
        <Button disabled={install.isPending || baseErr !== null} onClick={() => install.mutate()}>
          {install.isPending ? 'Installing… waiting for the test delivery' : 'Install webhooks'}
        </Button>
      </div>
      <label className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
        <span className="text-tx3">address the git server uses</span>
        <input
          className={`${INPUT} min-w-0 font-mono sm:max-w-[360px] sm:flex-1`}
          value={base}
          placeholder="the master's git URL"
          onChange={(e) => setBase(e.target.value)}
          aria-invalid={baseErr !== null}
        />
        {baseErr ? <span className="text-red">{baseErr}</span> : null}
      </label>
      {r ? (
        <div className="flex min-w-0 flex-col gap-0.5" role="status">
          <span className="min-w-0 font-mono text-tx3 [overflow-wrap:anywhere]">{r.url}</span>
          <ul className="flex min-w-0 flex-col">
            {r.repos.map((x) => (
              <li key={x.repo} className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-mono text-tx">{x.repo}</span>
                {`: ${x.status}`}
                {x.message ? (
                  <span className={x.status === 'failed' ? 'text-red' : 'text-tx3'}>{` — ${x.message}`}</span>
                ) : null}
              </li>
            ))}
          </ul>
          {ping ? (
            <span className={`min-w-0 [overflow-wrap:anywhere] ${PING_TONE[ping.tone]}`}>{ping.text}</span>
          ) : null}
        </div>
      ) : null}
      {install.error ? <ErrorLine>{errorMessage(install.error)}</ErrorLine> : null}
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
  // Rows open in place (VM-1445 design 08); `?repo=<name>[,<name>]` opens them from a link.
  const [params] = useSearchParams();
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set((params.get('repo') ?? '').split(',').filter(Boolean)),
  );
  const owner = useMe().data?.scope === 'owner';
  // The repo whose access check runs by itself (just added or changed, VM-2176).
  const [tested, setTested] = useState<string | null>(null);
  const toggle = (name: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold">Repositories</h2>
        <span className="text-[12px] text-tx3">{repos.length || ''}</span>
        <span className="grow" />
        <Button kind="primary" onClick={() => setEditing({ repo: null })}>
          <Plus size={14} aria-hidden="true" />
          Add repo
        </Button>
        <p className="basis-full text-[12px] text-tx3">
          Runs clone these repositories into the session workspace; the node pushes the run branch and the master merges
          it into the merge target.
        </p>
      </div>
      <ProviderLine project={project} />
      <GitAccountLine project={project} />
      {owner ? <WebhooksLine project={project} /> : null}
      {q.data ? <ReviewsCard project={project} repos={repos} /> : null}
      {warned ? (
        <div
          role="status"
          className="flex min-w-0 items-start gap-3 rounded-md border border-bd bg-s2 px-4 py-3 text-[13px]"
        >
          <div className="min-w-0 flex-1">
            <p className="font-[600] [overflow-wrap:anywhere]">{savedWarningTitle(warned)}</p>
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
        <QueryLoadError what="the repositories" q={q} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : repos.length === 0 ? (
        <EmptyState title="No repositories">
          Add code or reference repos to work on. The workspace repo is created with the project.
        </EmptyState>
      ) : (
        <Card className="min-w-0">
          <ul className="flex min-w-0 flex-col divide-y divide-bd" aria-label="Repositories">
            {repos.map((r) => (
              <RepoRow
                key={r.id}
                repo={r}
                project={project}
                open={open.has(r.name)}
                autoTest={tested === r.id}
                onToggle={() => toggle(r.name)}
                onEdit={() => setEditing({ repo: r })}
                onRemove={() => {
                  setDeleteSecrets(true);
                  openClean(del);
                  setRemoving(r);
                }}
              />
            ))}
          </ul>
        </Card>
      )}
      <ExpertOnly>{q.data ? <CiSection project={project} repos={repos} /> : null}</ExpertOnly>
      <DeployKeyCard project={project} usesSsh={repos.some((r) => isSshRemoteUrl(r.remote))} />
      {editing ? (
        <RepoDialog
          project={project}
          repo={editing.repo}
          workspace={repos.find((r) => r.role === 'workspace')}
          onClose={(saved) => {
            setEditing(null);
            setWarned(saved?.warnings?.length ? saved : null);
            // A saved remote is tested at once (VM-2176): its row opens with the access check running.
            if (saved?.remote && owner) {
              setOpen((o) => new Set([...o, saved.name]));
              setTested(saved.id);
            }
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
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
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

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2 text-[13px]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 break-words text-tx2">{children}</dd>
    </div>
  );
}

const mono = 'font-mono text-[12px]';

function RepoRow({
  repo: r,
  project,
  open,
  autoTest = false,
  onToggle,
  onEdit,
  onRemove,
}: {
  repo: Repo;
  project: Project;
  open: boolean;
  autoTest?: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const provider = useRepoGitProvider(project, r);
  const hosting = repoHosting(r, provider);
  const owner = useMe().data?.scope === 'owner';
  const integration = r.role === 'reference' || r.readonly ? null : INTEGRATION_LABELS[r.integration];
  const mirrors = `${r.mirrors.length ? r.mirrors.length : 'no'} mirror${r.mirrors.length === 1 ? '' : 's'}`;
  const branches = r.default_branch === r.merge_to ? r.merge_to : `${r.default_branch} → ${r.merge_to}`;
  return (
    <li className="flex min-w-0 flex-col" aria-label={`Repo ${r.name}`}>
      {/* Stacked by the width of the list, not of the window: beside the settings menu it is narrow on a tablet (VM-2793).
          Not on the whole card: a container traps the fixed mirror dialogs of an open row in older browsers. */}
      <div className="@container min-w-0">
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px] max-md:px-3 @min-[640px]:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1.1fr)_auto]">
          {/* A long name wraps and the pills follow it, never cutting it (VM-711). */}
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 font-semibold [overflow-wrap:anywhere]" title={r.name}>
              {r.name}
            </span>
            <Pill tone={ROLE_TONE[r.role]}>{r.role}</Pill>
            {r.readonly ? <Pill tone="tx3">read-only</Pill> : null}
            {hosting.generic ? null : (
              <Pill tone="teal" title={hosting.features}>
                {hosting.label}
              </Pill>
            )}
          </span>
          <span className="min-w-0 @max-[640px]:col-span-2 @max-[640px]:row-start-2">
            {r.remote ? (
              <span
                className={`${mono} block text-tx [overflow-wrap:anywhere] @max-[640px]:truncate @max-[640px]:[&>span]:inline`}
                title={r.remote}
              >
                <UrlText url={r.remote} />
              </span>
            ) : (
              <span className="text-[12px] text-tx3">none (local only)</span>
            )}
          </span>
          <span className="flex min-w-0 flex-col text-[12px] text-tx2 @max-[640px]:col-span-2 @max-[640px]:row-start-3">
            <span className={`${mono} [overflow-wrap:anywhere]`}>{branches}</span>
            {/* Its own line, wrapped at the slashes: the column cut a long path inside a word (VM-3013). */}
            {r.path === r.name ? null : (
              <span className={`${mono} [overflow-wrap:anywhere]`} title={r.path}>
                path <UrlText url={r.path} />
              </span>
            )}
            <span className="text-tx3">{[integration, mirrors].filter(Boolean).join(' · ')}</span>
          </span>
          <span className="flex shrink-0 items-center justify-end gap-1 @max-[640px]:col-start-2 @max-[640px]:row-start-1">
            <Button label={`Edit ${r.name}`} onClick={onEdit}>
              <Pencil size={13} aria-hidden="true" />
            </Button>
            {/* The master refuses to remove the workspace repo (a project has exactly one, task VM-411). */}
            {r.role === 'workspace' ? null : (
              <Button kind="danger" label={`Remove ${r.name}`} onClick={onRemove}>
                <Trash2 size={13} aria-hidden="true" />
              </Button>
            )}
            <button
              type="button"
              aria-expanded={open}
              aria-controls={`repo-${r.id}`}
              aria-label={`Details of ${r.name}`}
              title="Run branches, credential, push rules, integration, mirrors"
              onClick={onToggle}
              className="inline-flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
            >
              {open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
            </button>
          </span>
        </div>
      </div>
      {open ? (
        <div id={`repo-${r.id}`} className="flex min-w-0 flex-col border-t border-bd bg-s2/40">
          <div className="@container">
            <dl className="flex flex-col gap-1.5 px-4 py-3">
              {/* The stacked row cuts a long address to one line; here it is whole. */}
              {r.remote ? (
                <div className="@min-[640px]:hidden">
                  <Field label="Address">
                    <span className={`${mono} [overflow-wrap:anywhere]`}>
                      <UrlText url={r.remote} />
                    </span>
                  </Field>
                </div>
              ) : null}
              {hosting.generic ? (
                <Field label="Hosting">
                  <Pill tone="tx2">{hosting.label}</Pill>
                  <span className="mt-0.5 block text-[12px] text-tx3">{hosting.features}</span>
                </Field>
              ) : null}
              <Field label="Run branches">
                <span className={mono}>{r.agent_branch_pattern}</span>
              </Field>
              {r.credential ? (
                <Field label="Credential">
                  <Pill tone="yellow" mono wrap>
                    {r.credential}
                  </Pill>
                </Field>
              ) : null}
              {r.push_allow.length || r.push_deny.length ? (
                <Field label="Push remotes">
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
          </div>
          {r.remote && owner ? (
            <RepoAccess key={`${r.remote} ${autoTest ? r.version : 0}`} repo={r} project={project} auto={autoTest} />
          ) : null}
          {r.role === 'reference' || r.readonly ? null : <IntegrationField repo={r} project={project} />}
          <BlockingRuleNote repo={r} project={project} />
          <MirrorsSection repo={r} project={project} owner={owner} />
        </div>
      ) : null}
    </li>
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
  const block = integrationBlock(r, useRepoGitProvider(project, r));
  const tracker = useQuery({
    queryKey: projectRolesKey(project.id),
    queryFn: () => api.ops.getProjectIntegrations({ params: { id: project.id } }) as Promise<ProjectIntegrations>,
  }).data?.issue_tracker;
  const syncBlock = issueSyncBlock(r, block, !!tracker);
  const save = useMutation({
    mutationFn: (body: { integration?: Repo['integration']; issue_sync?: boolean }) =>
      api.ops.updateRepo({ params: { id: project.id, repo: r.id }, body: body as never }, { ifVersion: r.version }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['repos'] }),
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
          saving={save.isPending}
          disabled={block !== null && !pr}
          onChange={(v) => save.mutate({ integration: v })}
        />
      </div>
      <label className="flex min-w-0 items-start gap-2 text-[13px] sm:pl-[122px]">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={r.issue_sync}
          disabled={save.isPending || (syncBlock !== null && !r.issue_sync)}
          onChange={(e) => save.mutate({ issue_sync: e.target.checked })}
        />
        <span className="min-w-0">
          Sync issues ⇄ tasks
          <span className="block text-[11px] text-tx3">
            {tracker ? `Issues come from ${tracker.name}. ` : ''}New issues become tasks; finished tasks close their
            issue.
          </span>
        </span>
      </label>
      <p className="text-[12px] text-tx3 sm:pl-[122px]">
        {block
          ? block
          : pr
            ? `Runs open a pull request into ${r.merge_to}; you review and merge it on the provider.`
            : `Runs merge into ${r.merge_to} after the run.`}
      </p>
      {error ? <ErrorLine className="text-[12px] sm:pl-[122px]">{error}</ErrorLine> : null}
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
/** Title of the note after a save that came back with warnings (VM-69 remote checks, VM-1380 dropped credential, VM-2312 links). */
export function savedWarningTitle(repo: Pick<Repo, 'name' | 'warnings'>): string {
  const codes = new Set((repo.warnings ?? []).map((w) => w.code));
  const removed = [
    ...(codes.delete('credential_dropped') ? ['credential'] : []),
    ...(codes.delete('links_dropped') ? ['old pull request and issue links'] : []),
  ];
  if (codes.size || !removed.length) return `${repo.name} is saved; its remote is not ready yet`;
  return `${repo.name} is saved; its ${removed.join(' and ')} ${removed[0] === 'credential' && removed.length === 1 ? 'was' : 'were'} removed`;
}

export const ADDABLE_ROLES = ['code', 'reference'] as const;

/** Repo dialog fields that show a refusal at their input (VM-2096). */
const REPO_FIELDS = new Set([
  'name',
  'host',
  'remote_name',
  'visibility',
  'remote',
  'default_branch',
  'merge_to',
  'path',
]);
/** The same for the push rules, which only show in expert mode (VM-2831). */
const PUSH_FIELDS = new Set<string>(['push_allow', 'push_deny', 'agent_branch_pattern'] satisfies PushRuleField[]);

export function RepoDialog({
  project,
  repo,
  workspace,
  onClose,
}: {
  project: Project;
  repo: Repo | null;
  /** The project's workspace repo: its branch pattern names the run branches of every repo. */
  workspace?: Repo | undefined;
  onClose: (saved?: Repo) => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<RepoForm>(repoForm(repo));
  const set = <K extends keyof RepoForm>(k: K, v: RepoForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const body = repoBody(form, repo);
  const scope = useMe().data?.scope;
  const problems = repo ? pushRuleProblems(form, repo) : {};
  const defaults = repoDefaults(form);
  const noRemote = remoteProblem(form, repo);
  const own = useProjectGitProvider(project);
  const ownCreates = own?.capabilities.repos ?? true;
  const choices = gitHosts(useIntegrations().data, project.id, project.git_provider ?? own?.name);
  // A chosen host creates the repo; which ones cannot (a GitHub App on a user account) the master says.
  const hosts = form.host !== '' || ownCreates;
  const choosing = choosesHost(form, repo);
  const creates = choosing && hosts && !form.remote.trim();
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
  const ssh = isSshRemoteUrl(form.remote);
  const credentialChange = (v: SecretInput | null) => set('credentialInput', v);
  const removeCredential = () => setForm((f) => ({ ...f, credential: '', credentialInput: null }));
  const error =
    save.error instanceof ApiError && save.error.code === 'version_conflict'
      ? 'The repo changed meanwhile — close and open it again.'
      : save.error
        ? errorMessage(save.error)
        : null;
  // The refused field (VM-2096) gets the reason under its input, not only at the dialog's end (far below on a phone).
  const refused = error ? errorField(save.error) : null;
  const shownAt = refused && (refused !== 'name' || !repo) && REPO_FIELDS.has(refused) ? refused : null;
  const pushRefused = refused && repo && PUSH_FIELDS.has(refused) ? (refused as PushRuleField) : null;
  const at = (field: string) =>
    shownAt === field ? (
      <span role="alert" className="block text-[12px] text-red">
        {error}
      </span>
    ) : null;
  return (
    <Dialog
      size="form"
      title={repo ? `Edit ${repo.name}` : 'Add a repository'}
      onClose={() => onClose()}
      actions={
        <>
          <Button onClick={() => onClose()}>Cancel</Button>
          <Button
            kind="primary"
            disabled={
              !form.name.trim() ||
              noRemote !== null ||
              save.isPending ||
              Object.keys(problems).length > 0 ||
              (repo !== null && Object.keys(body).length === 0)
            }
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
                aria-invalid={shownAt === 'name' || undefined}
                className={input}
              />
              {at('name')}
            </Labeled>
            <Labeled label="Role" hint={REPO_ROLE_HINT[form.role]} group>
              <Segmented label="Role" value={form.role} options={ADDABLE_ROLES} onChange={(v) => set('role', v)} />
            </Labeled>
          </>
        )}
        {choosing && choices.length ? (
          <Labeled label="Git host" hint="Where this repo lives. The project's other repos stay where they are.">
            <select
              aria-label="Git host"
              value={form.host}
              onChange={(e) => set('host', e.target.value)}
              aria-invalid={shownAt === 'host' || undefined}
              className={input}
            >
              <option value="">
                {`Project's git provider${own ? ` (${own.name ?? GIT_KIND_LABEL[own.kind] ?? own.kind})` : ''}`}
              </option>
              {choices.map((c) => (
                <option key={c.host} value={c.host}>
                  {`${c.host} · ${PROVIDER_KIND[c.integration.provider] ?? providerLabel(c.integration.provider)}`}
                </option>
              ))}
            </select>
            {at('host')}
          </Labeled>
        ) : null}
        <Labeled label="Remote" hint={remoteHint(form, repo, hosts)}>
          <input
            aria-label="Remote"
            autoComplete="off"
            value={form.remote}
            onChange={(e) => setForm((f) => withRemote(f, e.target.value))}
            placeholder="e.g. https://github.com/me/app.git"
            aria-invalid={shownAt === 'remote' || (repo && noRemote) ? true : undefined}
            className={`${input} font-mono`}
          />
          {repo && noRemote ? (
            <span role="alert" className="block text-[12px] [overflow-wrap:anywhere] text-red">
              {noRemote}
            </span>
          ) : (
            at('remote')
          )}
        </Labeled>
        {creates ? (
          <>
            <Labeled label="Name at the host" hint="A name that is taken there is refused; nothing is changed.">
              <input
                aria-label="Name at the host"
                autoComplete="off"
                value={form.remote_name}
                onChange={(e) => set('remote_name', e.target.value)}
                placeholder={`default: ${project.slug}-${form.name.trim() || 'the repo name'}`}
                aria-invalid={shownAt === 'remote_name' || undefined}
                className={`${input} font-mono`}
              />
              {at('remote_name')}
            </Labeled>
            <Labeled
              label="Visibility"
              hint={
                form.visibility === 'public'
                  ? 'Anyone can read a public repo, with its whole history.'
                  : 'Only accounts with access at the host can read it.'
              }
              group
            >
              <Segmented
                label="Visibility"
                value={form.visibility}
                options={['private', 'public'] as const}
                onChange={(v) => set('visibility', v)}
              />
              {at('visibility')}
            </Labeled>
          </>
        ) : null}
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
              placeholder={`default: ${defaults.default_branch}`}
              aria-invalid={shownAt === 'default_branch' || undefined}
              className={`${input} font-mono`}
            />
            {at('default_branch')}
          </Labeled>
          <Labeled label="Merge target">
            <input
              aria-label="Merge target"
              autoComplete="off"
              value={form.merge_to}
              onChange={(e) => set('merge_to', e.target.value)}
              placeholder={`default: ${defaults.merge_to}`}
              aria-invalid={shownAt === 'merge_to' || undefined}
              className={`${input} font-mono`}
            />
            {at('merge_to')}
          </Labeled>
        </div>
        <Labeled label="Path in the workspace">
          <input
            aria-label="Path"
            value={form.path}
            onChange={(e) => set('path', e.target.value)}
            placeholder={`default: ${defaults.path || 'the repo name'}`}
            aria-invalid={shownAt === 'path' || undefined}
            className={`${input} font-mono`}
          />
          {at('path')}
        </Labeled>
        {ssh ? (
          <div className="flex min-w-0 flex-col gap-1">
            <SshKeyField
              remote={form.remote.trim()}
              keyName={repoSshKeyName(project.slug, form.name.trim() || repoNameFromUrl(form.remote))}
              current={form.credential || null}
              value={form.credentialInput}
              onChange={credentialChange}
              withoutKey="runs and merges use the project deploy key (SSH deploy key below), and fail to clone until it is added on the remote."
            />
            {hasCredential(form) ? (
              <span>
                <Button onClick={removeCredential}>Remove key</Button>
              </span>
            ) : null}
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-1">
            <SecretField
              label="Credential"
              current={form.credential || null}
              value={form.credentialInput}
              placeholder="Paste user:password or a token"
              hint="For generic http(s) remotes: user:password or a token. Only the node uses it."
              onChange={credentialChange}
            />
            {hasCredential(form) ? (
              <span>
                <Button onClick={removeCredential}>Remove credential</Button>
              </span>
            ) : null}
          </div>
        )}
        {repo ? (
          <ExpertOnly>
            <PushRules
              repo={repo}
              form={form}
              set={set}
              workspacePattern={
                repo.role === 'workspace' ? null : (workspace?.agent_branch_pattern ?? DEFAULT_RUN_BRANCH)
              }
              problems={pushRefused && error ? { [pushRefused]: error, ...problems } : problems}
              refused={scope && scope !== 'owner' ? 'Only the owner changes what runs may push.' : null}
            />
            <BranchRules project={project} repo={repo} />
          </ExpertOnly>
        ) : null}
        {error && !shownAt && !pushRefused ? <ErrorLine>{error}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}

function DeployKeyCard({ project, usesSsh }: { project: Project; usesSsh: boolean }) {
  const qc = useQueryClient();
  // Not the initial state: the repos may still be loading then (VM-2625).
  const [opened, setOpened] = useState(false);
  const show = usesSsh || opened;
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
            <Button onClick={() => setOpened(true)}>Show key</Button>
          </div>
        ) : key.error ? (
          <ErrorLine className="text-[13px]">{errorMessage(key.error)}</ErrorLine>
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
              <Button
                kind="danger"
                onClick={() => {
                  openClean(rotate);
                  setRotating(true);
                }}
              >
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
          {rotate.error ? <ErrorLine className="mt-2">{errorMessage(rotate.error)}</ErrorLine> : null}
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
