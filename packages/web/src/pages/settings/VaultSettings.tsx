/**
 * Settings › Secrets and API tokens (task 386, artboards Secrets / ApiTokens): the page header "Settings / <section>"
 * with the section's primary action, the vault strip, a secrets table (name, scope, used by, masked value, updated,
 * Rename / Replace / Delete) with an add/replace dialog, and an API token table (name, scope, created, last used,
 * expires, Rename / Revoke) with a create dialog and the shown-once banner. Renames: task VM-105.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, ApiToken, ApiTokenCreated, Project, Secret } from '@vibem/shared';
import { Copy, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { useProjects } from '../../ui/projects.js';
import { Button, Dialog } from '../controls.js';
import { SecretsTransferButtons } from './SecretsTransfer.js';

export const SECRETS_KEY = ['secrets', 'list'] as const;
export const TOKENS_KEY = ['tokens', 'list'] as const;

/**
 * "Settings / <section>" with the section's primary action on the right (artboards' page header). On phones the section
 * select is the title and carries the action (VM-2779): the heading stays for screen readers only.
 */
export function SettingsHeader({ section, action }: { section: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-9 min-w-0 flex-wrap items-center gap-2 max-md:sr-only">
      {/* h2 under the top bar's h1 'Settings', naming the section (VM-2056). */}
      <h2 className="flex min-w-0 items-center gap-2">
        <span className="text-[18px] font-[650]">Settings</span>
        <span className="text-tx3" aria-hidden="true">
          /
        </span>
        <span className="min-w-0 truncate text-[15px] font-normal text-tx2">{section}</span>
      </h2>
      <span className="flex-1" />
      {action ? <span className="flex max-md:hidden">{action}</span> : null}
    </div>
  );
}

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

/** Secret names follow environment variable names (they become run env). */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** System secrets managed elsewhere (project deploy keys, `vibem git key`); read-only here (task 345). */
const DEPLOY_KEY_PREFIX = 'VIBEM_DEPLOY_KEY_';
/**
 * Keys the master generates into the vault for itself (VM-1248): never written by hand; deleting one rotates it (the
 * master generates a new one on next use, API.md /push/key), so the only action is Rotate.
 */
export const GENERATED_SECRETS: Record<string, { label: string; uses: string; rotate: string }> = {
  VIBEM_VAPID_KEYS: {
    label: 'Web Push keys',
    uses: 'Web Push notifications',
    rotate:
      'The master generates new Web Push keys on next use. Every device then has to enable notifications again ' +
      '(Settings › Notifications).',
  },
  VIBEM_ANSWER_KEY: {
    label: 'answer button key',
    uses: 'answer buttons of notifications',
    rotate: 'The master generates a new key on next use. Answer buttons in notifications already sent stop working.',
  },
};

/** Accounts that name a secret (the "Used by" column). */
export function usedBy(
  secret: Pick<Secret, 'name' | 'used_by'>,
  accounts: readonly Pick<Account, 'name' | 'secret'>[],
): string[] {
  // The master lists every user (git providers, accounts, …; task VM-65); older masters: accounts only.
  if (secret.used_by) return secret.used_by.map((u) => u.label);
  return accounts.filter((a) => a.secret === secret.name).map((a) => `account ${a.name}`);
}

/**
 * Vault secrets: every secret (global Settings), or with `project` only the secrets scoped to that project — new and
 * replaced secrets are then scoped to it, keeping their other projects (Project Settings › Secrets, task 373). The
 * add dialog is opened by the page header (`adding`/`onAdding`) or, without them, by the card's own button.
 */
