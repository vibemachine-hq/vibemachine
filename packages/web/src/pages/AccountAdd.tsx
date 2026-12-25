/**
 * Integrations › AI › "Add AI account" (task 527, owner M5.5 feedback): one wizard, no detour through Settings › Secrets.
 * 1. Method — Claude: "Log in here" (a node runs `claude setup-token`, task 545; recommended, the default) or paste a
 *    setup token; Codex: device login on a node; Anthropic / OpenAI API key.
 * 2. Details — name (prefilled), the token/key (sent as `credential`; the master stores it as `VIBEM_ACCOUNT_<NAME>`)
 *    or the node; Advanced: an existing vault secret instead, pool priority, allowed projects.
 * 3. Test — the stored account's free check runs at once (Test connection, VM-2186); optional: the limits refresh of
 *    task 541, one tiny call, the account's bars fill from the provider.
 * A Codex device login continues in the device-login dialog. {@link CredentialDialog} is the same paste step for a
 * re-login of a vault account (`PATCH credential`), with "Log in here" first for Claude subscriptions.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, AccountKind, AccountRefreshResult, IntegrationTestResult, Node, Provider } from '@vibem/shared';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, conflictVersion, errorMessage } from '../lib/api.js';
import { readSecrets } from '../lib/secrets.js';
import { ChoiceButton } from '../ui/ChoiceButton.js';
import { useProjectMap } from '../ui/projects.js';
import { LOGIN_HELP, LoginNeedsNode, SetupTokenLogin } from './AccountAddLogin.js';
import { CopyRow, DeviceLoginDialog } from './AccountLogins.js';
import { Button, Dialog, Segmented } from './controls.js';
import { useNodeList } from './NodesPage.js';
import { useHasReadyNode } from './NoReadyNode.js';
import { ErrorLine } from '../ui/kit.js';
import { fromIntegrationTest } from '../ui/connectionTest.js';
import { TestConnection, useConnectionTest } from '../ui/TestConnection.js';
import { INTEGRATIONS_KEY } from './integrations/query.js';
import { INPUT } from '../ui/fields.js';

export type Credential = 'secret' | 'node';

/** Which credential kinds an account may use (API.md /accounts). */
export function credentialOptions(provider: Provider, kind: AccountKind): Credential[] {
  if (kind === 'api_key') return ['secret'];
  if (provider === 'codex') return ['node'];
  return ['secret', 'node'];
}

export type Method = 'claude-login' | 'claude-token' | 'anthropic-key' | 'codex-device' | 'openai-key';

export const DEFAULT_METHOD: Method = 'claude-login';

/** "Log in here" is recommended while it can be used: not when no node is ready to run it (VM-2818). */
const recommended = (label: string, hasNode: boolean | null) => (hasNode === false ? label : `${label} (recommended)`);

/** The wizard's methods in display order (Claude first: "Log in here" is recommended and the default). */
export const METHODS: Record<
  Method,
  {
    provider: Provider;
    kind: AccountKind;
    title: string;
    hint: string;
    /** The details step's title ("Add <heading>"; default the title). */
    heading?: string;
    field?: string;
    placeholder?: string;
  }
