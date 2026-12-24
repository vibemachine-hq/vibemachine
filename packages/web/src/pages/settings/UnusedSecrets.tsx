/**
 * "Delete N unused secrets…" of Settings › Secrets (VM-2836, expert mode, owner): the secrets the master created from
 * pasted values that nothing references any more, as the master lists them (`POST /secrets/cleanup` dry run). The
 * question names each one, and only those are sent: a secret that became unused meanwhile is not deleted unseen.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UnusedSecrets } from '@vibem/shared';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { ErrorLine } from '../../ui/kit.js';
import { Button, ConfirmDialog } from '../controls.js';

/** Under `['secrets']`, so every change of a secret asks again. */
export const UNUSED_SECRETS_KEY = ['secrets', 'unused'] as const;

const secrets = (n: number) => `${n} unused ${n === 1 ? 'secret' : 'secrets'}`;

export function UnusedSecretsButton() {
  const qc = useQueryClient();
  const owner = useMe().data?.scope === 'owner';
  // The names as shown: a refresh behind the open question does not change what it deletes.
  const [asking, setAsking] = useState<string[] | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const q = useQuery({
    queryKey: UNUSED_SECRETS_KEY,
    enabled: owner,
    queryFn: async () => ((await api.ops.cleanupSecrets({ body: { dry_run: true } })) as UnusedSecrets).unused_secrets,
  });
  const del = useMutation({
    mutationFn: (names: string[]) => api.ops.cleanupSecrets({ body: { names } }) as Promise<UnusedSecrets>,
    onSuccess: (r, names) => {
      setAsking(null);
      setDone(deletedText(names, r.deleted_secrets));
      void qc.invalidateQueries({ queryKey: ['secrets'] });
    },
  });
  const names = q.data ?? [];
  // Others cannot open the vault at all: the page says so where the list would be.
  if (!owner) return null;
  if (!q.error && names.length === 0 && !done) return null;
  return (
    <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-2">
      {q.error ? (
        <ErrorLine className="text-[12px]">{`Unused secrets are not known: ${errorMessage(q.error)}`}</ErrorLine>
      ) : names.length ? (
        <Button
          kind="danger"
          onClick={() => {
            del.reset();
            setDone(null);
            setAsking(names);
          }}
        >
          <Trash2 size={13} aria-hidden="true" />
          {`Delete ${secrets(names.length)}…`}
        </Button>
      ) : null}
      {done ? (
        <p role="status" className="min-w-0 text-[12px] text-tx2 [overflow-wrap:anywhere]">
          {done}
        </p>
      ) : null}
      {asking ? (
        <DeleteUnusedDialog
          names={asking}
          pending={del.isPending}
          error={del.error}
          onConfirm={() => del.mutate(asking)}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </div>
  );
}

/** What happened to the listed secrets: one that something uses again stays. */
export function deletedText(asked: readonly string[], deleted: readonly string[]): string {
  const kept = asked.filter((n) => !deleted.includes(n));
  const head = `Deleted ${deleted.length} ${deleted.length === 1 ? 'secret' : 'secrets'}.`;
  return kept.length ? `${head} Not deleted, because in use again or already gone: ${kept.join(', ')}.` : head;
}

export function DeleteUnusedDialog({
  names,
  pending,
  error,
  onConfirm,
  onClose,
}: {
  names: readonly string[];
  pending: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      title={`Delete ${secrets(names.length)}?`}
      action={`Delete ${names.length}`}
      pending={pending}
      error={error}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <div className="flex min-w-0 flex-col gap-3">
        <p>
          VibeMachine created these from values you pasted, and nothing uses them now. Their values cannot be restored.
        </p>
        <ul
          aria-label="Secrets that are deleted"
          className="flex flex-col divide-y divide-bd rounded-md border border-bd"
        >
          {names.map((n) => (
            <li key={n} className="min-w-0 px-2.5 py-1.5 font-mono text-[12px] text-tx">
              {n}
            </li>
          ))}
        </ul>
        <p className="text-[12px] text-tx3">
          Secrets you added by hand are never in this list. Did you just move the secrets to this master? Import its
          projects and settings first: until then nothing uses them.
        </p>
      </div>
    </ConfirmDialog>
  );
}
