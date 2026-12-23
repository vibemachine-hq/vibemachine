// VM-2222 (core bug hunt, plcx): the inbox card "dev runs wait for a node" lists a node that does not exist.
// nodeRefusals splits the placement refusal on `; `, but a memory refusal holds one itself ("…used 427 MB; reserved
// mode: OOM kill…"), so the reason is cut in two and its second half becomes a node named "reserved mode".
// Expected: one line per node with its whole reason (placement-wait.ts: "Per node: its name and refusal").
import { expect, it } from 'vitest';
import { resourceShortfall } from '../../../../packages/master/src/runs/resources.js';
import { nodeRefusals } from '../../../../packages/master/src/scheduler/placement-wait.js';

/** The refusal placement writes for a node with one active run, with or without the fallback to reserved memory. */
function refusal(fallback: string | null, memory = 3072): string {
  const node = { effective_resources: { allocatable: { cpus: null, memory_mb: 4096, disk_gb: null, pids: null } } };
  const resources = { requests: { cpus: 1, memory_mb: memory, disk_gb: 0, pids: 0 } };
  const active = [
    { id: 'r1', mode: 'dev', status: 'running', resources: { requests: { cpus: 1, memory_mb: 3072, disk_gb: 0, pids: 0 } } },
  ];
  const live = {
    usedMb: () => 427,
    idle: () => false,
    freeMb: 8000,
    minFreeMb: 512,
    counting: { mode: 'used', headroomPct: 30, floorMb: 512, windowMin: 30, peakMb: () => 427, fallback, pressure: null },
  };
  return resourceShortfall(node as never, resources as never, active as never, live as never)!;
}
const split = (reason: string) =>
  nodeRefusals(`no node can take the run: pi: ${reason}; big: cordoned`).map(({ node, reason: r }) => [node, r]);

it('control: a refusal without `; ` gives one line per node', () => {
  const reason = refusal(null, 3800);
  expect(split(reason)).toEqual([
    ['pi', reason],
    ['big', 'cordoned'],
  ]);
});

it('a memory refusal that names the fallback to reserved mode stays one line of its node', () => {
  const reason = refusal('OOM kill of run r0 on pi at 14:05 UTC');
  expect(reason).toContain('; reserved mode: OOM kill');
  expect(split(reason)).toEqual([
    ['pi', reason],
    ['big', 'cordoned'],
  ]);
});
