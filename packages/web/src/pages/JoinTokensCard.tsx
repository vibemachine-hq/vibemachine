/**
 * Unused join tokens on the Nodes page (task VM-186; the CLI's `vibem node token ls|rm`, VM-181): name, created,
 * expires, Revoke with a confirmation. A token is used up when its node joins, so the list is what still could join —
 * the secret is never shown again. Queries are keyed under `['tokens', …]` like the API tokens of Settings.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent, ApiToken, UiMode } from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { useNow } from '../lib/pageClock.js';
import { ago } from '../ui/format.js';
import { Card, CardHeader, Note, Pill, QueryLoadError, errorWithoutData, QueryRefreshError } from '../ui/kit.js';
import { addNodeLabel } from '../ui/runRefusal.js';
import { plainTerm, useKitMode } from '../ui/simple.js';
import { Button, Dialog } from './controls.js';

export const JOIN_TOKENS_KEY = ['tokens', 'join'] as const;

/** The unused join tokens (the list and the Add node dialog share it: a token is gone once its node joined). */
export const joinTokensQuery = {
  queryKey: JOIN_TOKENS_KEY,
  queryFn: async () =>
    (await api.ops.listTokens({ query: { filter: { scope: { eq: 'join' } }, limit: 500 } as never }))
      .items as ApiToken[],
};

/** What became of a join token that left the unused list. */
export type TokenEnd = 'joined' | 'revoked';

/**
 * How a join token ended, by the activity log (VM-2569): the node's join names it (`join_token_id`), a revoke has its
 * id. Null = neither: a list without the token alone says nothing (it may be older than the token).
 */
export function tokenEnd(id: string, events: readonly Pick<ActivityEvent, 'type' | 'data'>[]): TokenEnd | null {
  for (const e of events) {
    if (e.type === 'node.status' && e.data['join_token_id'] === id) return 'joined';
    if (e.type === 'token.revoked' && e.data['id'] === id) return 'revoked';
  }
  return null;
}

export const tokenEndKey = (id: string) => ['activity', 'join-token', id] as const;

/** How a created join token ended, null while it can still be used (or nothing is known yet). */
export function useTokenEnd(token: Pick<ApiToken, 'id' | 'created_at'> | undefined): TokenEnd | null {
  const qc = useQueryClient();
  const list = useQuery({ ...joinTokensQuery, refetchInterval: 10_000, enabled: token !== undefined });
  const gone = token !== undefined && list.data !== undefined && !list.data.some((t) => t.id === token.id);
  const key = tokenEndKey(token?.id ?? '');
  const end = useQuery({
    queryKey: key,
    queryFn: async () => {
      // An end is final: later events must not push it out of the page that is read.
      const known = qc.getQueryData<TokenEnd | null>(key);
      if (known) return known;
      const query = { type: 'node.status,token.revoked', since: token!.created_at, limit: 200 };
      return tokenEnd(token!.id, (await api.ops.listActivity({ query: query as never })).items as ActivityEvent[]);
    },
    enabled: gone,
    refetchInterval: (q) => (q.state.data ? false : 10_000),
  });
  return token ? (end.data ?? null) : null;
}

/** After how long an unused join token counts as "not joined yet" (task VM-2196): a join takes seconds. */
export const NOT_JOINED_AFTER_MS = 5 * 60_000;

/** A live token created over {@link NOT_JOINED_AFTER_MS} ago whose node has not joined. */
export function notJoinedYet(t: Pick<ApiToken, 'created_at' | 'expires_at'>, now = Date.now()): boolean {
  if (t.expires_at && Date.parse(t.expires_at) <= now) return false;
  return now - Date.parse(t.created_at) >= NOT_JOINED_AFTER_MS;
}

/**
 * What to check when a machine has not joined (task VM-2196): its own log names the cause (`vibem-node join` since
 * VM-2196), then reachability, the address the master gives (VIBEM_PUBLIC_HOSTS) and the CA pin.
 */
export function joinHints(masterUrl?: string, mode: UiMode = 'expert'): ReactNode[] {
  const url = masterUrl?.replace(/\/+$/, '');
  return [
    <>
      {mode === 'simple' ? 'Read its log on the machine' : "Read the node's log on the machine"} (
      <code className="font-mono [overflow-wrap:anywhere]">docker compose -p vibem-node logs node</code>
      ): a failed join names the master URL, the cause and the next step.
    </>,
    <>
      Check the machine reaches the master:{' '}
      <code className="font-mono [overflow-wrap:anywhere]" data-testid="join-health-check">
        <span className="whitespace-nowrap">{`curl -sS${!url || /^https:/i.test(url) ? 'k' : ''}`}</span>
        {` ${url ?? '<master URL of the line>'}/api/v1/health`}
      </code>{' '}
      there. Refused, a timeout or an unknown name means it does not (another network, NAT, a firewall, DNS).
    </>,
    <>
      If the line&apos;s address is not one the machine can use, set{' '}
      <code className="font-mono">VIBEM_PUBLIC_HOSTS</code> (or <code className="font-mono">VIBEM_RUN_MASTER_URL</code>)
      on the master, restart it and create a new token.
    </>,
    <>
      A TLS or <code className="font-mono">ca_mismatch</code> error: copy the whole line again, with its CA pin{' '}
      <code className="font-mono">VIBEM_JOIN_CA_SHA256</code>.
    </>,
  ];
}

