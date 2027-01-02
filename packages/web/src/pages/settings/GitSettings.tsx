/**
 * Integrations › Git (tasks 324, 413; SPEC §17.33, decision 59; layout VM-2789): the configured git providers (several
 * at once, one default for new projects), a row opening to its abilities, webhooks and polling and test; a connection
 * test for any http(s) remote in a dialog; the pinned SSH host keys once there are any. Per-project SSH deploy keys live
 * on each project's Repos tab.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { roleScopeGaps, type RoleScopeGap } from '@vibem/shared';
import type {
  Integration,
  GitProviderEntry,
  GitProviderInfo,
  GitRemoteTestResult,
  KnownHost,
  Secret,
  SecretInput,
} from '@vibem/shared';
import { Check, Pencil, PlugZap, ShieldAlert, Trash2, X } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { readSecrets } from '../../lib/secrets.js';
import { openClean } from '../../lib/openClean.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { ROW, RowButton, rowProps } from '../../ui/rowlink.js';
import { RowMenu } from '../automations/AutomationRow.js';
import { Button, Dialog } from '../controls.js';
import { EventsRows } from '../integrations/EventsRows.js';
import { SECRETS_KEY } from './GlobalSettings.js';
import { SecretField, useSecrets } from '../../ui/SecretField.js';
import { allowedIds, choiceOf, noneChosen, ProjectsField, type ProjectChoice } from '../../ui/ProjectsField.js';
import { useProjects } from '../../ui/projects.js';
import { allowedText, gitProviderNameProblem, gitRemoteCredentials } from '../integrations/model.js';
import { PermissionsList } from '../integrations/PermissionsList.js';
import { PipelineUsers, pipelineLabels } from '../integrations/PipelineUsers.js';
import { INTEGRATIONS_KEY, useIntegrations } from '../integrations/query.js';
import { GIT_PROVIDER_KEY, GIT_PROVIDERS_KEY, PROVIDER_KIND, useGitProvider, useGitProviders } from '../../ui/git.js';
import { missingScopesOf } from '../../ui/connectionTest.js';
import { INPUT } from '../../ui/fields.js';

export { GIT_PROVIDER_KEY, GIT_PROVIDERS_KEY, PROVIDER_KIND, useGitProvider, useGitProviders };

export const KNOWN_HOSTS_KEY = ['git', 'known-hosts'] as const;

const field = INPUT;

/** What the Gitea token modes mean (task VM-64). */
export const MODE_HINT: Record<'admin' | 'regular', string> = {
  admin: 'The token belongs to a Gitea site admin: per-project machine accounts and per-run tokens work.',
  regular:
    'The token belongs to a regular Gitea user: repos, branch protection and merges work; per-run tokens need an admin token.',
};

/** Badge labels of the capability flags, with what they mean for projects. */
export const CAPABILITIES: { key: keyof GitProviderInfo['capabilities']; label: string; hint: string }[] = [
  { key: 'repos', label: 'Repo creation', hint: 'New projects get their repos created on the provider.' },
  { key: 'scoped_tokens', label: 'Scoped tokens', hint: 'Each run gets a token for its own project repos only.' },
  { key: 'pull_requests', label: 'Pull requests', hint: 'The pull-request integration strategy is available.' },
  { key: 'branch_protection', label: 'Branch protection', hint: 'Only the master moves main and merge targets.' },
  { key: 'merge', label: 'Server merges', hint: 'Run branches are merged on the provider.' },
  { key: 'push_events', label: 'Push events', hint: 'External pushes arrive without polling.' },
];

export const PROVIDER_LABEL: Record<string, string> = {
  builtin: 'Built-in git (hosted by the master)',
  gitea: 'Gitea',
  github: 'GitHub',
  gitlab: 'GitLab',
  none: 'No git provider',
  plugin: 'Plugin',
};

/**
 * The integration a git provider record is mirrored to (VM-819): its allowed projects live there (VM-1358), the record
 * has none. Null while the list loads or for a provider without one (env, none).
 */
export function mirrorOf<I extends Pick<Integration, 'migrated_from'>>(
  integrations: readonly I[] | undefined,
  name: string,
): I | null {
  return integrations?.find((i) => i.migrated_from?.table === 'git_providers' && i.migrated_from.key === name) ?? null;
}

/**
 * What the git role needs (push, merge) that the provider's token lacks scopes for (VM-2516): from the capabilities the
 * mirrored integration's last test found, the same rule as its health and inbox item. The provider's own check only
 * proves that the server and the token's user answer.
 */
export function providerGaps(
  mirror: Pick<Integration, 'enabled' | 'kinds' | 'capabilities'> | null | undefined,
): RoleScopeGap[] {
  return mirror?.enabled ? roleScopeGaps(mirror.kinds, mirror.capabilities.items) : [];
}

