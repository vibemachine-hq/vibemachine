/**
 * "Delete account logins on this machine…" (task VM-2830): before a machine is given away the owner removes the
 * provider logins stored on it (`POST /nodes/:id/wipe-accounts`). The dialog lists them, asks for the node's name and
 * then says what was deleted and what a running session still holds. In the node's ⋮ menu and in "Remove node" (expert mode).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Account, Node, NodeAccountsWiped } from '@vibem/shared';
import { useState } from 'react';
import { useMe } from '../auth/AuthGate.js';
import { api } from '../lib/api.js';
import { plural } from '../ui/format.js';
import { AccountLabel } from '../ui/accountColors.js';
import { ErrorLine, Note } from '../ui/kit.js';
import { useCatalogText, useErrorText } from '../ui/simple.js';
import { Button, Dialog, INPUT } from './controls.js';

/** The accounts with a login stored on the node; a key or token in the vault is not on it. */
export function loginsOn(accounts: readonly Account[], nodeId: string): Account[] {
  return accounts.filter((a) => !a.secret && (a.nodes.includes(nodeId) || a.node_states[nodeId] !== undefined));
}

/** Why the logins cannot be deleted now: only the owner may, and only a connected node can. */
export function deleteLoginsBlocked(
  node: { name: string; connected: boolean },
  scope: string | undefined,
): string | null {
  if (scope !== undefined && scope !== 'owner') return 'Only the owner can delete account logins.';
  if (!node.connected) {
    return `${node.name} is not connected, so its logins cannot be deleted from here. If the machine is lost, sign it out in the settings of each provider account.`;
  }
  return null;
}

export interface DeleteLoginsViewProps {
  node: { name: string };
  /** Undefined while they load. */
  logins: readonly Pick<Account, 'id' | 'name' | 'color' | 'provider'>[] | undefined;
  loadError?: unknown;
  blocked: string | null;
  typed: string;
  onTyped: (v: string) => void;
  pending: boolean;
  error?: unknown;
  result?: Pick<NodeAccountsWiped, 'removed' | 'busy'> | undefined;
  /** An account's name by the id the node reports; unknown ones keep their id. */
  nameOf: (id: string) => string;
  onDelete: () => void;
  onClose: () => void;
}

export function DeleteLoginsView(p: DeleteLoginsViewProps) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const { node, logins, result, blocked } = p;
  const names = (ids: readonly string[]) => ids.map(p.nameOf).join(', ');
  const some = (logins?.length ?? 0) > 0;
  return (
    <Dialog
      title={`Delete account logins on ${node.name}?`}
      onClose={p.onClose}
      actions={
        result || (logins && !some) ? (
          <Button onClick={p.onClose}>Close</Button>
        ) : (
          <>
            <Button onClick={p.onClose}>Cancel</Button>
            <Button
              kind="danger"
              disabled={!some || p.pending || blocked !== null || p.typed.trim() !== node.name}
              title={blocked ?? undefined}
              onClick={p.onDelete}
            >
              {p.pending ? 'Deleting…' : 'Delete logins'}
            </Button>
          </>
        )
      }
    >
      {result ? (
        <div role="status" className="flex flex-col gap-2" data-testid="logins-deleted">
          <p className="break-words">
            {result.removed.length
              ? `Deleted ${plural(result.removed.length, 'login')}: ${names(result.removed)}.`
              : 'No login was deleted.'}
          </p>
          {result.busy.length ? (
            <p className="break-words text-yellow">
              Still there, because a session uses {result.busy.length === 1 ? 'it' : 'them'}: {names(result.busy)}.
              Delete again once the session has ended.
            </p>
          ) : null}
        </div>
      ) : p.loadError ? (
        <ErrorLine className="break-words">{errorText(p.loadError)}</ErrorLine>
      ) : !logins ? (
        <Note>Loading…</Note>
      ) : !some ? (
        <p>No account is logged in on this machine.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <ul className="flex flex-col gap-1.5" aria-label="Logins on this machine">
            {logins.map((a) => (
              <li key={a.id} className="flex min-w-0 flex-wrap items-center gap-x-2">
                <AccountLabel name={a.name} color={a.color} className="max-w-full font-[650]" />
                <span className="font-mono text-[11px] text-tx3">{a.provider}</span>
              </li>
            ))}
          </ul>
          <p>
            {words(
              `Runs on this node can no longer use ${logins.length === 1 ? 'this account' : 'these accounts'} until you log in again. Logins on other nodes and keys in the vault stay.`,
            )}
          </p>
          {blocked ? (
            <p role="status" className="break-words text-yellow">
              {blocked}
            </p>
          ) : (
            <label className="flex flex-col gap-1">
              <span>
                Type <b className="break-all font-mono">{node.name}</b> to confirm
              </span>
              <input
                value={p.typed}
                onChange={(e) => p.onTyped(e.target.value)}
                data-discard-ok
                aria-label={words('Node name to confirm deleting its logins')}
                autoComplete="off"
                className={`${INPUT} font-mono`}
              />
            </label>
          )}
          {p.error ? <ErrorLine className="break-words">{errorText(p.error)}</ErrorLine> : null}
        </div>
      )}
    </Dialog>
  );
}

export function DeleteLoginsDialog({
  node: n,
  connected,
  onClose,
}: {
  node: Pick<Node, 'id' | 'name'>;
  connected: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const me = useMe().data;
  const [typed, setTyped] = useState('');
  const accounts = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const wipe = useMutation({
    mutationFn: () => api.ops.wipeNodeAccounts({ params: { id: n.id } }) as Promise<NodeAccountsWiped>,
    onSettled: () => void qc.invalidateQueries({ queryKey: ['accounts'] }),
  });
  return (
    <DeleteLoginsView
      node={n}
      logins={accounts.data && loginsOn(accounts.data, n.id)}
      loadError={accounts.data ? undefined : accounts.error}
      blocked={deleteLoginsBlocked({ name: n.name, connected }, me?.scope ?? undefined)}
      typed={typed}
      onTyped={setTyped}
      pending={wipe.isPending}
      error={wipe.error}
      result={wipe.data}
      nameOf={(id) => accounts.data?.find((a) => a.id === id || a.name === id)?.name ?? id}
      onDelete={() => wipe.mutate()}
      onClose={onClose}
    />
  );
}
