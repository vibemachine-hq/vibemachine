/**
 * Accounts › "+ Account" (task 527, owner M5.5 feedback): one wizard, no detour through Settings › Secrets.
 * 1. Method — Claude: paste a setup token; Codex: device login on a node; Anthropic / OpenAI API key.
 * 2. Details — name (prefilled), the token/key (sent as `credential`; the master stores it as `VIBEM_ACCOUNT_<NAME>`)
 *    or the node; Advanced: an existing vault secret instead, pool priority, allowed projects.
 * 3. Test (optional) — the limits refresh of task 541: one tiny call, the account's bars fill from the provider.
 * A Codex device login continues in the device-login dialog. {@link CredentialDialog} is the same paste step for a
 * re-login of a vault account (`PATCH credential`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, AccountKind, AccountRefreshResult, Node, Provider } from '@vibem/shared';
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { useProjectMap } from '../ui/projects.js';
import { CopyRow, DeviceLoginDialog } from './AccountLogins.js';
import { Button, Dialog } from './controls.js';
import { useNodeList } from './NodesPage.js';

export type Credential = 'secret' | 'node';

/** Which credential kinds an account may use (API.md /accounts). */
export function credentialOptions(provider: Provider, kind: AccountKind): Credential[] {
  if (kind === 'api_key') return ['secret'];
  if (provider === 'codex') return ['node'];
  return ['secret', 'node'];
}

export type Method = 'claude-token' | 'codex-device' | 'anthropic-key' | 'openai-key';

export const METHODS: Record<
  Method,
  { provider: Provider; kind: AccountKind; title: string; hint: string; field?: string; placeholder?: string }
> = {
  'claude-token': {
    provider: 'claude',
    kind: 'subscription',
    title: 'Claude subscription',
    hint: 'Paste a setup token — one token, valid on every node.',
    field: 'Setup token',
    placeholder: 'sk-ant-oat01-…',
  },
  'codex-device': {
    provider: 'codex',
    kind: 'subscription',
    title: 'Codex subscription',
    hint: 'Device login on a node — you confirm a code in the browser.',
  },
  'anthropic-key': {
    provider: 'claude',
    kind: 'api_key',
    title: 'Anthropic API key',
    hint: 'Pay-as-you-go key for Claude.',
    field: 'API key',
    placeholder: 'sk-ant-api03-…',
  },
  'openai-key': {
    provider: 'codex',
    kind: 'api_key',
    title: 'OpenAI API key',
    hint: 'Pay-as-you-go key for Codex.',
    field: 'API key',
    placeholder: 'sk-proj-…',
  },
};

