/**
 * Test machines (SPEC §17.43, VM-2829): those of a run (run page › Details) or on a node (node page › System), with
 * Remove. The lists refresh on the `test_machine.*` events (`lib/events.tsx`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TestMachine, TestMachineList } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../auth/AuthGate.js';
import { api } from '../lib/api.js';
import { fullTime, until } from '../ui/format.js';
import { EntityLink } from '../ui/EntityLink.js';
import { Card, CardHeader, ErrorLine, LoadError, Note, QueryRefreshError, StatusPill } from '../ui/kit.js';
import { useCatalogText } from '../ui/simple.js';
import { Button, ConfirmDialog } from './controls.js';
import { shortRun } from './runs/model.js';

type Scope = { run: string } | { node: string };

export const ONLY_OWNER_SEES = 'Only the owner can see and remove test machines.';

export function TestMachinesCard({
  scope,
  runLink,
}: {
  scope: Scope;
  /** The page of a run, on a node's list. */
  runLink?: (runId: string) => string | null;
}) {
  const qc = useQueryClient();
  const me = useMe().data;
  const refused = me && me.scope !== 'owner' ? ONLY_OWNER_SEES : null;
  const [removing, setRemoving] = useState<TestMachine | null>(null);
  const q = useQuery({
    queryKey: ['test-machines', scope],
    enabled: refused === null,
    queryFn: () =>
      'run' in scope
        ? api.ops.getTestMachines({ params: { id: scope.run } })
        : api.ops.getNodeTestMachines({ params: { id: scope.node } }),
    // The node removes an expired machine by itself, without an event.
    refetchInterval: (r) => (r.state.data?.items.length ? 60_000 : false),
  });
  const remove = useMutation({
    mutationFn: (tm: TestMachine) => api.ops.removeTestMachine({ params: { id: tm.run_id, tm: tm.id } }),
    onSuccess: () => setRemoving(null),
    onSettled: () => qc.invalidateQueries({ queryKey: ['test-machines'] }),
  });
  return (
    <Card>
      <CardHeader
        title="Test machines"
        right={q.data?.items.length ? <span className="font-mono">{q.data.items.length}</span> : null}
      />
      <QueryRefreshError what="the test machines" q={q} />
      {refused ? (
        <Note>{refused}</Note>
      ) : q.error && !q.data ? (
        <LoadError what="the test machines" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : (
        <TestMachinesView
          list={q.data}
          of={'run' in scope ? 'run' : 'node'}
          runLink={runLink}
          onRemove={(tm) => {
            remove.reset();
            setRemoving(tm);
          }}
        />
      )}
      {removing ? (
        <ConfirmDialog
          title={`Remove ${removing.id}?`}
          action="Remove"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        >
          {`The test machine on ${removing.node} and everything in it are deleted. A script the run has going in it stops.`}
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

export function TestMachinesView({
  list,
  of,
  runLink,
  onRemove,
}: {
  list: TestMachineList;
  of: 'run' | 'node';
  runLink?: ((runId: string) => string | null) | undefined;
  onRemove: (tm: TestMachine) => void;
}) {
  const words = useCatalogText();
  return (
    <>
      {list.errors.map((e) => (
        <ErrorLine key={e.node} className="px-4 pt-3 text-[12px] break-words">
          {`${e.node} did not answer: ${e.message}`}
        </ErrorLine>
      ))}
      {list.items.length ? (
        <ul className="divide-y divide-bd" aria-label="Test machines">
          {list.items.map((tm) => {
            const href = runLink?.(tm.run_id) ?? null;
            return (
              <li key={tm.id} className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-[13px]">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-[12px] break-all">{tm.id}</span>
                    <StatusPill status={tm.status} />
                  </span>
                  <span className="flex min-w-0 flex-wrap gap-x-3 text-[12px] text-tx2">
                    {of === 'run' ? (
                      <EntityLink to={{ kind: 'node', id: tm.node_id }}>{tm.node}</EntityLink>
                    ) : href ? (
                      <Link to={href} className="text-blue hover:underline" title={tm.run_id}>
                        {shortRun(tm.run_id)}
                      </Link>
                    ) : (
                      <span title={tm.run_id}>{shortRun(tm.run_id)}</span>
                    )}
                    <span>{`${tm.memory_mb} MB memory`}</span>
                    {tm.expires_at ? (
                      <span title={fullTime(tm.expires_at)}>{`expires ${until(tm.expires_at)}`}</span>
                    ) : null}
                  </span>
                </div>
                <Button kind="danger" label={`Remove ${tm.id}`} onClick={() => onRemove(tm)}>
                  Remove
                </Button>
              </li>
            );
          })}
        </ul>
      ) : list.errors.length ? null : (
        <Note>{of === 'run' ? 'This run has no test machine.' : words('No test machine on this node.')}</Note>
      )}
    </>
  );
}
