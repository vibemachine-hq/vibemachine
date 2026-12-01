/**
 * Unused join tokens on the Nodes page (task VM-186; the CLI's `vibem node token ls|rm`, VM-181): name, created,
 * expires, Revoke with a confirmation. A token is used up when its node joins, so the list is what still could join —
 * the secret is never shown again. Queries are keyed under `['tokens', …]` like the API tokens of Settings.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiToken } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { ago } from '../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../ui/kit.js';
import { Button, Dialog } from './controls.js';

export const JOIN_TOKENS_KEY = ['tokens', 'join'] as const;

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
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: JOIN_TOKENS_KEY,
    queryFn: async () =>
      (await api.ops.listTokens({ query: { filter: { scope: { eq: 'join' } }, limit: 500 } as never }))
        .items as ApiToken[],
  });
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const revoke = useMutation({
    mutationFn: (id: string) => api.ops.deleteToken({ params: { id } }),
    onSuccess: () => {
      setRevoking(null);
      void qc.invalidateQueries({ queryKey: ['tokens'] });
    },
  });
  const tokens = [...(q.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <Card>
      <CardHeader title="Join tokens" right={<span className="font-mono">{q.data ? tokens.length : ''}</span>} />
      {q.error ? <Note tone="red">{errorMessage(q.error)}</Note> : null}
      {q.isPending ? <Note>Loading…</Note> : null}
      {q.data && tokens.length === 0 ? (
        <Note>
          No unused join tokens. Manual <b>Add node</b> creates one; it is used up when its node joins.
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
                <span className="text-[12px] text-tx3">created {ago(t.created_at)}</span>
                {exp.expired ? (
                  <Pill tone="gray">{exp.text}</Pill>
                ) : (
                  <span className="text-[12px] text-tx3">{exp.text}</span>
                )}
                <Button kind="danger" label={`Revoke ${t.name || 'join token'}`} onClick={() => setRevoking(t)}>
                  Revoke…
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {revoking ? (
        <Dialog
          title={`Revoke “${revoking.name || 'join token'}”?`}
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
          <p>A machine that has not joined yet cannot join with this token any more. Nodes already joined stay.</p>
          {revoke.error ? <Note tone="red">{errorMessage(revoke.error)}</Note> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