const gapScopes = (gaps: readonly RoleScopeGap[]) => [...new Set(gaps.flatMap((g) => g.missing_scopes))];

/** `Missing scope write:repository: the server answers, but the token cannot push or merge`. */
export function gapLine(gaps: readonly RoleScopeGap[]): string {
  const scopes = gapScopes(gaps);
  return `Missing scope${scopes.length === 1 ? '' : 's'} ${scopes.join(', ')}: the server answers, but the token cannot ${gaps.map((g) => g.capability).join(' or ')}`;
}

/**
 * Tests a provider and, when it answers, the integration it is mirrored to: only that test finds out whether the token
 * may push and merge, and clears the gap once the scopes were granted (VM-2516).
 */
async function testProvider(name: string): Promise<GitProviderInfo> {
  const info = (await api.ops.testGitProvider({ params: { name } })) as GitProviderInfo;
  if (!info.ok) return info;
  const list = (await api.ops.listIntegrations({ query: { limit: 200 } as never })).items as Integration[];
  const mirror = mirrorOf(list, name);
  if (mirror?.enabled && mirror.adapter) await api.ops.testIntegration({ params: { ref: mirror.id } });
  return info;
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

export function GitSettings() {
  return (
    <div className="flex flex-col gap-3">
      <ProvidersCard />
      <KnownHosts />
    </div>
  );
}

/** Every configured provider with its actions; env providers are read-only here (task 413). */
function ProvidersCard() {
  const qc = useQueryClient();
  const q = useGitProviders();
  const [editing, setEditing] = useState<GitProviderEntry | null>(null);
  const [removing, setRemoving] = useState<GitProviderEntry | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // Each result with the entry's version it was for: an edited provider drops it (VM-2561).
  const [tested, setTested] = useState<Record<string, { version: number; result: GitProviderInfo | string }>>({});
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: GIT_PROVIDERS_KEY });
    void qc.invalidateQueries({ queryKey: GIT_PROVIDER_KEY });
    void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY }); // the tab's count and the mirrored row (VM-2515)
  };
  const makeDefault = useMutation({
    mutationFn: (name: string) => api.ops.setDefaultGitProvider({ params: { name } }),
    onSuccess: refresh,
  });
  const test = useMutation({
    mutationFn: (g: GitProviderEntry) => testProvider(g.name),
    onSettled: async (r, err, { name, version }) => {
      void qc.invalidateQueries({ queryKey: GIT_PROVIDERS_KEY });
      // Awaited: the result line shows with the gaps this test found, never green first.
      await qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      setTested((t) => ({ ...t, [name]: { version, result: r ?? errorMessage(err) } }));
    },
  });
  const [open, setOpen] = useState<string | null>(null);
  const [remote, setRemote] = useState(false);
  // The default's own check (its mode and limits come only with this answer).
  const main = useGitProvider();
  const secrets = useSecrets();
  const [deleteSecret, setDeleteSecret] = useState(true);
  const del = useMutation({
    mutationFn: (v: { name: string; deleteSecret: boolean }) =>
      api.ops.deleteGitProvider({
        params: { name: v.name },
        ...(v.deleteSecret ? { query: { delete_secret: true } } : {}),
      }),
    onSuccess: () => {
      setRemoving(null);
      refresh();
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
    },
  });
  // The removed provider's token secret, when a pasted value created it and nothing else uses it (task VM-66).
  const orphan = removing ? ownedSecret(removing, secrets.data) : null;
  // A host that is an integration itself (Forgejo, Bitbucket) has its card below the list (VM-3178).
  const list = q.data?.filter((g) => !g.integration);
  const integrations = useIntegrations().data;
  const projects = useProjects().data ?? [];
  const removingUsers = removing ? pipelineLabels(mirrorOf(integrations, removing.name)) : [];
  // A provider limited to some projects says which (VM-1358); all projects is the default and says nothing.
  const limited = (name: string) => {
    const ids = mirrorOf(integrations, name)?.allowed_projects ?? [];
    return ids.length ? ids : null;
  };
  return (
    <Card>
      <CardHeader
        title="Git providers"
        right={
          <span className="flex items-center gap-1.5">
            <Pill tone="tx3">owner-only</Pill>
            <Button onClick={() => setRemote(true)}>
              <PlugZap size={14} aria-hidden="true" /> Test a remote
            </Button>
          </span>
        }
      />
      {q.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : !list ? (
        <Note>Loading…</Note>
      ) : (
        <div>
          {/* A grid list rather than a table (task 413): the URL truncates, the actions never leave the card; on a
              phone each provider is a small stacked card. */}
          <div
            aria-hidden="true"
            className={`${PROVIDER_GRID} max-md:grid-cols-1 border-b border-bd px-4 py-2 text-[12px] text-tx3 max-md:hidden`}
          >
            <span>Name</span>
            <span>Kind</span>
            <span>URL</span>
            <span className="text-right">Projects</span>
            <span />
          </div>
          <ul className="divide-y divide-bd" aria-label="Git providers">
            {list.map((g) => {
              const last = tested[g.name];
              const t = last?.version === g.version ? last?.result : undefined;
              const mirror = mirrorOf(integrations, g.name);
              const gaps = providerGaps(mirror);
              const events = mirror?.enabled ? mirror.events : null;
              const info = t && typeof t !== 'string' ? t : g.is_default ? main.data : undefined;
              const opened = open === g.name;
              return (
                <li
                  key={g.name}
                  {...rowProps()}
                  className={`${ROW} ${PROVIDER_GRID} ${g.env ? 'max-md:grid-cols-[minmax(0,1fr)_44px]' : 'max-md:grid-cols-1'} px-4 py-2 text-[13px]`}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <RowButton
                      onClick={() => setOpen(opened ? null : g.name)}
                      className="flex min-w-0 items-center gap-1.5 font-mono font-semibold"
                      aria-expanded={opened}
                      aria-label={`Details of ${g.name}`}
                    >
                      <span
                        className={`shrink-0 text-tx3 transition-transform ${opened ? 'rotate-90' : ''}`}
                        aria-hidden="true"
                      >
                        ▸
                      </span>
                      <span className="min-w-0 truncate" title={g.name}>
                        {g.name}
                      </span>
                    </RowButton>
                    {g.is_default ? <Pill tone="ac">default</Pill> : null}
                    {g.env ? (
                      <span title="Configured by the master's environment (VIBEM_GIT_PROVIDER, VIBEM_GITEA_*)">
                        <Pill tone="tx3">env</Pill>
                      </span>
                    ) : null}
                    {g.error ? (
                      <Pill tone="red">error</Pill>
                    ) : g.last_check ? (
                      <span
                        title={`${g.last_check.ok ? (gaps.length ? gapLine(gaps) : 'Reachable') : (g.last_check.error ?? 'Unreachable')} — checked ${fullTime(g.last_check.at)}`}
                      >
                        <CheckPill ok={g.last_check.ok} error={g.last_check.error} gaps={gaps} />
                      </span>
                    ) : gaps.length ? (
                      // Not checked since the master started, but its integration's last test found the gap.
                      <span title={gapLine(gaps)}>
                        <CheckPill ok error={null} gaps={gaps} />
                      </span>
                    ) : null}
                    {events?.last_error ? (
                      <span title={events.last_error}>
                        <Pill tone="yellow">polling failed</Pill>
                      </span>
                    ) : null}
                  </span>
                  <span className="whitespace-nowrap text-tx2 max-md:hidden">{PROVIDER_KIND[g.kind] ?? g.kind}</span>
                  <span className="min-w-0 truncate font-mono text-[12px] text-tx2" title={g.url ?? undefined}>
                    {/* Phone: the Projects column is hidden, so the count joins the kind (VM-421). */}
                    <span className="md:hidden">{`${PROVIDER_KIND[g.kind] ?? g.kind} · ${g.projects} project${g.projects === 1 ? '' : 's'}${g.url ? ' · ' : ''}`}</span>
                    {g.url ?? (
                      <span className="max-md:hidden" aria-label="no URL">
                        —
                      </span>
                    )}
                  </span>
                  <span className="text-right font-mono text-[12px] text-tx2 max-md:hidden">{g.projects}</span>
                  <span
                    // Phone: a built-in row has only the ⋮, which stands beside its two lines.
                    className={`flex items-center justify-end gap-1 ${g.env ? 'max-md:col-start-2 max-md:row-span-2 max-md:row-start-1' : 'max-md:pt-1'}`}
                  >
                    {g.env ? null : (
                      <>
                        <Button square label={`Edit ${g.name}`} onClick={() => setEditing(g)}>
                          <Pencil size={14} aria-hidden="true" />
                        </Button>
                        <Button
                          square
                          kind="danger"
                          label={`Remove ${g.name}`}
                          disabled={g.is_default || g.projects > 0}
                          title={
                            g.is_default
                              ? 'The default provider cannot be removed'
                              : g.projects > 0
                                ? `${g.projects} project(s) use it`
                                : undefined
                          }
                          onClick={() => {
                            setDeleteSecret(true);
                            setConfirmed(false);
                            openClean(del);
                            setRemoving(g);
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </Button>
                      </>
                    )}
                    {g.is_default ? (
                      // Keeps Edit and Remove in one column with the rows that have a menu.
                      <span className="w-7 shrink-0 max-md:hidden" aria-hidden="true" />
                    ) : (
                      <RowMenu
                        label={`More actions for ${g.name}`}
                        items={[
                          {
                            label: 'Make default for new projects',
                            disabled: makeDefault.isPending,
                            onSelect: () => makeDefault.mutate(g.name),
                          },
                        ]}
                      />
                    )}
                  </span>
                  {limited(g.name) ? (
                    <span className="col-span-full text-[12px] [overflow-wrap:anywhere] text-tx2">
                      {`Only for ${allowedText(limited(g.name)!, projects)}`}
                    </span>
                  ) : null}
                  {g.error ? (
                    <span className="col-span-full text-[12px] [overflow-wrap:break-word] text-red">{g.error}</span>
                  ) : null}
                  {opened ? (
                    <ProviderDetails
                      info={
                        info ?? {
                          ...g,
                          ok: g.last_check?.ok ?? false,
                          version: g.last_check?.version ?? null,
                          error: g.last_check?.error ?? null,
                        }
                      }
                      checked={info !== undefined || g.last_check !== null}
                      gaps={gaps}
                      events={events}
                      failed={typeof t === 'string' ? t : null}
                      test={
                        g.kind === 'none' ? null : (
                          <div className="flex min-w-0 flex-col items-start gap-2">
                            <Button
                              label={`Test ${g.name}`}
                              disabled={test.isPending && test.variables.name === g.name}
                              onClick={() => test.mutate(g)}
                            >
                              <PlugZap size={14} aria-hidden="true" />
                              {test.isPending && test.variables.name === g.name ? 'Testing…' : 'Test'}
                            </Button>
                            {t && typeof t !== 'string' ? (
                              <>
                                {t.ok ? (
                                  <span role="status" className={`text-[12px] ${testTone(t, gaps)}`}>
                                    {gaps.length ? gapLine(gaps) : 'reachable'}
                                  </span>
                                ) : null}
                                <PermissionsList check={t} />
                              </>
                            ) : null}
                          </div>
                        )
                      }
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
          {makeDefault.error ? (
            <ErrorLine className="px-4 pb-3 text-[13px]">{errorMessage(makeDefault.error)}</ErrorLine>
          ) : null}
        </div>
      )}
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3">
        <span className="block max-w-[72ch]">
          New projects are hosted by the default provider (or the one picked when creating it); a project keeps its
          provider when the default changes.
        </span>
      </p>
      {remote ? <TestRemote pollMinutes={main.data?.poll_minutes} onClose={() => setRemote(false)} /> : null}
      {editing ? <ProviderDialog entry={editing} existing={list ?? []} onClose={() => setEditing(null)} /> : null}
      {removing ? (
        <Dialog
          title={`Remove ${removing.name}?`}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <Button onClick={() => setRemoving(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={del.isPending || (removingUsers.length > 0 && !confirmed)}
                onClick={() => del.mutate({ name: removing.name, deleteSecret: orphan !== null && deleteSecret })}
              >
                Remove
              </Button>
            </>
          }
        >
          <PipelineUsers users={removingUsers} confirmed={confirmed} onConfirm={setConfirmed} />
          <p
            className={removingUsers.length ? 'mt-3' : undefined}
          >{`${removingUsers.length ? '' : 'No project uses it. '}Its repos on the ${PROVIDER_KIND[removing.kind] ?? 'git'} server are not touched.`}</p>
          {orphan ? (
            <label className="mt-3 flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={deleteSecret}
                onChange={(e) => setDeleteSecret(e.target.checked)}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                Also delete its token secret <span className="font-mono">{orphan}</span> from the vault (created when
                the token was pasted; nothing else uses it)
              </span>
            </label>
          ) : null}
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

/** The provider's token secret when it was auto-created for it and nothing else references it; else null. */
export function ownedSecret(entry: GitProviderEntry, secrets: readonly Secret[] | undefined): string | null {
  if (!entry.token_secret) return null;
  const meta = secrets?.find((s) => s.name === entry.token_secret);
  if (!meta || meta.created_for !== `git_provider:${entry.name}`) return null;
  const others = (meta.used_by ?? []).filter((u) => !(u.kind === 'git_provider' && u.id === entry.name));
  return others.length ? null : meta.name;
}

/** Columns of the provider list: name, kind, URL (truncates), projects, actions; phone: name, URL and actions stacked. */
const PROVIDER_GRID =
  // Kind wide enough for its longest label on one line, the name before the URL (VM-732: 'None (remotes only)' wrapped
  // to three lines while the URL had room).
  'grid items-center gap-x-3 gap-y-1 grid-cols-[minmax(0,1.6fr)_136px_minmax(0,1.6fr)_56px_120px]';

/** Why a provider URL is refused (the API's rules, task 415), null when it is fine; '' is "not yet". */
export function providerUrlProblem(url: string): string | null {
  if (url === '') return 'Enter the URL.';
  if (!/^https?:\/\//i.test(url)) return 'Start with http:// or https://, e.g. http://gitea.lan:3000';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Not a valid URL.';
  }
  if (!parsed.hostname || /\s/.test(url)) return 'Not a valid URL.';
  if (parsed.username || parsed.password)
    return 'No user or password in the URL: the admin token comes from the vault.';
  return null;
}

type AddedKind = 'gitea' | 'github' | 'gitlab';

/** Per-kind wording of the edit dialog (task VM-16). */
const KIND_FORM: Record<AddedKind, { owner: string; token: string; tokenPlaceholder: string; hint: string }> = {
  gitea: {
    owner: "Owner (organisation or user; empty = the token's user)",
    token: 'Admin token',
    tokenPlaceholder: 'Paste the Gitea admin token',
    hint: "A Gitea access token of an admin (Site Administration or the user's Settings › Applications).",
  },
  github: {
    owner: "Owner (organisation or user; empty = the token's user)",
    token: 'Personal access token',
    tokenPlaceholder: 'Paste the GitHub token',
    hint: 'Classic: the repo and delete_repo scopes; fine-grained: Administration, Contents, Issues and Pull requests (read and write), plus Commit statuses (read) for CI results. GitHub shows Actions check runs only to classic tokens and GitHub Apps: with a fine-grained token the pipeline step check_ci fails. Runs get no per-run token: their node pushes with this one.',
  },
  gitlab: {
    owner: "Group or user (e.g. team/sub; empty = the token's user)",
    token: 'Access token',
    tokenPlaceholder: 'Paste the GitLab token',
    hint: 'A personal or group access token with the api scope (Maintainer in the group). Runs get no per-run token: their node pushes with this one.',
  },
};

const isAddedKind = (k: string): k is AddedKind => k === 'gitea' || k === 'github' || k === 'gitlab';

/** Edits an added Gitea, GitHub or GitLab (name, URL, owner, token, projects); adding is the tab's own form (VM-2784). */
function ProviderDialog({
  entry,
  existing,
  onClose,
}: {
  entry: GitProviderEntry;
  existing: readonly GitProviderEntry[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const form = KIND_FORM[isAddedKind(entry.kind) ? entry.kind : 'gitea'];
  const [name, setName] = useState(entry.name);
  const [url, setUrl] = useState(entry.url ?? '');
  const [owner, setOwner] = useState(entry.owner ?? '');
  // Pasted value or picked secret (task VM-66); null = unchanged.
  const [token, setToken] = useState<SecretInput | null>(null);
  // Projects (VM-1358): kept on the mirrored integration; an edit before the list loaded starts from "all projects"
  // and must not overwrite a stored limit, so the field waits for it.
  const integrations = useIntegrations();
  const mirror = mirrorOf(integrations.data, entry.name);
  const [edited, setEdited] = useState<ProjectChoice | null>(null);
  const choice = edited ?? choiceOf(mirror?.allowed_projects ?? []);
  const allowed = allowedIds(choice);
  const projectsReady = !integrations.isPending;
  const save = useMutation({
    mutationFn: async () => {
      // The projects first: a refused list leaves the provider unchanged (and says so), never half-saved.
      if (edited !== null && !sameIds(allowed, mirror?.allowed_projects ?? [])) {
        if (!mirror) throw new Error(`${entry.name} has no integration to keep its projects in; nothing was saved.`);
        await api.ops.patchIntegration({ params: { ref: mirror.id }, body: { allowed_projects: allowed } });
      }
      return api.ops.patchGitProvider(
        {
          params: { name: entry.name },
          body: {
            ...(name !== entry.name ? { name } : {}),
            // Shown without the secrets in it: only a new one is sent.
            ...(url.trim() !== (entry.url ?? '') ? { url: url.trim() } : {}),
            owner: owner.trim() || null,
            ...(token ? { token_secret: token } : {}),
          },
        },
        { ifVersion: entry.version },
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      void qc.invalidateQueries({ queryKey: GIT_PROVIDERS_KEY });
      void qc.invalidateQueries({ queryKey: GIT_PROVIDER_KEY });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY }); // a pasted token created or rotated a vault secret
      // Check the saved provider right away so its row shows whether it is reachable (task 461).
      void testProvider(name)
        .catch(() => undefined)
        .finally(() => {
          void qc.invalidateQueries({ queryKey: GIT_PROVIDERS_KEY });
          void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
        });
      onClose();
    },
  });
  const nameErr =
    name === entry.name
      ? null
      : existing.some((g) => g.name === name)
        ? 'This name is taken.'
        : gitProviderNameProblem(name);
  const urlProblem = providerUrlProblem(url.trim());
  const validUrl = urlProblem === null;
  const ok = nameErr === null && validUrl && projectsReady && !noneChosen(choice);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      size="form"
      title={`Edit ${entry.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          Name
          <input
            className={`${field} font-mono`}
            value={name}
            onChange={(e) => setName(e.target.value.toLowerCase())}
            aria-invalid={name !== '' && nameErr !== null}
          />
          {name && nameErr ? (
            <span className="text-red">{nameErr}</span>
          ) : name && name !== entry.name ? (
            <span>{`Renames ${entry.name}: projects using it follow; the old name keeps working in the CLI for a while.`}</span>
          ) : null}
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          URL
          <input
            className={`${field} font-mono`}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            aria-invalid={url.trim() !== '' && !validUrl}
          />
          {url.trim() && urlProblem ? <span className="text-red">{urlProblem}</span> : null}
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-tx2">
          {form.owner}
          <input className={field} value={owner} maxLength={100} onChange={(e) => setOwner(e.target.value)} />
        </label>
        <SecretField
          label={form.token}
          current={entry.token_secret}
          value={token}
          onChange={setToken}
          placeholder={form.tokenPlaceholder}
          hint={form.hint}
        />
        {projectsReady ? (
          <ProjectsField choice={choice} onChange={setEdited} />
        ) : (
          <p className="text-[12px] text-tx3">Loading projects…</p>
        )}
        {save.error ? <ErrorLine className="text-[13px]">{errorMessage(save.error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/**
 * A provider check's pill (VM-2187): reachable, unreachable, or — when the provider answered but refused a scope —
 * yellow `missing scope <x>`: the server is there, the token lacks a right. The same for one that passed the check but
 * whose token cannot push or merge (`gaps`, VM-2516).
 */
export function CheckPill({
  ok,
  error,
  gaps = [],
  short = false,
}: {
  ok: boolean;
  error: string | null | undefined;
  gaps?: readonly RoleScopeGap[];
  /** Without the scope names (a card header; its error line names them). */
  short?: boolean;
}) {
  const scopes = ok ? gapScopes(gaps) : missingScopesOf(error);
  if (ok && !scopes.length) return <Pill tone="green">reachable</Pill>;
  if (scopes.length) {
    return (
      <span title={scopes.join(', ')}>
        <Pill tone="yellow">{short ? 'missing scope' : `missing scope ${scopes.join(', ')}`}</Pill>
      </span>
    );
  }
  return <Pill tone="red">unreachable</Pill>;
}

/** A failed provider test in words: a scope refusal says so first (VM-2187). */
export function scopeLine(error: string | null | undefined): string {
  const scopes = missingScopesOf(error);
  if (!scopes.length) return error ?? 'unreachable';
  return `Missing scope ${scopes.join(', ')}: the server answers, the token may not do this${error ? ` (${error})` : ''}`;
}

const testTone = (t: string | { ok: boolean; error?: string | null }, gaps: readonly RoleScopeGap[]) =>
  typeof t === 'string'
    ? 'text-red'
    : t.ok
      ? gaps.length
        ? 'text-yellow'
        : 'text-green'
      : missingScopesOf(t.error).length
        ? 'text-yellow'
        : 'text-red';

/** What a row of the list opens (VM-2789): abilities, how changes arrive and the test. */
export function ProviderDetails({
  info: p,
  checked,
  gaps,
  events,
  failed,
  test,
}: {
  info: Pick<GitProviderInfo, 'kind' | 'ok' | 'owner' | 'version' | 'error' | 'capabilities' | 'mode' | 'degraded'>;
  /** A check ran since the master started; without one `ok: false` only means "not known". */
  checked: boolean;
  gaps: readonly RoleScopeGap[];
  events: Integration['events'];
  /** The test call itself failed (its message). */
  failed: string | null;
  test: ReactNode;
}) {
  return (
    <div className="col-span-full flex min-w-0 flex-col gap-3 pt-1 pb-2 text-[13px]" data-testid="provider-details">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-[650]">{PROVIDER_LABEL[p.kind] ?? p.kind}</span>
        {p.owner ? <span className="text-[12px] text-tx3">{`owner ${p.owner}`}</span> : null}
        {p.version ? <span className="text-[12px] text-tx3">{`v${p.version}`}</span> : null}
        {p.mode ? (
          <Pill tone={p.mode === 'admin' ? 'tx3' : 'yellow'} title={MODE_HINT[p.mode]}>
            {p.mode === 'admin' ? 'admin token' : 'regular token'}
          </Pill>
        ) : null}
      </div>
      {failed ? <ErrorLine>{failed}</ErrorLine> : null}
      {p.error ? (
        <p className={`${missingScopesOf(p.error).length ? 'text-yellow' : 'text-red'} [overflow-wrap:anywhere]`}>
          {missingScopesOf(p.error).length ? scopeLine(p.error) : p.error}
        </p>
      ) : p.ok && gaps.length ? (
        <p className="text-yellow [overflow-wrap:anywhere]">{`${gapLine(gaps)}.`}</p>
      ) : null}
      {(p.mode === 'regular' || (!p.mode && p.kind !== 'gitea')) && p.degraded && p.degraded.length > 0 ? (
        <div className="rounded-md border border-bd bg-s2 px-3 py-2 text-[12px] text-tx2" role="note">
          <p className="font-[650] text-tx">
            {p.mode === 'regular'
              ? "Regular mode: the token's user is not a Gitea site admin"
              : `Limits with ${PROVIDER_KIND[p.kind] ?? p.kind}`}
          </p>
          <ul className="mt-1 list-disc pl-4 [overflow-wrap:anywhere]">
            {p.degraded.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <ul className="flex flex-wrap gap-1.5" aria-label="Capabilities">
        {CAPABILITIES.map((c) => {
          const on = p.capabilities[c.key];
          // Unreachable: what the provider supports, not what works right now — no green checks (task 416).
          const lacking = p.ok && gaps.some((g) => g.capability === c.key);
          const live = on && p.ok && !lacking;
          return (
            <li key={c.key}>
              <span
                title={`${c.hint}${on ? (lacking ? ' (supported, but the token lacks the scope)' : p.ok ? '' : checked ? ' (supported, but the provider is unreachable)' : ' (supported; not checked yet)') : ' (not with this provider)'}`}
                className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[12px] ${
                  live ? 'border-bd text-tx' : on ? 'border-bd text-tx3' : 'border-dashed border-bd text-tx3'
                }`}
              >
                {on ? (
                  <Check size={12} aria-hidden="true" className={live ? 'text-green' : 'text-tx3'} />
                ) : (
                  <X size={12} aria-hidden="true" />
                )}
                {c.label}
                <span className="sr-only">{lacking ? '(missing scope)' : on ? '(yes)' : '(no)'}</span>
              </span>
            </li>
          );
        })}
      </ul>
      {events ? (
        <dl
          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]"
          aria-label="Webhooks and polling"
        >
          <EventsRows events={events} />
        </dl>
      ) : null}
      {test}
    </div>
  );
}

/** Checks any http(s) remote with a vault credential, without adding a provider (a button of the providers card). */
export function TestRemote({ pollMinutes, onClose }: { pollMinutes?: number | undefined; onClose: () => void }) {
  const [remote, setRemote] = useState('');
  const [credential, setCredential] = useState('');
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: readSecrets,
  });
  const test = useMutation({
    mutationFn: () =>
      api.ops.testGitRemote({
        body: { remote: remote.trim(), ...(credential ? { credential } : {}) },
      }) as Promise<GitRemoteTestResult>,
  });
  const ssh = /^(ssh:\/\/|[\w.-]+@[\w.-]+:)/.test(remote.trim());
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (remote.trim() && !ssh && !test.isPending) test.mutate();
  };
  const r = test.data;
  return (
    <Dialog
      title="Test a remote"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button kind="primary" disabled={!remote.trim() || ssh || test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? 'Testing…' : 'Test connection'}
          </Button>
        </>
      }
    >
      <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx3">Remote URL (http or https)</span>
          <input
            aria-label="Remote URL"
            value={remote}
            onChange={(e) => {
              setRemote(e.target.value);
              test.reset();
            }}
            placeholder="e.g. https://github.com/me/app.git"
            className={`${field} font-mono`}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx3">Credential (vault secret)</span>
          <select
            aria-label="Credential"
            value={credential}
            onChange={(e) => {
              setCredential(e.target.value);
              test.reset();
            }}
            className={field}
          >
            <option value="">none (public)</option>
            {gitRemoteCredentials(secrets.data ?? []).map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" hidden />
      </form>
      <div className="mt-3 text-[13px]" aria-live="polite">
        {ssh ? (
          <p className="text-tx3">
            SSH remotes connect with a project&apos;s deploy key: add the key from the project&apos;s Repos tab on the
            remote; the host key is pinned on the first run.
          </p>
        ) : test.error ? (
          <ErrorLine>{errorMessage(test.error)}</ErrorLine>
        ) : r ? (
          r.ok ? (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Pill tone="green">connected</Pill>
              <span>{`${r.heads} branch${r.heads === 1 ? '' : 'es'}`}</span>
              <span className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere] text-tx2">
                {r.branches.slice(0, 8).join(', ')}
                {r.heads > 8 ? ', …' : ''}
              </span>
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <p>
                <Pill tone="red">failed</Pill>
              </p>
              <pre className="font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] text-red">
                {r.error}
              </pre>
            </div>
          )
        ) : (
          <p className="text-tx3">Lists the remote&apos;s branches from the master with the chosen credential.</p>
        )}
      </div>
      <p className="mt-3 text-[12px] text-tx3">
        Any git server works without adding it here: give the repo its remote URL with a vault credential, or use the
        project&apos;s SSH deploy key.
        {pollMinutes === undefined
          ? null
          : pollMinutes > 0
            ? ` Such remotes are polled for pushes every ${pollMinutes} min.`
            : ' Such remotes are not polled for pushes (git.poll_minutes is 0).'}
      </p>
    </Dialog>
  );
}

function KnownHosts() {
  const qc = useQueryClient();
  const [forget, setForget] = useState<string | null>(null);
  const q = useQuery({
    queryKey: KNOWN_HOSTS_KEY,
    queryFn: async () => (await api.ops.listKnownHosts({ query: { limit: 200 } })).items as KnownHost[],
  });
  const done = () => void qc.invalidateQueries({ queryKey: KNOWN_HOSTS_KEY });
  const accept = useMutation({
    // The fingerprints on the page: refused when the host offers another key by now.
    mutationFn: (h: KnownHost) =>
      api.ops.acceptKnownHost({
        params: { host: h.host },
        body: h.pending_fingerprints ? { fingerprints: h.pending_fingerprints } : {},
      }),
    onError: done,
    onSuccess: done,
  });
  const del = useMutation({
    mutationFn: (host: string) => api.ops.deleteKnownHost({ params: { host } }),
    onSuccess: () => {
      setForget(null);
      done();
    },
  });
  // Hosts are pinned on the first run that uses an ssh remote: nothing to show before that (VM-2789).
  if (!q.error && !q.data?.length) return null;
  return (
    <Card>
      <CardHeader title="SSH host keys" right={<span className="font-mono">{q.data?.length ?? ''}</span>} />
      {q.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : (
        <ul className="divide-y divide-bd">
          {q.data?.map((h) => (
            <li key={h.host} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {/* Its own width first: with no room beside it the pill and the buttons wrap, not the name (VM-2944). */}
                <span className="min-w-0 flex-auto font-mono text-[13px] [overflow-wrap:anywhere]">{h.host}</span>
                {h.pending_keys ? (
                  <Pill tone="red">
                    <ShieldAlert size={12} aria-hidden="true" /> key changed
                  </Pill>
                ) : (
                  <Pill tone="tx3">{`pinned ${ago(h.pinned_at)}`}</Pill>
                )}
                {h.pending_keys ? (
                  <Button kind="danger" disabled={accept.isPending} onClick={() => accept.mutate(h)}>
                    Accept new key
                  </Button>
                ) : null}
                <Button
                  kind="danger"
                  label={`Forget ${h.host}`}
                  onClick={() => {
                    openClean(del);
                    setForget(h.host);
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </Button>
              </div>
              <ul className="flex flex-col gap-0.5 font-mono text-[11px] text-tx2">
                {h.fingerprints.map((f) => (
                  <li key={f} className="[overflow-wrap:anywhere]">
                    {f}
                  </li>
                ))}
                {(h.pending_fingerprints ?? []).map((f) => (
                  <li key={`p:${f}`} className="text-red [overflow-wrap:anywhere]">
                    {`new: ${f}`}
                  </li>
                ))}
              </ul>
              {h.pending_keys ? (
                <p className="text-[12px] text-tx3">
                  Git over SSH to this host is blocked until you accept the new key. Accept only if you know why it
                  changed (server reinstall, key rotation).
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {accept.error ? <ErrorLine className="px-4 pb-3 text-[13px]">{errorMessage(accept.error)}</ErrorLine> : null}
      {forget ? (
        <Dialog
          title={`Forget ${forget}?`}
          onClose={() => setForget(null)}
          actions={
            <>
              <Button onClick={() => setForget(null)}>Cancel</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate(forget)}>
                Forget
              </Button>
            </>
          }
        >
          <p>The next run that connects to this host pins whatever key it offers then.</p>
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