export function Secrets({
  project,
  adding,
  onAdding,
}: {
  project?: Pick<Project, 'id' | 'slug'>;
  adding?: boolean;
  onAdding?: (open: boolean) => void;
} = {}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } })).items as Secret[],
  });
  const accounts = useQuery({
    queryKey: ['accounts', 'secrets-used-by'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    staleTime: 60_000,
  });
  const projects = useProjects();
  const bySlug = new Map((projects.data ?? []).map((p) => [p.id, p.slug]));
  const [ownAdding, setOwnAdding] = useState(false);
  const open = onAdding ? Boolean(adding) : ownAdding;
  const setOpen = onAdding ?? setOwnAdding;
  const [replacing, setReplacing] = useState<Secret | null>(null);
  const [renaming, setRenaming] = useState<Secret | null>(null);
  const [removing, setRemoving] = useState<Secret | null>(null);
  const del = useMutation({
    mutationFn: (n: string) => api.ops.deleteSecret({ params: { name: n } }),
    onSuccess: () => {
      setRemoving(null);
      void qc.invalidateQueries({ queryKey: ['secrets'] });
    },
  });
  const list = project ? (q.data ?? []).filter((s) => s.project_ids.includes(project.id)) : q.data;
  const slugOf = (id: string) => bySlug.get(id) ?? id.slice(-6).toLowerCase();
  return (
    <div className="flex flex-col gap-3">
      {project ? null : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-bd bg-s2 px-3 py-2">
          <p className="max-w-[72ch] min-w-0 flex-1 text-[12px] text-tx2 max-md:basis-full">
            Vault: AES-256-GCM · values are write-only and never shown again · redacted from transcripts and logs ·
            master key <span className="font-mono">master.key</span> in the data directory (back it up with the
            database) · Export/Import moves every secret to a new master in a passphrase-encrypted file
          </p>
          <SecretsTransferButtons />
        </div>
      )}
      <Card>
        <CardHeader
          title={project ? 'Secrets of this project' : 'Secrets'}
          phone={project ? undefined : 'hidden'}
          right={
            onAdding ? (
              <span className="font-mono">{list?.length ?? ''}</span>
            ) : (
              <Button kind="primary" onClick={() => setOpen(true)}>
                <Plus size={14} aria-hidden="true" /> Add secret
              </Button>
            )
          }
        />
        {q.error ? (
          <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(q.error)}</ErrorLine>
        ) : !list ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : list.length === 0 ? (
          <p className="max-w-[calc(72ch+2rem)] px-4 py-3 text-[13px] text-tx3">
            {project
              ? 'No secrets scoped to this project. Secrets set here become environment variables of its runs.'
              : 'No secrets yet. Secrets you add here are encrypted; repos, accounts and MCP servers refer to them by name.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-[13px] max-md:block max-md:min-w-0">
              <thead className="text-[12px] text-tx3 max-md:hidden">
                <tr className="border-b border-bd">
                  <th className="px-4 py-2 font-normal">Name</th>
                  <th className="px-2 py-2 font-normal">Scope</th>
                  <th className="px-2 py-2 font-normal">Used by</th>
                  <th className="px-2 py-2 font-normal">Value</th>
                  <th className="px-2 py-2 font-normal">Updated</th>
                  <th className="px-4 py-2 font-normal">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd max-md:block">
                {list.map((s) => {
                  const system = s.name.startsWith(DEPLOY_KEY_PREFIX);
                  const keyProject = system ? bySlug.get(s.name.slice(DEPLOY_KEY_PREFIX.length)) : undefined;
                  const generated = GENERATED_SECRETS[s.name];
                  const users = generated ? [generated.uses] : usedBy(s, accounts.data ?? []);
                  return (
                    <tr key={s.name} className="align-middle max-md:flex max-md:flex-wrap max-md:items-center">
                      <td
                        className="max-w-[220px] truncate px-4 py-2 font-mono max-md:max-w-none 2xl:max-w-[320px] max-md:basis-full max-md:pb-0 max-md:whitespace-normal max-md:[overflow-wrap:anywhere]"
                        title={s.name}
                      >
                        {s.name}
                      </td>
                      <td className="px-2 py-2 max-md:pl-4">
                        <span className="flex flex-wrap gap-1">
                          {system ? (
                            <span
                              title={
                                keyProject
                                  ? "SSH deploy key of a project; show or rotate it on the project's Repos tab"
                                  : 'SSH deploy key of a project that is not on this master; nothing uses it'
                              }
                            >
                              <Pill tone="tx3" wrap>
                                {`system · deploy key of ${keyProject ?? 'a deleted project'}`}
                              </Pill>
                            </span>
                          ) : generated ? (
                            <span title="Generated by the master; Rotate replaces it with a new one">
                              <Pill tone="tx3" wrap>
                                {`system · ${generated.label}`}
                              </Pill>
                            </span>
                          ) : s.project_ids.length ? (
                            s.project_ids.map((id) => (
                              <Pill key={id} tone="blue" mono>
                                {slugOf(id)}
                              </Pill>
                            ))
                          ) : (
                            <span title="Not injected into runs; used only where a repo, account or MCP server names it">
                              <Pill tone="tx3">by name only</Pill>
                            </span>
                          )}
                        </span>
                      </td>
                      <td
                        className={`px-2 py-2 text-[12px] text-tx2 max-md:basis-full max-md:py-0 max-md:pl-4 ${
                          users.length || s.created_for ? '' : 'max-md:hidden'
                        }`}
                      >
                        {users.length ? (
                          <span className="[overflow-wrap:anywhere] md:[overflow-wrap:break-word]">
                            <span className="md:hidden">used by </span>
                            {users.join(', ')}
                          </span>
                        ) : s.created_for ? (
                          <span title="Created from a pasted value; nothing uses it any more">
                            <Pill tone="yellow">unused</Pill>
                          </span>
                        ) : (
                          <span className="text-tx3">—</span>
                        )}
                      </td>
                      <td className="px-2 py-2 font-mono text-[12px] text-tx3 max-md:hidden" aria-label="hidden value">
                        ••••••••
                      </td>
                      <td className="px-2 py-2 text-[12px] whitespace-nowrap text-tx3" title={fullTime(s.updated_at)}>
                        {ago(s.updated_at)}
                      </td>
                      <td className="px-4 py-2 max-md:ml-auto">
                        {system ? (
                          keyProject || !projects.data ? null : (
                            <span className="flex justify-end gap-1">
                              <Button square kind="danger" label={`Delete ${s.name}`} onClick={() => setRemoving(s)}>
                                <Trash2 size={14} aria-hidden="true" />
                              </Button>
                            </span>
                          )
                        ) : generated ? (
                          <span className="flex justify-end gap-1">
                            <Button onClick={() => setRemoving(s)} label={`Rotate ${s.name}`}>
                              <RotateCcw size={13} aria-hidden="true" />
                              Rotate
                            </Button>
                          </span>
                        ) : (
                          <span className="flex justify-end gap-1">
                            <Button square label={`Rename ${s.name}`} onClick={() => setRenaming(s)}>
                              <Pencil size={13} aria-hidden="true" />
                            </Button>
                            <Button onClick={() => setReplacing(s)} label={`Replace ${s.name}`}>
                              Replace
                            </Button>
                            <Button square kind="danger" label={`Delete ${s.name}`} onClick={() => setRemoving(s)}>
                              <Trash2 size={14} aria-hidden="true" />
                            </Button>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {open || replacing ? (
        <SecretDialog
          project={project}
          existing={q.data ?? []}
          replacing={replacing}
          onClose={() => {
            setOpen(false);
            setReplacing(null);
          }}
        />
      ) : null}
      {renaming ? (
        <RenameSecretDialog
          secret={renaming}
          users={usedBy(renaming, accounts.data ?? [])}
          names={(q.data ?? []).map((s) => s.name)}
          projectSlugs={renaming.project_ids.map(slugOf)}
          onClose={() => setRenaming(null)}
        />
      ) : null}
      {removing ? (
        <DeleteSecretDialog
          name={removing.name}
          users={usedBy(removing, accounts.data ?? [])}
          projectSlugs={removing.project_ids.map(slugOf)}
          projectSlug={project?.slug}
          pending={del.isPending}
          error={del.error}
          onDelete={() => del.mutate(removing.name)}
          onClose={() => {
            setRemoving(null);
            del.reset();
          }}
        />
      ) : null}
    </div>
  );
}

const andList = (items: readonly string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/**
 * Confirms deleting a secret (or rotating a generated one). It names everything that loses the secret: its users
 * (VM-2190) and the projects whose runs get it as an environment variable (VM-2558); either needs a tick. The secret is
 * deleted as a whole, so a project's page (`projectSlug`) says which other projects lose it too.
 */
export function DeleteSecretDialog({
  name,
  users,
  projectSlugs,
  projectSlug,
  pending,
  error,
  onDelete,
  onClose,
}: {
  name: string;
  users: readonly string[];
  projectSlugs: readonly string[];
  projectSlug?: string | undefined;
  pending: boolean;
  error: unknown;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const generated = GENERATED_SECRETS[name];
  const verb = generated ? 'Rotate' : 'Delete';
  const inUse = users.length > 0 || projectSlugs.length > 0;
  const others = projectSlug ? projectSlugs.filter((s) => s !== projectSlug) : [];
  const loss = [
    ...(users.length ? ['what uses it fails'] : []),
    ...(projectSlugs.length ? ['new runs start without it'] : []),
  ].join(' and ');
  return (
    <Dialog
      title={`${verb} ${name}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={pending || (inUse && !confirmed && !generated)} onClick={onDelete}>
            {verb}
          </Button>
        </>
      }
    >
      {generated ? (
        <p>{generated.rotate}</p>
      ) : inUse ? (
        <div className="flex flex-col gap-3 [overflow-wrap:anywhere]">
          {users.length ? (
            <div>
              <p>{`${users.length === 1 ? 'This user stops' : `These ${users.length} users stop`} working until it is set again:`}</p>
              <ul className="mt-1 max-h-48 list-disc overflow-y-auto pl-5" aria-label="Used by">
                {users.map((u) => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {projectSlugs.length ? (
            <p>
              {`Runs of ${andList(projectSlugs)} get it as `}
              <span className="font-mono">{`$${name}`}</span>.
            </p>
          ) : null}
          {others.length ? (
            <p className="text-yellow">
              {`This deletes it for every project, not only ${projectSlug}: ${andList(others)} ${others.length === 1 ? 'loses' : 'lose'} it too.`}
            </p>
          ) : null}
          <label className="flex items-start gap-2 max-md:min-h-11">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>{`Delete it anyway: ${loss} until a secret named ${name} is set again`}</span>
          </label>
        </div>
      ) : (
        <p>Nothing uses this secret.</p>
      )}
      {error ? <ErrorLine className="mt-2">{errorMessage(error)}</ErrorLine> : null}
    </Dialog>
  );
}

/**
 * Renames a secret (task VM-105): the master moves the value and every reference (settings, accounts, git providers,
 * repos, automations, MCP servers) in one transaction, or refuses and names what cannot follow. Runs of its projects
 * get the new environment variable name.
 */
function RenameSecretDialog({
  secret,
  users,
  names,
  projectSlugs,
  onClose,
}: {
  secret: Secret;
  users: string[];
  names: readonly string[];
  projectSlugs: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState(secret.name);
  const save = useMutation({
    mutationFn: () =>
      api.ops.patchSecret(
        { params: { name: secret.name }, body: { name: name.trim() } },
        { ifVersion: secret.version },
      ),
    onSuccess: () => {
      // The references moved too: everything that shows a secret name reloads.
      for (const key of ['secrets', 'accounts', 'config', 'git', 'mcp', 'automations', 'projects']) {
        void qc.invalidateQueries({ queryKey: [key] });
      }
      onClose();
    },
  });
  const next = name.trim();
  const taken = next !== secret.name && names.includes(next);
  const reserved = next.toUpperCase().startsWith(DEPLOY_KEY_PREFIX);
  const valid = SECRET_NAME.test(next) && !reserved;
  const ok = valid && !taken && next !== secret.name;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  const envName = `$${valid ? next : secret.name}`;
  return (
    <Dialog
      title="Rename secret"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Rename
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-[12px] text-tx3">
          Current name <span className="font-mono text-[13px] [overflow-wrap:anywhere] text-tx">{secret.name}</span>
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">New name</span>
          <input
            aria-label="New secret name"
            value={name}
            autoFocus
            maxLength={128}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={next !== '' && (!valid || taken)}
            className={`${field} font-mono`}
            autoComplete="off"
          />
          {taken ? (
            <span className="text-[12px] text-red">Another secret has this name.</span>
          ) : reserved ? (
            <span className="text-[12px] text-red">
              {DEPLOY_KEY_PREFIX}* names are reserved for project deploy keys.
            </span>
          ) : next && !valid ? (
            <span className="text-[12px] text-red">Letters, digits and _ ; not starting with a digit.</span>
          ) : null}
        </label>
        <p className="text-[12px] [overflow-wrap:anywhere] text-tx2">
          {users.length
            ? `These follow the new name in the same step: ${users.join(', ')}.`
            : 'Nothing refers to it by name yet.'}{' '}
          The value stays as it is.
        </p>
        {projectSlugs.length ? (
          <p className="text-[12px] [overflow-wrap:anywhere] text-yellow">
            {`Runs of ${projectSlugs.join(', ')} get it as ${envName} from now on; scripts that read $${secret.name} need the new name.`}
          </p>
        ) : null}
        {save.error ? (
          <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{errorMessage(save.error)}</ErrorLine>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Add or replace a secret: name (fixed when replacing), write-only value, scope (global or projects). */
export function SecretDialog({
  project,
  existing,
  replacing,
  initialName,
  onClose,
}: {
  project: Pick<Project, 'id' | 'slug'> | undefined;
  existing: readonly Secret[];
  replacing: Secret | null;
  /** A name to start with (a project's missing secret, VM-1518). */
  initialName?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const projects = useProjects();
  const [name, setName] = useState(replacing?.name ?? initialName ?? '');
  const [value, setValue] = useState('');
  const [scoped, setScoped] = useState<string[]>(replacing?.project_ids ?? []);
  const [scopeTouched, setScopeTouched] = useState(false);
  const changeScope = (ids: string[]) => {
    setScoped(ids);
    setScopeTouched(true);
  };
  const current = existing.find((s) => s.name === name);
  // The API keeps the projects when they are left out. That is right only for a typed name that happens to exist, with
  // a scope nobody touched; otherwise what the dialog shows is sent, an empty list too (VM-2464).
  const keepsScope = !project && !replacing && !scopeTouched;
  const put = useMutation({
    mutationFn: () => {
      const project_ids = project ? [...new Set([...(current?.project_ids ?? []), project.id])] : scoped;
      return api.ops.putSecret({ body: { name, value, ...(keepsScope ? {} : { project_ids }) } });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['secrets'] });
      onClose();
    },
  });
  const reserved = name.toUpperCase().startsWith(DEPLOY_KEY_PREFIX);
  const validName = SECRET_NAME.test(name) && !reserved;
  // A typed name that breaks the rule turns the field and the hint red (VM-427), like the other dialogs.
  const badName = name !== '' && !reserved && !SECRET_NAME.test(name);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (validName && value && !put.isPending) put.mutate();
  };
  const others = (projects.data ?? []).filter((p) => !scoped.includes(p.id));
  return (
    <Dialog
      title={replacing ? `Replace ${replacing.name}` : 'Add secret'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!validName || !value || put.isPending} onClick={() => submit()}>
            {current ? 'Replace' : 'Save secret'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name (env variable in runs)</span>
          <input
            aria-label="Secret name"
            value={name}
            readOnly={Boolean(replacing)}
            autoFocus={!replacing}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. GH_TOKEN"
            aria-invalid={badName || reserved}
            className={`${badName || reserved ? field.replace('border-bd', 'border-red') : field} font-mono read-only:bg-s2`}
            autoComplete="off"
          />
          <span className={`text-[12px] ${badName ? 'text-red' : 'text-tx3'}`} role={badName ? 'alert' : undefined}>
            {badName ? 'Not a valid name: ' : ''}Letters, digits and _ ; not starting with a digit.
          </span>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Value</span>
          <input
            aria-label="Secret value"
            type="password"
            value={value}
            autoFocus={Boolean(replacing)}
            onChange={(e) => setValue(e.target.value)}
            className={`${field} font-mono`}
            autoComplete="new-password"
          />
          <span className="text-[12px] text-tx3">Write-only: after saving it can be replaced, never read back.</span>
        </label>
        {project ? null : (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-[12px] text-tx3">Scope</legend>
            <p className="text-[12px] text-tx2">
              {scoped.length
                ? 'Injected as an environment variable into the runs of:'
                : keepsScope && current?.project_ids.length
                  ? `Stays with the runs of ${current.project_ids.map((id) => projects.data?.find((p) => p.id === id)?.slug ?? id.slice(-6)).join(', ')}. Projects chosen here replace them.`
                  : 'By name only — stays on the master; repos, accounts and MCP servers refer to it. Add projects to inject it into their runs.'}
            </p>
            <span className="flex flex-wrap items-center gap-1.5">
              {scoped.map((id) => (
                <span
                  key={id}
                  className="inline-flex h-7 items-center gap-1 rounded bg-s3 pr-1 pl-2 font-mono text-[12px] text-tx2"
                >
                  {projects.data?.find((p) => p.id === id)?.slug ?? id.slice(-6)}
                  <button
                    type="button"
                    aria-label={`Remove ${projects.data?.find((p) => p.id === id)?.slug ?? id}`}
                    className="inline-flex size-5 items-center justify-center rounded hover:bg-s2"
                    onClick={() => changeScope(scoped.filter((x) => x !== id))}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
              {others.length ? (
                <select
                  aria-label="Add a project"
                  value=""
                  onChange={(e) => e.target.value && changeScope([...scoped, e.target.value])}
                  className="h-7 rounded border border-bd bg-s1 px-1.5 text-[12px] text-tx2 max-md:h-11"
                >
                  <option value="">+ project</option>
                  {others.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.slug}
                    </option>
                  ))}
                </select>
              ) : null}
            </span>
          </fieldset>
        )}
        {put.error ? (
          <ErrorLine className="text-[12px]">{errorMessage(put.error)}</ErrorLine>
        ) : reserved ? (
          <p className="text-[12px] text-red">{DEPLOY_KEY_PREFIX}* names are reserved for project deploy keys.</p>
        ) : current && !replacing ? (
          <p className="text-[12px] text-yellow">{`Replaces the stored value of ${name}.`}</p>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

const EXPIRY = [
  { key: 'never', label: 'Never', days: null },
  { key: '30', label: '30 days', days: 30 },
  { key: '90', label: '90 days', days: 90 },
] as const;

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Owner and controller API tokens; the create dialog is opened by the page header (`creating`/`onCreating`). */
export function Tokens({ creating, onCreating }: { creating: boolean; onCreating: (open: boolean) => void }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: TOKENS_KEY,
    queryFn: async () => (await api.ops.listTokens({ query: { limit: 200 } })).items as ApiToken[],
  });
  const projects = useProjects();
  const [created, setCreated] = useState<ApiTokenCreated | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [renaming, setRenaming] = useState<ApiToken | null>(null);
  const [copied, copy, resetCopied] = useCopied();
  const revoke = useMutation({
    mutationFn: (id: string) => api.ops.deleteToken({ params: { id } }),
    onSuccess: (_r, id) => {
      setRevoking(null);
      // A revoked token's shown-once value is useless now: drop its banner (task 401).
      setCreated((c) => (c?.token.id === id ? null : c));
      void qc.invalidateQueries({ queryKey: ['tokens'] });
    },
  });
  // Run, node and join tokens are minted by the system; the owner manages owner and controller tokens here.
  const shown = (q.data ?? []).filter((t) => t.scope === 'owner' || t.scope.startsWith('controller:'));
  const scopeLabel = (s: string) => tokenScopeLabel(s, projects.data ?? []);
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader
          title="API tokens"
          phone="hidden"
          right={<span className="max-md:hidden">run and node tokens are issued automatically and not listed</span>}
        />
        {created ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-bd bg-[color-mix(in_srgb,var(--ac)_8%,transparent)] px-4 py-2.5">
            <span className="text-[13px] font-semibold">{`Copy “${created.token.name}” now — shown once:`}</span>
            <input
              id="new-token-secret"
              aria-label="New token"
              readOnly
              value={created.secret}
              onFocus={(e) => e.currentTarget.select()}
              className="h-8 min-w-0 flex-1 basis-60 rounded-md border border-bd bg-bg px-2.5 font-mono text-[12px] max-md:h-11"
            />
            <Button label="Copy token" onClick={() => copy(created.secret, 'new-token-secret')}>
              <Copy size={14} aria-hidden="true" />
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button square label="Dismiss" onClick={() => setCreated(null)}>
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
        ) : null}
        {q.error ? (
          <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(q.error)}</ErrorLine>
        ) : !q.data ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : shown.length === 0 ? (
          <Note>No owner or controller tokens yet. Create one for the vibem CLI on another machine.</Note>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px] max-md:block">
              <thead className="text-[12px] text-tx3 max-md:hidden">
                <tr className="border-b border-bd">
                  <th className="px-4 py-2 font-normal">Name</th>
                  <th className="px-2 py-2 font-normal">Scope</th>
                  <th className="px-2 py-2 font-normal">Created</th>
                  <th className="px-2 py-2 font-normal">Last used</th>
                  <th className="px-2 py-2 font-normal">Expires</th>
                  <th className="px-4 py-2 font-normal">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd max-md:block">
                {shown.map((t) => (
                  <tr
                    key={t.id}
                    className="align-middle max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3"
                  >
                    <td
                      className="max-w-[240px] truncate px-4 py-2 font-semibold max-md:max-w-none max-md:basis-full max-md:pb-0 max-md:whitespace-normal max-md:[overflow-wrap:anywhere]"
                      title={t.name}
                    >
                      {t.name}
                    </td>
                    {/* A controller scope names its project ("Controller of <name>"): it wraps in a narrow cell so a long
                        name never pushes the row's actions past the card (VM-1201). */}
                    <td className="max-w-[180px] px-2 py-2 max-md:max-w-none max-md:pr-0 max-md:pl-4">
                      <Pill tone={t.scope === 'owner' ? 'ac' : 'blue'} wrap title={scopeLabel(t.scope)}>
                        {scopeLabel(t.scope)}
                      </Pill>
                    </td>
                    <td
                      className="px-2 py-2 font-mono text-[12px] text-tx2 max-md:hidden"
                      title={fullTime(t.created_at)}
                    >
                      {day(t.created_at)}
                    </td>
                    {/* Phones: 16 px like the name and the pill when a long scope pushes it to its own line (VM-1209);
                        beside the pill the gap stays 0 + 12 + 16 px (the pill cell has no right padding there). */}
                    <td
                      className="px-2 py-2 text-[12px] text-tx2 max-md:pl-4"
                      title={t.last_used_at ? fullTime(t.last_used_at) : undefined}
                    >
                      {t.last_used_at ? `used ${ago(t.last_used_at)}` : 'never used'}
                    </td>
                    <td className="px-2 py-2 font-mono text-[12px] text-tx2 max-md:hidden">
                      {t.expires_at ? day(t.expires_at) : 'never'}
                    </td>
                    <td className="px-4 py-2 text-right max-md:ml-auto">
                      <span className="flex justify-end gap-1">
                        <Button square label={`Rename ${t.name || 'token'}`} onClick={() => setRenaming(t)}>
                          <Pencil size={13} aria-hidden="true" />
                        </Button>
                        <Button kind="danger" onClick={() => setRevoking(t)}>
                          Revoke
                        </Button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {creating ? (
        <CreateTokenDialog
          onClose={() => onCreating(false)}
          onCreated={(t) => {
            setCreated(t);
            resetCopied();
            onCreating(false);
          }}
        />
      ) : null}
      {renaming ? <RenameTokenDialog token={renaming} onClose={() => setRenaming(null)} /> : null}
      {revoking ? (
        <Dialog
          title={`Revoke “${revoking.name}”?`}
          onClose={() => setRevoking(null)}
          actions={
            <>
              <Button onClick={() => setRevoking(null)}>Cancel</Button>
              <Button kind="danger" disabled={revoke.isPending} onClick={() => revoke.mutate(revoking.id)}>
                Revoke
              </Button>
            </>
          }
        >
          <p>Clients using this token get 401 at once.</p>
          {revoke.error ? <ErrorLine className="mt-2">{errorMessage(revoke.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

/** Renames an API token (task VM-105): the display name only; clients keep using the same token. */
function RenameTokenDialog({ token, onClose }: { token: ApiToken; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(token.name);
  const save = useMutation({
    mutationFn: () =>
      api.ops.patchToken({ params: { id: token.id }, body: { name: name.trim() } }, { ifVersion: token.version }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['tokens'] });
      onClose();
    },
  });
  const ok = name.trim().length > 0 && name.trim() !== token.name;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ok && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      title="Rename token"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!ok || save.isPending} onClick={() => submit()}>
            Rename
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">New name</span>
          <input
            aria-label="New token name"
            value={name}
            maxLength={100}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            className={field}
          />
        </label>
        <p className="text-[12px] text-tx3">Only the label changes; clients keep using the same token and scope.</p>
        {save.error ? <ErrorLine className="text-[12px]">{errorMessage(save.error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/**
 * Readable label of an owner or controller token scope (VM-1829): 'Owner', 'Controller' (the global one, VM-1599),
 * 'Controller of <project name>' — the same words in the token table and the Create token scope picker.
 */
export function tokenScopeLabel(scope: string, projects: readonly Pick<Project, 'id' | 'name'>[]): string {
  if (scope === 'owner') return 'Owner';
  if (!scope.startsWith('controller:')) return scope;
  const subject = scope.slice('controller:'.length);
  if (subject === 'global') return 'Controller';
  return `Controller of ${projects.find((p) => p.id === subject)?.name ?? subject.slice(-6)}`;
}

function CreateTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (t: ApiTokenCreated) => void }) {
  const qc = useQueryClient();
  const projects = useProjects();
  const [name, setName] = useState('');
  const [scope, setScope] = useState('owner');
  const [expiry, setExpiry] = useState<(typeof EXPIRY)[number]['key']>('never');
  const create = useMutation({
    mutationFn: () => {
      const days = EXPIRY.find((e) => e.key === expiry)?.days ?? null;
      return api.ops.createToken({
        body: {
          name: name.trim(),
          scope,
          ...(days ? { expires_at: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
        },
      }) as Promise<ApiTokenCreated>;
    },
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ['tokens'] });
      onCreated(t);
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (name.trim() && !create.isPending) create.mutate();
  };
  return (
    <Dialog
      title="Create token"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!name.trim() || create.isPending} onClick={() => submit()}>
            Create
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input
            aria-label="Token name"
            value={name}
            maxLength={100}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. laptop CLI"
            className={field}
          />
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Scope</span>
            <select aria-label="Token scope" value={scope} onChange={(e) => setScope(e.target.value)} className={field}>
              {['owner', 'controller:global', ...(projects.data ?? []).map((p) => `controller:${p.id}`)].map((s) => (
                <option key={s} value={s}>
                  {tokenScopeLabel(s, projects.data ?? [])}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Expires</span>
            <select
              aria-label="Token expiry"
              value={expiry}
              onChange={(e) => setExpiry(e.target.value as typeof expiry)}
              className={field}
            >
              {EXPIRY.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-[12px] text-tx3">The token is shown once after creating it; store it where you need it.</p>
        {create.error ? <ErrorLine className="text-[12px]">{errorMessage(create.error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
