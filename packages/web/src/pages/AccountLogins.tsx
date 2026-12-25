/**
 * Accounts › Logins per node (task 380, artboard AccountLogin): the account × node matrix of login states — vault
 * accounts (setup-token / API key) are valid on every node; node-local logins (Codex device login) are `ok` with the
 * last login / last good run, `invalid` with the provider's reason (Re-login), or not logged in (Log in). "Log in"
 * starts `POST /accounts/:id/login {node}` and opens the device-code dialog: URL and code with Copy, the expiry
 * countdown, and it waits until the node reports the login (the account's `node_states[node].last_login_at`) or a
 * `account.login_failed` event arrives.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, AccountLoginCheckResult, AccountLoginPrompt, ActivityEvent, Node } from '@vibem/shared';
import { Check, Copy, ExternalLink, LogIn, RotateCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { masterNow } from '../lib/masterClock.js';
import { copyText } from '../ui/clipboard.js';
import { ago, fullTime } from '../ui/format.js';
import { Card, CardHeader, Note, Pill, type Tone } from '../ui/kit.js';
import { Button, Dialog } from './controls.js';
import { AccountLabel } from '../ui/accountColors.js';
import { MarkWorkingDialog } from './MarkWorkingDialog.js';

/**
 * Whether an account has a confirmed login (VM-1855): a vault credential that is there and not refused, or a node login
 * a node reported as done (the node joins `nodes[]` only when the device login finished) and not refused there. A Codex
 * account whose device login was closed before the code was confirmed has neither.
 */
export function loginConfirmed(
  a: Pick<Account, 'secret' | 'secret_missing' | 'state' | 'nodes' | 'node_states'>,
): boolean {
  if (a.secret) return !a.secret_missing && a.state !== 'invalid';
  return a.nodes.some((id) => a.node_states[id]?.state !== 'invalid');
}

/**
 * Text of a login check under the account (VM-2209): one line, the worst outcome first. `failed` = a login was refused
 * (it turned invalid; the account's state shows how to log in again).
 */
export function loginCheckOutcome(r: { checks: AccountLoginCheckResult['checks']; account?: Pick<Account, 'state'> }): {
  text: string;
  failed: boolean;
} {
  const where = (c: AccountLoginCheckResult['checks'][number]) => (c.node_name ? `on ${c.node_name}` : 'in the vault');
  if (r.checks.length === 0) {
    // Invalid logins are not checked again: only a new login brings them back.
    return {
      text:
        r.account?.state === 'invalid'
          ? 'Nothing to check: its login is invalid — log in again first'
          : 'Nothing to check: no working vault credential and no connected node that holds its login',
      failed: false,
    };
  }
  const refused = r.checks.filter((c) => c.status === 'refused');
  const unchecked = r.checks.filter((c) => c.status === 'unchecked');
  const ok = r.checks.filter((c) => c.status === 'ok');
  const parts: string[] = [];
  if (refused.length) {
    parts.push(
      `Login refused ${refused.map(where).join(', ')}${refused[0]!.reason ? `: ${refused[0]!.reason}` : ''} — log in again`,
    );
  }
  if (ok.length) parts.push(`${refused.length ? 'accepted' : 'Login accepted'} ${ok.map(where).join(', ')}`);
  if (unchecked.length) {
    parts.push(
      `${parts.length ? 'not checked' : 'Could not check'} ${unchecked.map(where).join(', ')}` +
        `${unchecked[0]!.reason ? `: ${unchecked[0]!.reason}` : ''}`,
    );
  }
  return { text: parts.join('; '), failed: refused.length > 0 };
}

export type LoginCell =
  | { kind: 'vault'; tone: Tone; label: string; meta: string }
  | { kind: 'ok' | 'invalid' | 'none'; tone: Tone; label: string; meta: string };

/** One account × node cell of the matrix. */
export function loginCell(a: Account, nodeId: string, now = Date.now()): LoginCell {
  if (a.secret) {
    const invalid = a.state === 'invalid';
    return {
      kind: 'vault',
      tone: invalid ? 'red' : 'green',
      label: invalid ? 'invalid' : 'ok',
      meta: invalid ? (a.state_reason ?? 'the vault credential was refused') : 'vault credential',
    };
  }
  const s = a.node_states[nodeId];
  if (s?.state === 'invalid') {
    return { kind: 'invalid', tone: 'red', label: 'invalid', meta: s.reason ?? 'refused by the provider' };
  }
  if (a.nodes.includes(nodeId) || s) {
    const last = s?.last_ok_at ?? s?.last_login_at ?? null;
    return {
      kind: 'ok',
      tone: 'green',
      label: 'ok',
      meta: s?.last_ok_at
        ? `last ok ${ago(last, now)}`
        : s?.last_login_at
          ? `logged in ${ago(last, now)}`
          : 'logged in',
    };
  }
  return { kind: 'none', tone: 'gray', label: 'not logged in', meta: '' };
}