/** `<provider>-main`, then `-2`, `-3`… — the first name no account has (API keys: `<provider>-key`). */
export function suggestName(method: Method, taken: readonly string[]): string {
  const m = METHODS[method];
  const base = `${m.provider}-${m.kind === 'api_key' ? 'key' : 'main'}`;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** The request body of the wizard's create call. */
export function createBody(input: {
  method: Method;
  name: string;
  credential: string;
  existingSecret: string;
  priority: string;
  projects: readonly string[];
}): {
  provider: Provider;
  name: string;
  kind: AccountKind;
  credential?: string;
  secret?: string;
  priority?: number;
  allowed_projects?: string[];
} {
  const m = METHODS[input.method];
  const priority = input.priority.trim() === '' ? undefined : Number(input.priority);
  return {
    provider: m.provider,
    name: input.name.trim(),
    kind: m.kind,
    ...(m.field
      ? input.existingSecret
        ? { secret: input.existingSecret }
        : { credential: input.credential.trim() }
      : {}),
    ...(priority !== undefined && Number.isInteger(priority) ? { priority } : {}),
    ...(input.projects.length ? { allowed_projects: [...input.projects] } : {}),
  };
}

const field = 'h-9 w-full rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx max-md:h-11';

type Step = 'method' | 'details' | 'test';

export function AddAccountDialog({ onClose, onCreated }: { onClose: () => void; onCreated?: (a: Account) => void }) {
  const qc = useQueryClient();
  const [step, setStep] = useState<Step>('method');
  const [method, setMethod] = useState<Method>('claude-token');
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const [name, setName] = useState('');
  const [credential, setCredential] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [existingSecret, setExistingSecret] = useState('');
  const [priority, setPriority] = useState('');
  const [projects, setProjects] = useState<string[]>([]);
  const [nodeId, setNodeId] = useState('');
  const [created, setCreated] = useState<Account | null>(null);
  const [device, setDevice] = useState<{ account: Account; node: Node } | null>(null);
  const m = METHODS[method];
  const nodes = useNodeList();
  const ready = (nodes.data ?? []).filter((n) => n.status === 'ready');
  const node = ready.find((n) => n.id === nodeId) ?? ready[0];
  const secrets = useQuery({
    queryKey: ['secrets', 'account-picker'],
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } })).items as { name: string }[],
    enabled: advanced && !!m.field,
  });
  const secretNames = (secrets.data ?? []).map((s) => s.name).filter((n) => !n.startsWith('VIBEM_DEPLOY_KEY_'));
  const projectMap = useProjectMap();

  const create = useMutation({
    mutationFn: () =>
      api.ops.createAccount({
        body: createBody({ method, name, credential, existingSecret, priority, projects }),
      }) as Promise<Account>,
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      onCreated?.(a);
      setCredential('');
      if (method === 'codex-device' && node) setDevice({ account: a, node });
      else {
        setCreated(a);
        setStep('test');
      }
    },
  });

  if (device) return <DeviceLoginDialog {...device} onClose={onClose} />;

  const chooseMethod = (next: Method) => {
    setMethod(next);
    setName(
      suggestName(
        next,
        (accounts.data ?? []).map((a) => a.name),
      ),
    );
    setStep('details');
  };
  const needsCredential = !!m.field && !existingSecret;
  const valid =
    name.trim().length > 0 &&
    (!needsCredential || credential.trim().length > 0) &&
    (method !== 'codex-device' || !!node);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (valid && !create.isPending) create.mutate();
  };

  if (step === 'test' && created) return <TestStep account={created} onClose={onClose} />;

  if (step === 'method') {
    return (
      <Dialog title="Add a provider account" onClose={onClose} actions={<Button onClick={onClose}>Cancel</Button>}>
        <p className="mb-3 text-[13px] text-tx2">How does this account sign in?</p>
        <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1" role="list">
          {(Object.keys(METHODS) as Method[]).map((k) => (
            <button
              key={k}
              type="button"
              role="listitem"
              onClick={() => chooseMethod(k)}
              className="flex min-h-[72px] flex-col items-start gap-1 rounded-md border border-bd bg-s2 px-3 py-2.5 text-left hover:border-ac hover:bg-s3"
            >
              <span className="text-[13px] font-[650] text-tx">{METHODS[k].title}</span>
              <span className="text-[12px] text-tx3">{METHODS[k].hint}</span>
            </button>
          ))}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={`Add ${m.title}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={() => setStep('method')}>Back</Button>
          <Button kind="primary" disabled={!valid || create.isPending} onClick={() => submit()}>
            {create.isPending ? 'Adding…' : method === 'codex-device' ? 'Add and log in' : 'Add account'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {method === 'claude-token' ? (
          <div className="flex flex-col gap-1.5 text-[12px] text-tx2">
            <span>
              On any computer with Claude Code, run this and sign in with the subscription; it prints a long-lived
              token:
            </span>
            <CopyRow value="claude setup-token" id="setup-token-cmd" label="Command" />
          </div>
        ) : null}
        {m.field && !existingSecret ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">{m.field}</span>
            <input
              className={`${field} font-mono`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={credential}
              placeholder={m.placeholder}
              autoFocus
              onChange={(e) => setCredential(e.target.value)}
            />
            <span className="text-[12px] text-tx3">
              Stored encrypted in the vault for this account only — never shown again.
            </span>
          </label>
        ) : null}
        {method === 'codex-device' ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Log in on node</span>
            {ready.length ? (
              <select className={field} value={node?.id ?? ''} onChange={(e) => setNodeId(e.target.value)}>
                {ready.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[12px] text-red">
                {nodes.isPending ? 'Loading nodes…' : 'No ready node — start or join one first.'}
              </span>
            )}
            <span className="text-[12px] text-tx3">
              Codex logins rotate their tokens, so each node logs in once (more nodes: Accounts › Logins per node).
            </span>
          </label>
        ) : null}
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input className={`${field} font-mono`} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <details open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
          <summary className="cursor-pointer text-[12px] text-tx2 select-none max-md:min-h-11 max-md:content-center">
            Advanced
          </summary>
          <div className="mt-2 flex flex-col gap-3">
            {m.field ? (
              <label className="flex flex-col gap-1">
                <span className="text-[12px] text-tx3">Use an existing vault secret instead</span>
                <select
                  className={`${field} font-mono`}
                  value={existingSecret}
                  onChange={(e) => setExistingSecret(e.target.value)}
                  aria-label="Existing vault secret"
                >
                  <option value="">None — store the pasted {m.field?.toLowerCase()}</option>
                  {secretNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx3">Priority in the pool (lower is used first; default 0)</span>
              <input
                className={`${field} font-mono`}
                inputMode="numeric"
                value={priority}
                placeholder="0"
                onChange={(e) => setPriority(e.target.value.replace(/[^\d-]/g, ''))}
              />
            </label>
            <fieldset className="flex flex-col gap-1">
              <legend className="mb-1 text-[12px] text-tx3">Projects (none checked = all projects)</legend>
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {[...projectMap.values()]
                  .filter((p) => !p.internal)
                  .map((p) => (
                    <label key={p.id} className="flex min-w-0 items-center gap-2 text-[13px] max-md:min-h-11">
                      <input
                        type="checkbox"
                        checked={projects.includes(p.id)}
                        onChange={(e) =>
                          setProjects((cur) => (e.target.checked ? [...cur, p.id] : cur.filter((x) => x !== p.id)))
                        }
                      />
                      <span className="truncate">{p.name}</span>
                    </label>
                  ))}
              </div>
            </fieldset>
          </div>
        </details>
        {create.error ? <p className="text-[12px] text-red">{errorMessage(create.error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** Step 3: the optional test call (task 541), or Done. */
function TestStep({ account, onClose }: { account: Account; onClose: () => void }) {
  const qc = useQueryClient();
  const test = useMutation({
    mutationFn: () =>
      api.ops.refreshAccountLimits({ params: { id: account.id }, body: {} }) as Promise<AccountRefreshResult>,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['accounts'] }),
  });
  const r = test.data;
  let outcome: ReactNode = null;
  if (test.error) outcome = <p className="text-[12px] text-red">{errorMessage(test.error)}</p>;
  else if (r?.status === 'failed')
    outcome = <p className="text-[12px] text-red">{`The test call failed on ${r.node_name}: ${r.reason ?? ''}`}</p>;
  else if (r)
    outcome = (
      <p role="status" className="text-[12px] font-semibold text-green">
        {`Works — ${r.node_name} got an answer.`}
        {r.windows.length
          ? ` ${r.windows.map((w) => `${w.name.replace(/_/g, ' ')} ${Math.round(w.utilization * 100)} %`).join(' · ')}`
          : ''}
      </p>
    );
  return (
    <Dialog
      title={`${account.name} added`}
      onClose={onClose}
      actions={
        <>
          <Button disabled={test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? 'Testing…' : r ? 'Test again' : 'Test'}
          </Button>
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[13px] text-tx2">
        <p>
          Runs can use it now. <strong className="text-tx">Test</strong> makes one tiny call (cheapest model, low
          effort, &ldquo;reply OK&rdquo;) and shows the limits the provider reports — a very small part of the
          account&rsquo;s limit.
        </p>
        {outcome}
      </div>
    </Dialog>
  );
}

/**
 * Re-login of a vault account (task 527): paste a fresh token/key; the master replaces the secret's value and sets the
 * account back to ok. Then the same optional test.
 */
export function CredentialDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const qc = useQueryClient();
  const [value, setValue] = useState('');
  const [done, setDone] = useState<Account | null>(null);
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateAccount(
        { params: { id: account.id }, body: { credential: value.trim() } },
        { ifVersion: account.version },
      ) as Promise<Account>,
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      setValue('');
      setDone(a);
    },
  });
  if (done) return <TestStep account={done} onClose={onClose} />;
  const claude = account.provider === 'claude' && account.kind === 'subscription';
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (value.trim() && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      title={`Re-login ${account.name}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!value.trim() || save.isPending} onClick={() => submit()}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {claude ? (
          <div className="flex flex-col gap-1.5 text-[12px] text-tx2">
            <span>Create a fresh token with Claude Code and paste it below:</span>
            <CopyRow value="claude setup-token" id="relogin-setup-token-cmd" label="Command" />
          </div>
        ) : null}
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">{claude ? 'New setup token' : 'New API key'}</span>
          <input
            className={`${field} font-mono`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            autoFocus
            onChange={(e) => setValue(e.target.value)}
          />
          <span className="text-[12px] text-tx3">
            {`Replaces the value of ${account.secret ?? 'its vault secret'}; the account is back to ok.`}
          </span>
          {account.secret && !account.secret.startsWith('VIBEM_ACCOUNT_') ? (
            <span className="text-[12px] text-yellow">
              {`${account.secret} is a vault secret of yours: other accounts, repos or MCP servers using it get the new value too (its project scope stays).`}
            </span>
          ) : null}
        </label>
        {save.error ? <p className="text-[12px] text-red">{errorMessage(save.error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
