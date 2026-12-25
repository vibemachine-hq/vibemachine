/**
 * The node's deploy targets (VM-257), read-only: what its hello listed from the owner's `deploy-targets.json` on the
 * host (SPEC §17.45.8) — the targets pipeline node steps with a `docker_target` may use there, and the entries the
 * node refused with why. Editing
 * stays on the host: no master or run can widen a target.
 */
import type { Node } from '@vibem/shared';
import { Card, CardHeader, Note, Pill } from '../ui/kit.js';
import { useCatalogText } from '../ui/simple.js';

export function NodeDeployTargetsCard({ node: n }: { node: Node }) {
  const words = useCatalogText();
  const t = n.deploy_targets;
  return (
    <Card>
      <CardHeader title="Deploy targets" right={<span className="text-tx3">read-only</span>} />
      {!t ? (
        <Note>{words('Not connected: the node lists its deploy targets when it connects.')}</Note>
      ) : t.names.length === 0 && t.refused.length === 0 ? (
        <Note>
          {words('None. The owner declares them on this node in')}{' '}
          <span className="font-mono">deploy-targets.json</span> (its data dir); a pipeline node step with a{' '}
          <span className="font-mono">docker_target</span> {words('runs only on a node that lists it.')}
        </Note>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
          {t.names.length ? (
            <div className="flex flex-wrap gap-1.5" aria-label="Deploy targets">
              {t.names.map((name) => (
                <Pill key={name} tone="teal" mono>
                  {name}
                </Pill>
              ))}
            </div>
          ) : (
            <p className="text-tx3">No usable target.</p>
          )}
          {t.refused.length ? (
            <ul className="flex flex-col gap-1.5" aria-label="Refused entries">
              {t.refused.map((r) => (
                <li key={r.name} className="min-w-0 break-words">
                  <Pill tone="yellow" mono>
                    {r.name === '*' ? 'file' : r.name}
                  </Pill>{' '}
                  <span className="text-tx2">refused: {r.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="text-[12px] text-tx3">
            {words('Edited only on the node (')}
            <span className="font-mono">deploy-targets.json</span>{' '}
            {words('in its data dir); a change shows after the node reconnects.')}
          </p>
        </div>
      )}
    </Card>
  );
}
