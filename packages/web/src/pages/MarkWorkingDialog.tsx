/**
 * Accounts › "Mark as working again" (task VM-2820): sets a login marked invalid back to ok, on one node or everywhere
 * (`PATCH /accounts/:id {state: ok, node?}`), for a login repaired outside VibeMachine or refused by mistake.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Account } from '@vibem/shared';
import { useState } from 'react';
import { useMe } from '../auth/AuthGate.js';
import { api } from '../lib/api.js';
import { accountError } from './AccountAdd.js';
import { ErrorLine } from '../ui/kit.js';
import { Button, Dialog } from './controls.js';

type Marked = Pick<Account, 'state' | 'node_states'>;

/** The nodes whose login is marked invalid. */
export function invalidNodes(a: Pick<Account, 'node_states'>): string[] {
  return Object.keys(a.node_states).filter((id) => a.node_states[id]?.state === 'invalid');
}

/** Whether there is anything to set back: the account itself or a login on a node. */
export function markedInvalid(a: Marked): boolean {
  return a.state === 'invalid' || invalidNodes(a).length > 0;
}

/**
 * The PATCH bodies for a choice (`null` = everywhere). An account that is not invalid itself is cleared node by node:
 * `state: ok` without a node would also drop a limit it waits for.
 */
export function markBodies(a: Marked, node: string | null): { state: 'ok'; node?: string }[] {
  if (node !== null) return [{ state: 'ok', node }];
  if (a.state === 'invalid') return [{ state: 'ok' }];
  return invalidNodes(a).map((id) => ({ state: 'ok', node: id }));
}

export function MarkWorkingDialog({
  account: a,
  nodeNames,
  node = null,
  onClose,
}: {
  account: Account;
  nodeNames: ReadonlyMap<string, string>;
  /** Start with this node chosen (null: everywhere). */
  node?: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const me = useMe().data;
  const refused = me && me.scope !== 'owner' ? 'Only the owner can change an account.' : null;
  const nodes = invalidNodes(a);
  const [choice, setChoice] = useState<string | null>(
    node ?? (nodes.length === 1 && a.state !== 'invalid' ? nodes[0]! : null),
  );
  const save = useMutation({
    mutationFn: async () => {
      let version = a.version;
      for (const body of markBodies(a, choice)) {
        const next = (await api.ops.updateAccount({ params: { id: a.id }, body }, { ifVersion: version })) as Account;
        version = next.version;
      }
    },
    onSuccess: onClose,
    onSettled: () => void qc.invalidateQueries({ queryKey: ['accounts'] }),
  });
  const name = (id: string) => nodeNames.get(id) ?? id.slice(-6);
  const options: [string | null, string][] = [
    ...(nodes.length !== 1 || a.state === 'invalid' ? [[null, 'Everywhere'] as [null, string]] : []),
    ...nodes.map((id) => [id, `Only on ${name(id)}`] as [string, string]),
  ];
  return (
    <Dialog
      title={`Mark ${a.name} as working again?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={save.isPending || refused !== null}
            title={refused ?? undefined}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'Saving…' : 'Mark as working'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {options.length > 1 ? (
          <fieldset className="flex flex-col">
            <legend className="mb-1 text-[12px] text-tx3">Where</legend>
            {options.map(([id, label]) => (
              <label key={id ?? 'all'} className="flex min-h-8 items-center gap-2 text-tx max-md:min-h-11">
                <input type="radio" name="mark-where" checked={choice === id} onChange={() => setChoice(id)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <p className="text-tx">{options[0]?.[1] ?? 'Everywhere'}</p>
        )}
        <p>
          Runs use the login again. This does not repair it: if the provider still refuses it, the next run or login
          check fails and marks it invalid again. Then log in again instead.
        </p>
        {refused ? <p className="text-[12px] text-tx3">{refused}</p> : null}
        {save.error ? <ErrorLine>{accountError(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  );
}