export function authLabel(a: Account): string {
  if (a.secret) return a.kind === 'api_key' ? `API key · vault ${a.secret}` : `setup-token · vault ${a.secret}`;
  return 'device login per node';
}

/** `14:12` until `iso`, `0:00` once passed. */
export function countdown(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

type Target = { account: Account; node: Node };

export function LoginsMatrix({ accounts, nodes }: { accounts: readonly Account[]; nodes: readonly Node[] }) {
  const [target, setTarget] = useState<Target | null>(null);
  // A login marked invalid that works after all (VM-2820); `node` null = the vault credential.
  const [marking, setMarking] = useState<{ account: Account; node: string | null } | null>(null);
  const now = Date.now();
  const action = (a: Account, n: Node, cell: LoginCell) =>
    cell.kind === 'none' || cell.kind === 'invalid' ? (
      <Button
        label={`${cell.kind === 'invalid' ? 'Re-login' : 'Log in'} ${a.name} on ${n.name}`}
        onClick={() => setTarget({ account: a, node: n })}
        disabled={n.status !== 'ready'}
        title={n.status !== 'ready' ? `${n.name} is ${n.status}` : undefined}
      >
        {cell.kind === 'invalid' ? <RotateCw size={12} aria-hidden="true" /> : <LogIn size={12} aria-hidden="true" />}
        {cell.kind === 'invalid' ? 'Re-login' : 'Log in'}
      </Button>
    ) : null;
  const cellView = (a: Account, n: Node) => {
    const c = loginCell(a, n.id, now);
    return (
      <div className="flex min-w-0 flex-col items-start gap-1">
        <Pill tone={c.tone} title={c.kind === 'invalid' || c.kind === 'vault' ? c.meta : undefined}>
          {c.label}
        </Pill>
        {c.meta && c.kind !== 'vault' ? (
          <span className="line-clamp-2 text-[11px] break-words text-tx3" title={c.meta}>
            {c.meta}
          </span>
        ) : null}
        {action(a, n, c)}
        {c.label === 'invalid' ? (
          <button
            type="button"
            aria-label={
              c.kind === 'vault' ? `Mark ${a.name} as working again` : `Mark ${a.name} as working again on ${n.name}`
            }
            onClick={() => setMarking({ account: a, node: c.kind === 'vault' ? null : n.id })}
            className="inline-flex min-h-7 items-center text-start text-[12px] text-blue hover:underline max-md:min-h-11"
          >
            Mark as working again
          </button>
        ) : null}
      </div>
    );
  };
  return (
    <Card>
      <CardHeader title="Logins per node" right={<span>{`${accounts.length} × ${nodes.length}`}</span>} />
      {nodes.length === 0 ? (
        <Note>No nodes yet.</Note>
      ) : (
        <>
          <div className="overflow-x-auto max-md:hidden">
            <table className="w-full text-[13px]" style={{ minWidth: 320 + nodes.length * 150 }}>
              <thead className="text-[12px] text-tx3">
                <tr className="border-b border-bd">
                  <th className="w-[200px] px-4 py-2 font-normal">Account</th>
                  <th className="w-[160px] px-2 py-2 font-normal">Auth type</th>
                  {nodes.map((n) => (
                    <th key={n.id} className="px-2 py-2 font-normal">
                      <span className="font-mono text-tx2">{n.name}</span>
                      {n.status !== 'ready' ? <span className="ml-1 text-[11px]">({n.status})</span> : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-bd">
                {accounts.map((a) => (
                  <tr key={a.id} className="align-top">
                    <td className="px-4 py-2.5">
                      <AccountLabel name={a.name} color={a.color} className="max-w-full font-[650]" />
                      <div className="font-mono text-[11px] text-tx3">{a.provider}</div>
                    </td>
                    <td className="px-2 py-2.5 text-[12px] text-tx2">
                      {/* The vault secret's name in mono like every id (VM-433). */}
                      {a.secret ? (
                        <>
                          {a.kind === 'api_key' ? 'API key · vault ' : 'setup-token · vault '}
                          <span className="font-mono text-[11px] [overflow-wrap:anywhere]">{a.secret}</span>
                        </>
                      ) : (
                        authLabel(a)
                      )}
                    </td>
                    {a.secret ? (
                      <td colSpan={nodes.length} className="px-2 py-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          {cellView(a, nodes[0]!)}
                          <span className="text-[12px] text-tx3">one credential, valid on every node</span>
                        </div>
                      </td>
                    ) : (
                      nodes.map((n) => (
                        <td key={n.id} className="px-2 py-2.5">
                          {cellView(a, n)}
                        </td>
                      ))
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="divide-y divide-bd md:hidden">
            {accounts.map((a) => (
              <li key={a.id} className="flex flex-col gap-2 px-4 py-3">
                <div className="min-w-0">
                  <AccountLabel name={a.name} color={a.color} className="max-w-full font-[650]" />
                  <div className="font-mono text-[11px] text-tx3">{`${a.provider} · ${authLabel(a)}`}</div>
                </div>
                {a.secret ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {cellView(a, nodes[0]!)}
                    <span className="text-[12px] text-tx3">one credential, valid on every node</span>
                  </div>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {nodes.map((n) => (
                      <li key={n.id} className="flex min-w-0 items-start gap-3">
                        <span className="flex w-24 shrink-0 flex-col pt-0.5">
                          <span className="truncate font-mono text-[12px] text-tx2">{n.name}</span>
                          {/* Why Log in / Re-login is disabled (the desktop header says it, task 398). */}
                          {n.status !== 'ready' ? (
                            <span className="text-[11px] text-tx3">{`(${n.status})`}</span>
                          ) : null}
                        </span>
                        <div className="min-w-0 flex-1">{cellView(a, n)}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3">
        OAuth logins rotate refresh tokens, so Codex logs in once per node (device code). Claude subscriptions use one
        long-lived setup-token in the vault, valid on every node. Limits are per account, shared across nodes.
      </p>
      {marking ? (
        <MarkWorkingDialog
          {...marking}
          nodeNames={new Map(nodes.map((n) => [n.id, n.name]))}
          onClose={() => setMarking(null)}
        />
      ) : null}
      {target ? <DeviceLoginDialog {...target} onClose={() => setTarget(null)} /> : null}
    </Card>
  );
}

type Outcome = { ok: true } | { ok: false; error: string } | null;

/** The account's login on the node and the failed logins as they were before a login started. */
interface LoginBefore {
  at: string | null;
  failed: ReadonlySet<string>;
}

/**
 * How a login ended, null while it runs: told by what is new since `before`, never by comparing times, as the browser's
 * clock can be minutes off the master's (VM-2626).
 */
export function loginOutcome(
  before: LoginBefore,
  account: Pick<Account, 'id' | 'node_states'>,
  failed: readonly Pick<ActivityEvent, 'id' | 'data' | 'summary'>[],
  nodeId: string,
): Outcome {
  const at = account.node_states[nodeId]?.last_login_at ?? null;
  if (at && at !== before.at) return { ok: true };
  const mine = failed.find((e) => {
    const d = e.data as { account_id?: string; node_id?: string };
    return !before.failed.has(e.id) && d.account_id === account.id && d.node_id === nodeId;
  });
  return mine ? { ok: false, error: (mine.data as { error?: string | null }).error ?? mine.summary } : null;
}

const loginState = async (id: string) => {
  const [account, events] = await Promise.all([
    api.ops.getAccount({ params: { id } }) as Promise<Account>,
    api.ops.listActivity({ query: { type: 'account.login_failed', limit: 20 } }),
  ]);
  return { account, failed: events.items as ActivityEvent[] };
};

export function DeviceLoginDialog({ account, node, onClose }: Target & { onClose: () => void }) {
  const qc = useQueryClient();
  const [now, setNow] = useState(() => masterNow());
  const start = useMutation({
    mutationFn: async () => {
      const was = await loginState(account.id);
      const prompt = (await api.ops.loginAccount({
        params: { id: account.id },
        body: { node: node.id },
      })) as AccountLoginPrompt;
      const before: LoginBefore = {
        at: was.account.node_states[node.id]?.last_login_at ?? null,
        failed: new Set(was.failed.map((e) => e.id)),
      };
      return { prompt, before };
    },
    // The answer told the master's time: the countdown starts right.
    onSuccess: () => setNow(masterNow()),
  });
  // Start once per dialog (a ref, so StrictMode's double effect never starts two logins).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start.mutate();
  }, [start]);
  const prompt = start.data?.prompt;
  const expired = prompt ? Date.parse(prompt.expires_at) <= now : false;
  const waiting = !!prompt && !expired;
  // The node reports the outcome: success updates the account, failure is an activity event.
  const watch = useQuery({
    queryKey: ['accounts', 'login-watch', account.id, node.id, start.submittedAt],
    enabled: waiting,
    refetchInterval: 3000,
    queryFn: async (): Promise<Outcome> => {
      const is = await loginState(account.id);
      return loginOutcome(start.data!.before, is.account, is.failed, node.id);
    },
  });
  const outcome = watch.data ?? null;
  useEffect(() => {
    if (outcome?.ok) void qc.invalidateQueries({ queryKey: ['accounts'] });
  }, [outcome, qc]);
  useEffect(() => {
    if (!waiting || outcome) return;
    const t = setInterval(() => setNow(masterNow()), 1000);
    return () => clearInterval(t);
  }, [waiting, outcome]);
  return (
    <Dialog
      title={`Log in ${account.name} on ${node.name}`}
      onClose={onClose}
      actions={
        <Button kind={outcome?.ok ? 'primary' : 'secondary'} onClick={onClose}>
          {outcome?.ok ? 'Done' : 'Close'}
        </Button>
      }
    >
      {start.isPending ? (
        <p>Starting the login on {node.name}…</p>
      ) : start.error ? (
        <p role="alert" className="text-red">
          {errorMessage(start.error)}
        </p>
      ) : prompt ? (
        <div className="flex flex-col gap-3">
          <Step n={1} text={`Open this page and sign in with the ${account.provider} account of ${account.name}:`}>
            <CopyRow value={prompt.url} id="device-login-url" link />
          </Step>
          <Step n={2} text="Enter this code:">
            <CopyRow value={prompt.code} id="device-login-code" big />
          </Step>
          {outcome?.ok ? (
            <p role="status" className="flex items-center gap-1.5 font-semibold text-green">
              <Check size={14} aria-hidden="true" /> {`Logged in on ${node.name}.`}
            </p>
          ) : outcome ? (
            <p role="alert" className="text-red">{`Login failed: ${outcome.error}`}</p>
          ) : expired ? (
            <p role="alert" className="text-red">
              The code expired. Close and start the login again.
            </p>
          ) : (
            <p role="status" className="flex flex-wrap items-center gap-x-3 text-tx2">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 animate-pulse rounded-full bg-[var(--ac)]" aria-hidden="true" />
                Waiting for you to confirm…
              </span>
              <span className="font-mono text-[12px] text-tx3" title={fullTime(prompt.expires_at)}>
                {`code expires in ${countdown(prompt.expires_at, now)}`}
              </span>
            </p>
          )}
          <p className="text-[12px] text-tx3">
            The login runs in a throwaway container on {node.name} and writes only to its own account folder. The
            previous login on this node (if any) is replaced.
          </p>
        </div>
      ) : null}
    </Dialog>
  );
}

export function Step({ n, text, children }: { n: number; text: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p>
        <span className="font-semibold text-tx">{`${n}. `}</span>
        {text}
      </p>
      {children}
    </div>
  );
}

export function CopyRow({
  value,
  id,
  link = false,
  big = false,
  label,
}: {
  value: string;
  id: string;
  link?: boolean;
  big?: boolean;
  /** Accessible name of the field (default "Login URL" / "Login code"). */
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <input
        id={id}
        readOnly
        value={value}
        aria-label={label ?? (link ? 'Login URL' : 'Login code')}
        className={`h-9 min-w-0 flex-1 rounded-md border border-bd bg-s2 px-2.5 font-mono text-tx ${
          big ? 'text-[18px] font-semibold tracking-widest' : 'text-[12px]'
        }`}
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button
        label={`Copy ${label ?? (link ? 'URL' : 'code')}`}
        onClick={() => void copyText(value, id).then((ok) => setCopied(ok))}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </Button>
      {link && /^https:\/\//i.test(value) ? (
        <a
          href={value}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex h-8 items-center gap-1 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
        >
          <ExternalLink size={12} aria-hidden="true" />
          Open
        </a>
      ) : null}
    </div>
  );
}