> = {
  'claude-login': {
    provider: 'claude',
    kind: 'subscription',
    title: 'Claude subscription — Log in here',
    heading: 'Claude subscription',
    hint: 'A node runs claude setup-token; you sign in in a new tab and paste the code it shows.',
  },
  'claude-token': {
    provider: 'claude',
    kind: 'subscription',
    title: 'Claude subscription — Paste a setup token',
    heading: 'Claude subscription',
    hint: 'Paste a setup token — one token, valid on every node.',
    field: 'Setup token',
    placeholder: 'sk-ant-oat01-…',
  },
  'anthropic-key': {
    provider: 'claude',
    kind: 'api_key',
    title: 'Anthropic API key',
    hint: 'Pay-as-you-go key for Claude.',
    field: 'API key',
    placeholder: 'sk-ant-api03-…',
  },
  'codex-device': {
    provider: 'codex',
    kind: 'subscription',
    title: 'Codex subscription',
    hint: 'Device login on a node — you confirm a code in the browser.',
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

/**
 * Why the key check refused to add the account (VM-2189: 422 `key_refused` / `key_unchecked`), as a sentence; null
 * for any other outcome.
 */
export function keyCheckProblem(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 422) return null;
  const detail = err.message.replace(/;\s*nothing was added.*$/, '');
  if (err.code === 'key_refused') return `The provider refused this key: ${detail}.`;
  if (err.code === 'key_unchecked') return `The key could not be checked: ${detail}.`;
  return null;
}

/** `<provider>-main`, then `-2`, `-3`… — the first name no account has (API keys: `<provider>-key`). */
export function suggestName(method: Method, taken: readonly string[]): string {
  const m = METHODS[method];
  const base = `${m.provider}-${m.kind === 'api_key' ? 'key' : 'main'}`;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Where a wizard's "Log in here" puts the token: a new account with the wizard's name/priority/projects. */
export function loginTarget(
  name: string,
  priority: string,
  projects: readonly string[],
): { create: { name: string; priority?: number; allowed_projects?: string[] } } | null {
  const b = createBody({ method: 'claude-login', name, credential: '', existingSecret: '', priority, projects });
  if (!b.name) return null;
  return {
    create: {
      name: b.name,
      ...(b.priority !== undefined ? { priority: b.priority } : {}),
      ...(b.allowed_projects ? { allowed_projects: b.allowed_projects } : {}),
    },
  };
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

const field = INPUT;

type Step = 'method' | 'details' | 'test';

export function AddAccountDialog({
  onClose,
  onCreated,
  onOther,
}: {
  onClose: () => void;
  onCreated?: (a: Account) => void;
  /** Offers "Another AI provider" in the first step (Integrations › AI, VM-2784): an integration, not an account. */
  onOther?: (() => void) | undefined;
}) {
  const qc = useQueryClient();
  const [step, setStep] = useState<Step>('method');
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const [method, setMethod] = useState<Method>(DEFAULT_METHOD);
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
  const hasNode = useHasReadyNode();
  const ready = (nodes.data ?? []).filter((n) => n.status === 'ready');
  const node = ready.find((n) => n.id === nodeId) ?? ready[0];
  const secrets = useQuery({
    queryKey: ['secrets', 'account-picker'],
    queryFn: readSecrets,
    enabled: advanced && !!m.field,
  });
  const secretNames = (secrets.data ?? []).map((s) => s.name).filter((n) => !n.startsWith('VIBEM_DEPLOY_KEY_'));
  const projectMap = useProjectMap();

  // An API key is checked first (VM-2189: the provider's model list, no tokens); a refused or unchecked key offers
  // "Add anyway", which sends it without the check.
  const create = useMutation({
    mutationFn: (anyway: boolean) =>
      api.ops.createAccount({
        body: {
          ...createBody({ method, name, credential, existingSecret, priority, projects }),
          ...(m.kind === 'api_key' && !anyway ? { check: true } : {}),
        },
      }) as Promise<Account>,
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      setCredential('');
      if (method === 'codex-device' && node) {
        onCreated?.(a);
        setDevice({ account: a, node });
      } else added(a);
    },
  });
  /** Created (the create call, or a finished "Log in here"): on to the Test step. */
  const added = (a: Account) => {
    onCreated?.(a);
    setCreated(a);
    setStep('test');
  };

  if (device) return <DeviceLoginDialog {...device} onClose={onClose} />;

  const chooseMethod = (next: Method) => {
    if (next !== method) {
      // The key, secret and refusal belong to the method left: kept, the hidden key went unchecked to another provider
      // with "Add anyway" (VM-2572).
      setCredential('');
      setExistingSecret('');
      create.reset();
    }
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
  const login = method === 'claude-login';
  const valid =
    !login &&
    name.trim().length > 0 &&
    (!needsCredential || credential.trim().length > 0) &&
    (method !== 'codex-device' || !!node);
  const keyProblem = keyCheckProblem(create.error);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (valid && !create.isPending) create.mutate(keyProblem !== null);
  };

  if (step === 'test' && created)
    return <TestStep account={created} title={`${created.name} added`} onClose={onClose} />;

  if (step === 'method') {
    return (
      <Dialog
        size="form"
        title="Add an AI account"
        onClose={onClose}
        actions={<Button onClick={onClose}>Cancel</Button>}
      >
        <p className="mb-3 text-[13px] text-tx2">How does this account sign in?</p>
        {/* A list of native buttons (VM-420): role=listitem on the button hid it from assistive tech as a button. */}
        <ul className="grid grid-cols-2 gap-2 max-md:grid-cols-1" aria-label="Sign-in methods">
          {(Object.keys(METHODS) as Method[]).map((k) => (
            <li key={k} className={k === DEFAULT_METHOD ? 'col-span-2 max-md:col-span-1' : undefined}>
              <ChoiceButton
                title={k === DEFAULT_METHOD ? recommended(METHODS[k].title, hasNode) : METHODS[k].title}
                hint={METHODS[k].hint}
                onClick={() => chooseMethod(k)}
              />
            </li>
          ))}
          {onOther ? (
            <li>
              <ChoiceButton
                title="Another AI provider"
                hint="A model server you run, e.g. Ollama: added as an integration."
                onClick={onOther}
              />
            </li>
          ) : null}
        </ul>
      </Dialog>
    );
  }

  return (
    <Dialog
      size="form"
      title={`Add ${m.heading ?? m.title}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={() => setStep('method')}>Back</Button>
          {/* The login's Start goes here (a portal from SetupTokenLogin). */}
          {login ? <span ref={setActionSlot} className="contents" /> : null}
          {login ? null : (
            <Button kind="primary" disabled={!valid || create.isPending} onClick={() => submit()}>
              {create.isPending
                ? m.kind === 'api_key' && keyProblem === null
                  ? 'Checking key…'
                  : 'Adding…'
                : method === 'codex-device'
                  ? 'Add and log in'
                  : keyProblem
                    ? 'Add anyway'
                    : 'Add account'}
            </Button>
          )}
        </>
      }
    >
      <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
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
              onChange={(e) => {
                setCredential(e.target.value);
                // Another key is checked again: "Add anyway" was for the refused one.
                if (keyProblem) create.reset();
              }}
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
                  onChange={(e) => {
                    setExistingSecret(e.target.value);
                    if (keyProblem) create.reset();
                  }}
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
        {login ? (
          <>
            <p className="text-[12px] text-tx2">{LOGIN_HELP}</p>
            <SetupTokenLogin
              target={loginTarget(name, priority, projects)}
              onDone={added}
              onFallback={() => setMethod('claude-token')}
              actionSlot={actionSlot}
            />
          </>
        ) : null}
        {keyProblem ? (
          <div className="flex flex-col gap-1 text-[12px]" data-testid="key-check" role="alert">
            <span className="text-red">{keyProblem}</span>
            <span className="text-tx2">
              Check the key (copied whole, from the right provider, not revoked) and add again, or Add anyway: runs then
              fail on it until a valid key is stored.
            </span>
          </div>
        ) : create.error ? (
          <ErrorLine className="text-[12px]">{errorMessage(create.error)}</ErrorLine>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/**
 * Step 3 (VM-2186: the Test connection pattern's test after save): the free check of the stored account runs at once
 * (its AI integration's test: the account state, node logins, an API key against the provider's model list, no model
 * call), and the optional test call of task 541 (one tiny call) fills the limit bars.
 */
function TestStep({ account, title, onClose }: { account: Account; title: string; onClose: () => void }) {
  const qc = useQueryClient();
  const conn = useConnectionTest(async () => {
    const r = (await api.ops.testIntegration({ params: { ref: account.id } })) as IntegrationTestResult;
    void qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
    return fromIntegrationTest(r, ['ai']);
  }, account.id);
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    conn.test();
  }, [conn]);
  const test = useMutation({
    mutationFn: () =>
      api.ops.refreshAccountLimits({ params: { id: account.id }, body: {} }) as Promise<AccountRefreshResult>,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['accounts'] }),
  });
  const r = test.data;
  let outcome: ReactNode = null;
  if (test.error) outcome = <ErrorLine className="text-[12px]">{errorMessage(test.error)}</ErrorLine>;
  else if (r?.status === 'failed')
    outcome = (
      <ErrorLine className="text-[12px]">{`The test call failed on ${r.node_name}: ${r.reason ?? ''}`}</ErrorLine>
    );
  else if (r)
    outcome = (
      <p role="status" className="text-[12px] font-semibold text-green">
        {`Works — ${r.node_name} got an answer.`}
        {r.windows.length
          ? ` ${r.windows.map((w) => `${w.name.replace(/_/g, ' ')} ${Math.round(w.utilization * 100)}%`).join(' · ')}`
          : ''}
      </p>
    );
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button disabled={test.isPending} onClick={() => test.mutate()}>
            {test.isPending ? 'Calling…' : r ? 'Call again' : 'Test with a call'}
          </Button>
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2 text-[13px] text-tx2">
        <TestConnection
          state={conn}
          hint="Checks the stored account without a model call: its state, node logins, an API key against the provider."
        />
        <p>
          <strong className="text-tx">Test with a call</strong> makes one tiny call (cheapest model, low effort,
          &ldquo;reply OK&rdquo;) and shows the limits the provider reports — a very small part of the account&rsquo;s
          limit.
        </p>
        {outcome}
      </div>
    </Dialog>
  );
}

export type ReloginMode = 'login' | 'paste';

/** The re-login methods of an account: Claude subscriptions get "Log in here" first (task 545). */
export function reloginModes(account: Pick<Account, 'provider' | 'kind'>): ReloginMode[] {
  return account.provider === 'claude' && account.kind === 'subscription' ? ['login', 'paste'] : ['paste'];
}

/** The titles of {@link CredentialDialog} (VM-2573): `start` says what its button said, `done` what was saved. */
export function credentialTitles(a: Pick<Account, 'name' | 'kind' | 'state'>): { start: string; done: string } {
  const what = a.kind === 'api_key' ? 'API key' : 'token';
  return {
    start: a.state === 'invalid' ? `Re-login ${a.name}` : `Replace the ${what} of ${a.name}`,
    done: `${a.kind === 'api_key' ? what : 'Token'} of ${a.name} replaced`,
  };
}

/** Why a change of an account was refused; after a conflict the dialogs hold its new version (VM-2571). */
export function accountError(err: unknown): string {
  return err instanceof ApiError && err.code === 'version_conflict'
    ? 'The account changed meanwhile — reloaded, try again.'
    : errorMessage(err);
}

/**
 * Re-login of a vault account (task 527): paste a fresh token/key; the master replaces the secret's value and sets the
 * account back to ok. Claude subscriptions can instead "Log in here" (task 545, the default): the token from a node's
 * `claude setup-token` replaces the credential the same way. Without a ready node it opens on the paste (VM-2818). Then
 * the same optional test.
 */
export function CredentialDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const qc = useQueryClient();
  const modes = reloginModes(account);
  const hasNode = useHasReadyNode();
  // Decided once the nodes are known, then the owner's: a node that goes away must not take a started login with it.
  const [picked, setMode] = useState<ReloginMode | null>(null);
  if (picked === null && hasNode !== null) setMode(hasNode ? modes[0]! : 'paste');
  const mode = picked ?? modes[0]!;
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const [value, setValue] = useState('');
  const [done, setDone] = useState<Account | null>(null);
  // Changed meanwhile (VM-2571): the next Save goes to the account as it is now.
  const [version, setVersion] = useState(account.version);
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateAccount(
        { params: { id: account.id }, body: { credential: value.trim() } },
        { ifVersion: version },
      ) as Promise<Account>,
    onError: (err) => {
      setVersion((v) => conflictVersion(err) ?? v);
      void qc.invalidateQueries({ queryKey: ['accounts'] });
    },
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      setValue('');
      setDone(a);
    },
  });
  if (done) return <TestStep account={done} title={credentialTitles(done).done} onClose={onClose} />;
  const claude = account.provider === 'claude' && account.kind === 'subscription';
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (value.trim() && !save.isPending) save.mutate();
  };
  return (
    <Dialog
      title={credentialTitles(account).start}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {mode === 'paste' ? (
            <Button kind="primary" disabled={!value.trim() || save.isPending} onClick={() => submit()}>
              {save.isPending ? 'Saving…' : 'Save'}
            </Button>
          ) : (
            // The login's Start goes here (a portal from SetupTokenLogin).
            <span ref={setActionSlot} className="contents" />
          )}
        </>
      }
    >
      {modes.length > 1 ? (
        <div className="mb-3">
          <Segmented
            label="How to log in"
            value={mode}
            options={modes}
            onChange={setMode}
            labels={{ login: recommended('Log in here', hasNode), paste: 'Paste a setup token' }}
          />
        </div>
      ) : null}
      {mode === 'login' ? (
        <div className="flex min-w-0 flex-col gap-3">
          <p className="text-[12px] text-tx2">{LOGIN_HELP}</p>
          <SetupTokenLogin target={{ account: account.id }} onDone={setDone} actionSlot={actionSlot} />
          <p className="text-[12px] text-tx3">
            {`Replaces the value of ${account.secret ?? 'its vault secret'}; the account is back to ok.`}
          </p>
        </div>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={submit}>
          {claude && hasNode === false ? <LoginNeedsNode /> : null}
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
          {save.error ? <ErrorLine className="text-[12px]">{accountError(save.error)}</ErrorLine> : null}
          <button type="submit" hidden />
        </form>
      )}
    </Dialog>
  );
}
