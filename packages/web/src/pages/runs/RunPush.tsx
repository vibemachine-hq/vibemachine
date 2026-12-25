/** The run page's ⋮ menu (VM-2829): "Push the branch now" and what became of the push in each repo. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Run, RunPushResult } from '@vibem/shared';
import { useState } from 'react';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { ErrorLine } from '../../ui/kit.js';
import { RowMenu } from '../automations/AutomationRow.js';
import { Button, Dialog } from '../controls.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import { shortRun } from './model.js';

/** Why the branch cannot be pushed now; null when it can. */
export function pushRefusal(run: Pick<Run, 'status'>, scope: string | null | undefined): string | null {
  if (scope !== undefined && scope !== 'owner') return NOT_ALLOWED;
  return run.status === 'running' ? null : 'Only while the run is running.';
}

export function RunMenu({ run }: { run: Run }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const [open, setOpen] = useState(false);
  const push = useMutation({
    mutationFn: () => api.ops.pushRun({ params: { id: run.id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['runs'] }),
  });
  const reason = pushRefusal(run, me?.scope);
  return (
    <>
      <RowMenu
        label={`More actions of ${shortRun(run.id)}`}
        items={[
          {
            label: 'Push the branch now',
            disabled: reason !== null || push.isPending,
            reason: reason ?? 'Pushing…',
            onSelect: () => {
              setOpen(true);
              push.mutate();
            },
          },
        ]}
      />
      {open ? (
        <Dialog
          title="Push the branch now"
          onClose={() => setOpen(false)}
          actions={<Button onClick={() => setOpen(false)}>Close</Button>}
        >
          <PushResultView
            result={push.data ?? null}
            pending={push.isPending}
            error={push.error ? errorMessage(push.error) : null}
          />
        </Dialog>
      ) : null}
    </>
  );
}

type RepoResult = RunPushResult['repos'][number];

const sha = (r: RepoResult) => (r.sha ? ` at ${r.sha.slice(0, 7)}` : '');

function outcome(r: RepoResult): string {
  if (r.status === 'pushed') return `Pushed${r.commits ? ` ${plural(r.commits, 'commit')}` : ''}${sha(r)}`;
  if (r.status === 'up_to_date') return `Up to date${sha(r)}`;
  return 'Nothing to push: no commits yet';
}

export function PushResultView({
  result,
  pending,
  error,
}: {
  result: RunPushResult | null;
  pending: boolean;
  error: string | null;
}) {
  if (pending) return <p role="status">Pushing the run's commits. This can take up to two minutes.</p>;
  if (error) return <ErrorLine className="break-words">{`Not pushed: ${error}`}</ErrorLine>;
  if (!result) return null;
  if (!result.repos.length) return <p>This run has no repo it may push to.</p>;
  return (
    <ul className="flex flex-col gap-3" aria-label="Result per repo">
      {result.repos.map((r) => (
        <li key={r.repo} className="flex min-w-0 flex-col gap-0.5">
          <span className="font-semibold break-words text-tx">{r.repo}</span>
          {r.branch ? <span className="font-mono text-[12px] break-all">{r.branch}</span> : null}
          {r.status === 'error' ? (
            <ErrorLine className="[overflow-wrap:anywhere] whitespace-pre-wrap">
              {`Refused: ${r.error ?? 'the node gave no reason'}`}
            </ErrorLine>
          ) : (
            <span>{outcome(r)}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
