// Danger mode C (task VM-460): "Take this check" hands an owner check to the global controller's danger session, which
// runs it on the host and answers with evidence. A real master with its in-process node; the node's host runtime is
// played by local processes and the controller by the mock Codex CLI, whose turns replay what a session that ran the
// check does (recorded tool output of the host IT, the answer through `vibem`) — no provider calls.
import type { InboxItem, Run, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { TAKEN_NOTE } from '../src/inbox/service.js';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  if (world) {
    for (const r of world.db.repos.runs.list({}) as Run[]) {
      if (!r.ended_at) await world.api('POST', `/runs/${r.id}/stop`, {}).catch(() => undefined);
    }
    await world.close();
  }
  world = undefined;
});

/** What `scripts/host-it.sh` printed when the check was run on a host (recorded, replayed by the mock session). */
const HOST_IT_OUTPUT = [
  '$ scripts/host-it.sh',
  ' ✓ packages/node/test/host.it.test.ts (3 tests) 41.2s',
  ' Test Files  1 passed (1)',
  '      Tests  3 passed (3)',
];

async function ownerCheck(w: World, title: string, steps: string): Promise<{ task: Task; item: InboxItem }> {
  const task = await w.addTask(title, { acceptance: ['works on the host'] });
  w.db.repos.tasks.update(task.id, { status: 'review' });
  const res = await w.api<Task>('POST', `/tasks/${task.key}/wait-owner`, {
    run_steps: [steps],
    run_cannot: 'a run has no systemd',
    verified: 'Unit tests pass; the run has no systemd.',
    verified_in: 'fixtures',
    evidence: 'packages/master/test/owner-check.test.ts',
    left_for_owner: 'a host with systemd',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { task, item: w.db.repos.inbox.get(res.body.waiting_on!) as InboxItem };
}

describe('owner checks taken by the global controller in danger mode (VM-460)', () => {
  it(
    'runs the check, answers Done with evidence; a check needing the owner stays open with a note',
    {
      timeout: 120_000,
    },
    async () => {
      world = await createWorld({ hostRuntime: true, hostRepos: true, providers: ['codex'] });
      const w = world;
      const profile = { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 2 };
      const global = (w.db.repos.config.get()?.data ?? {}) as Record<string, unknown>;
      w.db.repos.config.put({
        ...global,
        modes: { dev: profile, test: profile, merge: profile },
        controller: { model: 'mock', effort: 'low' },
        resources: { mem_limit_mb: 512, cpus: 1, pids: 128 },
      } as never);

      const host = await ownerCheck(w, 'host runtime units', 'Run `scripts/host-it.sh` on the host: "3 passed".');
      const phone = await ownerCheck(w, 'push on the phone', 'Install the PWA on your phone and wait for a push.');

      // Outside danger mode nothing is taken.
      const off = await w.api<{ error: { message: string } }>('POST', `/inbox/${host.item.id}/take`);
      expect(off.status).toBe(409);
      expect(off.body.error.message).toMatch(/only in danger mode/);
      // Only owner checks are taken.
      const q = await w.api<InboxItem>('POST', '/inbox', { type: 'question', title: 'Which colour?' });
      w.db.repos.config.put({
        ...(w.db.repos.config.get()?.data as object),
        controllers: {
          danger_mode: true,
          danger_mode_until: new Date(Date.now() + 3_600_000).toISOString(),
          danger_mode_node: w.node.node.id,
        },
      } as never);
      expect((await w.api('POST', `/inbox/${q.body.id}/take`)).status).toBe(400);

      // The controller's turns: what a danger session that ran the check does (skill owner-checks).
      const evidence =
        'Tested the run branch. Ran: scripts/host-it.sh -> Tests 3 passed (3) (packages/node/test/host.it.test.ts, ' +
        '41 s). Not checked: nothing; units vibem-run-it-* stopped and reset.';
      w.byMode.controller = JSON.stringify({
        turns: [
          {
            match: 'push on the phone',
            steps: [
              { vibem: `inbox say ${phone.item.id} "needs the owner: a push to the owner's phone - no device here"` },
              'Left it open: needs your phone.',
            ],
          },
          {
            match: 'host runtime units',
            steps: [
              { shell: `printf '%s\\n' ${HOST_IT_OUTPUT.map((l) => `'${l}'`).join(' ')}` },
              // An answer without evidence is refused by the master.
              { shell: `vibem inbox answer ${host.item.id} done || echo REFUSED` },
              { vibem: `inbox answer ${host.item.id} done -m "${evidence}"` },
              `Batch: ${host.task.key} Done (host-it 3 passed). Cleaned up the worktree.`,
            ],
          },
        ],
      });

      const taken = await w.api<{ ok: true; run_id: string }>('POST', `/inbox/${host.item.id}/take`);
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
      const runId = taken.body.run_id;
      // The danger session: host runtime with full machine access on the mode's node.
      const run = w.db.repos.runs.get(runId) as Run;
      expect(run).toMatchObject({ mode: 'controller', runtime: 'host', full_access: true, node_id: w.node.node.id });

      await until(() => w.task(host.task.key).status === 'done', 60_000, `${host.task.key} done`).catch((err) => {
        throw new Error(`${String(err)}\n${w.diagnose(w.db.repos.runs.get(runId) as Run)}`);
      });
      const answered = w.db.repos.inbox.get(host.item.id) as InboxItem;
      expect(answered.status).toBe('resolved');
      expect(answered.answer).toMatchObject({ option: 'done', text: evidence, by: 'controller:global' });
      expect(answered.thread.map((m) => m.text)).toContain(TAKEN_NOTE);
      // A closed check is not taken again.
      expect((await w.api('POST', `/inbox/${host.item.id}/take`)).status).toBe(409);
      // The session's turn matched the take message (it names the task); its tool output is in the transcript: the
      // recorded host IT lines, and the master's refusal of an answer without evidence.
      const transcript = async () =>
        JSON.stringify(
          (await w.api<{ items: unknown[] }>('GET', `/runs/${runId}/transcript?format=raw&limit=1000`)).body,
        );
      await until(() => w.db.repos.runs.get(runId)?.status === 'idle' || null, 30_000, 'first turn over');
      const text = await transcript();
      expect(text).toContain('Tests  3 passed (3)');
      expect(text).toContain('answers an owner check only with its evidence');

      // The second check needs the owner's phone: the session notes it and answers nothing.
      expect((await w.api('POST', `/inbox/${phone.item.id}/take`)).status).toBe(200);
      await until(
        () =>
          (w.db.repos.inbox.get(phone.item.id) as InboxItem).thread.some((m) => m.text.startsWith('needs the owner:')),
        60_000,
        'needs-the-owner note',
      );
      expect(w.db.repos.inbox.get(phone.item.id)).toMatchObject({ status: 'open', answer: null });
      expect(w.task(phone.task.key).status).toBe('waiting');
    },
  );
});
