/**
 * Settings › Git (task 324, SPEC §17.33): the master's git provider with its capability badges, a connection test for
 * generic http(s) remotes with a vault credential picker, and the pinned SSH host keys (accept a changed key, forget a
 * host). The provider itself is chosen when the master is deployed (env); per-project SSH deploy keys live on each
 * project's Repos tab.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { GitProviderInfo, GitRemoteTestResult, KnownHost, Secret } from '@vibem/shared';
import { Check, PlugZap, ShieldAlert, Trash2, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { SECRETS_KEY } from './GlobalSettings.js';

export const GIT_PROVIDER_KEY = ['git', 'provider'] as const;
export const KNOWN_HOSTS_KEY = ['git', 'known-hosts'] as const;

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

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
  none: 'No git provider',
};

export function useGitProvider() {
  return useQuery({
    queryKey: GIT_PROVIDER_KEY,
    queryFn: () => api.ops.getGitProvider({}) as Promise<GitProviderInfo>,
    staleTime: 60_000,
  });
}

export function GitSettings() {
  return (
    <div className="flex flex-col gap-3">
      <ProviderCard />
      <TestRemote />
      <KnownHosts />
    </div>
  );
}

function ProviderCard() {
  const q = useGitProvider();
  const p = q.data;
  return (
    <Card>
      <CardHeader
        title="Git provider"
        right={
          <span className="flex items-center gap-1.5">
            <Pill tone="tx3">owner-only</Pill>
            {p ? <Pill tone={p.ok ? 'green' : 'red'}>{p.ok ? 'reachable' : 'unreachable'}</Pill> : null}
          </span>
        }
      />
      {q.error ? (
        <p className="px-4 py-3 text-[13px] text-red">{errorMessage(q.error)}</p>
      ) : !p ? (
        <Note>Loading…</Note>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="font-[650]">{PROVIDER_LABEL[p.kind] ?? p.kind}</span>
            {p.url ? <span className="font-mono text-[12px] [overflow-wrap:anywhere] text-tx2">{p.url}</span> : null}
            {p.owner ? <span className="text-[12px] text-tx3">{`owner ${p.owner}`}</span> : null}
            {p.version ? <span className="text-[12px] text-tx3">{`v${p.version}`}</span> : null}
          </div>
          {p.error ? <p className="text-red [overflow-wrap:anywhere]">{p.error}</p> : null}
          <ul className="flex flex-wrap gap-1.5" aria-label="Capabilities">
            {CAPABILITIES.map((c) => {
              const on = p.capabilities[c.key];
              return (
                <li key={c.key}>
                  <span
                    title={`${c.hint}${on ? '' : ' (not with this provider)'}`}
                    className={`inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[12px] ${
                      on ? 'border-bd text-tx' : 'border-dashed border-bd text-tx3'
                    }`}
                  >
                    {on ? (
                      <Check size={12} aria-hidden="true" className="text-green" />
                    ) : (
                      <X size={12} aria-hidden="true" />
                    )}
                    {c.label}
                    <span className="sr-only">{on ? '(yes)' : '(no)'}</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <p className="text-[12px] text-tx3">
            Any other git remote works too (GitHub, GitLab, Forgejo, a plain server): give the repo a remote URL with a
            vault credential or use the project&apos;s SSH deploy key. Such remotes are{' '}
            {p.poll_minutes > 0
              ? `polled for external pushes every ${p.poll_minutes} min`
              : 'not polled (git.poll_minutes is 0)'}{' '}
            and merged by the node. The provider is chosen when the master is deployed (VIBEM_GIT_PROVIDER,
            VIBEM_GITEA_URL).
          </p>
        </div>
      )}
    </Card>
  );
}

function TestRemote() {
  const [remote, setRemote] = useState('');
  const [credential, setCredential] = useState('');
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } as never })).items as Secret[],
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
    if (remote.trim() && !ssh) test.mutate();
  };
  const r = test.data;
  return (
    <Card>
      <CardHeader title="Test a remote" />
      <form
        className="grid grid-cols-[minmax(0,1fr)_220px_auto] items-end gap-2 px-4 py-3 max-md:grid-cols-1"
        onSubmit={submit}
      >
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
            {(secrets.data ?? [])
              .filter((s) => !s.name.toUpperCase().startsWith('VIBEM_DEPLOY_KEY_'))
              .map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                </option>
              ))}
          </select>
        </label>
        <Button type="submit" kind="primary" disabled={!remote.trim() || ssh || test.isPending}>
          <PlugZap size={14} aria-hidden="true" />
          {test.isPending ? 'Testing…' : 'Test connection'}
        </Button>
      </form>
      <div className="px-4 pb-3 text-[13px]" aria-live="polite">
        {ssh ? (
          <p className="text-tx3">
            SSH remotes connect with a project&apos;s deploy key: add the key from the project&apos;s Repos tab on the
            remote; the host key is pinned on the first run.
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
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
    </Card>
  );
}

function KnownHosts() {
  const qc = useQueryClient();
  const [forget, setForget] = useState<string | null>(null);
  const q = useQuery({
    queryKey: KNOWN_HOSTS_KEY,
    queryFn: async () => (await api.ops.listKnownHosts({ query: { limit: 200 } as never })).items as KnownHost[],
  });
  const done = () => void qc.invalidateQueries({ queryKey: KNOWN_HOSTS_KEY });
  const accept = useMutation({
    mutationFn: (host: string) => api.ops.acceptKnownHost({ params: { host } }),
    onSuccess: done,
  });
  const del = useMutation({
    mutationFn: (host: string) => api.ops.deleteKnownHost({ params: { host } }),
    onSuccess: () => {
      setForget(null);
      done();
    },
  });
  return (
    <Card>
      <CardHeader title="SSH host keys" right={<span className="font-mono">{q.data?.length ?? ''}</span>} />
      {q.error ? (
        <p className="px-4 py-3 text-[13px] text-red">{errorMessage(q.error)}</p>
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : q.data.length === 0 ? (
        <Note>No SSH host pinned yet — hosts are pinned on the first run that uses an ssh remote.</Note>
      ) : (
        <ul className="divide-y divide-bd">
          {q.data.map((h) => (
            <li key={h.host} className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 font-mono text-[13px] [overflow-wrap:anywhere]">{h.host}</span>
                {h.pending_keys ? (
                  <Pill tone="red">
                    <ShieldAlert size={12} aria-hidden="true" /> key changed
                  </Pill>
                ) : (
                  <Pill tone="tx3">{`pinned ${ago(h.pinned_at)}`}</Pill>
                )}
                {h.pending_keys ? (
                  <Button kind="danger" disabled={accept.isPending} onClick={() => accept.mutate(h.host)}>
                    Accept new key
                  </Button>
                ) : null}
                <Button kind="danger" label={`Forget ${h.host}`} onClick={() => setForget(h.host)}>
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
      {accept.error ? <p className="px-4 pb-3 text-[13px] text-red">{errorMessage(accept.error)}</p> : null}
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
          {del.error ? <p className="mt-2 text-red">{errorMessage(del.error)}</p> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