/** "Not joined yet" with the hints of {@link joinHints}, in the dialog and under the tokens list. */
export function NotJoinedHints({
  masterUrl,
  lead,
  boxed = false,
}: {
  masterUrl?: string;
  lead: ReactNode;
  /** In a dialog: a bordered box; in a card: a padded row. */
  boxed?: boolean;
}) {
  const mode = useKitMode();
  return (
    <div
      role="status"
      data-testid="not-joined"
      className={`flex flex-col gap-1.5 text-[13px] text-tx2 ${boxed ? 'rounded-md border border-bd bg-s1 px-3 py-2.5' : 'border-t border-bd px-4 py-3'}`}
    >
      <p className="flex flex-wrap items-center gap-2">
        <Pill tone="yellow">not joined yet</Pill>
        <span className="min-w-0">{lead}</span>
      </p>
      <ul className="ml-4 list-disc space-y-1 text-[12px] text-tx2">
        {joinHints(masterUrl, mode).map((h, i) => (
          <li key={i} className="break-words">
            {h}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "expires in 3 h" / "expired 2 d ago" / "never expires" (tokens without an expiry). */
export function expiryLabel(expiresAt: string | null, now = Date.now()): { text: string; expired: boolean } {
  if (!expiresAt) return { text: 'never expires', expired: false };
  const at = Date.parse(expiresAt);
  if (at <= now) return { text: `expired ${ago(expiresAt, now)}`, expired: true };
  const mins = Math.round((at - now) / 60_000);
  if (mins < 60) return { text: `expires in ${Math.max(1, mins)} min`, expired: false };
  const hours = Math.round(mins / 60);
  if (hours < 48) return { text: `expires in ${hours} h`, expired: false };
  return { text: `expires in ${Math.round(hours / 24)} d`, expired: false };
}

export function JoinTokensCard() {
  const mode = useKitMode();
  const qc = useQueryClient();
  const q = useQuery(joinTokensQuery);
  const now = useNow(30_000);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.ops.deleteToken({ params: { id } }),
    // Also after a refusal (VM-2569): a token that is gone already leaves the list.
    onSettled: () => void qc.invalidateQueries({ queryKey: ['tokens'] }),
  });
  // One mutation serves every row: each dialog starts without the error of the one before.
  const ask = (t: ApiToken | null) => {
    revoke.reset();
    setRevoking(t);
  };
  const tokens = [...(q.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const waiting = tokens.filter((t) => notJoinedYet(t, now));
  return (
    <Card>
      <CardHeader title="Join tokens" right={<span className="font-mono">{q.data ? tokens.length : ''}</span>} />
      {errorWithoutData(q) ? <QueryLoadError what="the join tokens" q={q} /> : null}
      <QueryRefreshError what="the join tokens" q={q} />
      {q.isPending ? <Note>Loading…</Note> : null}
      {q.data && tokens.length === 0 ? (
        <Note>
          No unused join tokens. Manual <b>{addNodeLabel(mode)}</b> creates one; it is used up when its{' '}
          {plainTerm('node', mode)} joins.
        </Note>
      ) : null}
      {tokens.length > 0 ? (
        <ul className="divide-y divide-bd" aria-label="Join tokens">
          {tokens.map((t) => {
            const exp = expiryLabel(t.expires_at);
            return (
              <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[13px]">
                <span className="min-w-0 flex-1 basis-40 break-words font-medium text-tx">
                  {t.name || 'join token'}
                </span>
                {notJoinedYet(t, now) ? <Pill tone="yellow">not joined yet</Pill> : null}
                <span className="text-[12px] text-tx3">created {ago(t.created_at, now)}</span>
                {exp.expired ? (
                  <Pill tone="gray">{exp.text}</Pill>
                ) : (
                  <span className="text-[12px] text-tx3">{exp.text}</span>
                )}
                <Button kind="danger" label={`Revoke ${t.name || 'join token'}`} onClick={() => ask(t)}>
                  Revoke…
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {waiting.length > 0 ? (
        <NotJoinedHints
          lead={
            waiting.length === 1
              ? `“${waiting[0]!.name || 'join token'}” was created ${ago(waiting[0]!.created_at, now)} and is still unused — a join takes seconds.`
              : `${waiting.length} tokens were created minutes ago and are still unused — a join takes seconds.`
          }
        />
      ) : null}
      {revoking ? (
        <Dialog
          title={`Revoke “${revoking.name || 'join token'}”?`}
          onClose={() => ask(null)}
          actions={
            <>
              <Button onClick={() => ask(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null) })}
              >
                Revoke
              </Button>
            </>
          }
        >
          <p>
            A machine that has not joined yet cannot join with this token any more.{' '}
            {mode === 'simple' ? 'Machines' : 'Nodes'} already joined stay.
          </p>
          {revoke.error ? <Note tone="red">{errorMessage(revoke.error)}</Note> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
