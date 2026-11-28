// Runbooks on the real platform (SPEC §17.34, tasks 456/457 — testing session 46): master, in-process node and the
// mock Claude CLI as local processes (no Docker, no subscription). A runbook run is a chat session whose first message
// is the filled prompt; when it ends the runbook records the end, publishes runbook.finished and the run's summary is
// tagged runbook:<name>.
import type { Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('runbooks on the platform (tasks 456, 457)', () => {
  it(
    'run on demand: the chat gets the filled prompt, its end is recorded on the runbook and tags the summary',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE } } });
      const w = world;
      const created = await w.api<{ id: string }>('POST', '/projects/demo/runbooks', {
        name: 'Debloat TV',
        prompt: 'Connect to {{ip}} and remove {{packages}}.',
        inputs: [{ name: 'ip' }, { name: 'packages', default: 'com.tcl.ads' }],
        requires: { tools: ['adb'], devices: ['Living room TV'] },
        expected_result: 'the apps are gone',
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const rb = created.body.id;
      // The session writes its first message into a file and commits it, so the test sees exactly what it got.
      w.queue = [
        JSON.stringify({
          turns: [
            {
              steps: [
                { write: { path: 'notes/runbook-prompt.txt', content: '{{prompt}}\n' } },
                { commit: 'chore: runbook done' },
                'Runbook finished: the apps are gone.',
              ],
            },
          ],
        }),
      ];
      const started = await w.api<Run>('POST', `/runbooks/${rb}/run`, { inputs: { ip: '10.0.0.7' } });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const id = started.body.id;
      expect(started.body).toMatchObject({ mode: 'chat' });
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Runbook finished')),
        30_000,
        'the runbook answer',
      ).catch(async (e) => {
        throw new Error(`${e}\n${w.diagnose(w.db.repos.runs.get(id) as Run)}`);
      });
      const last = await w.api<{ last_run_id: string | null; last_run_at: string | null }>('GET', `/runbooks/${rb}`);
      expect(last.body).toMatchObject({ last_run_id: id, last_run_at: null });

      const stopped = await w.api<Run>('POST', `/runs/${id}/stop`, {});
      expect(stopped.status).toBe(200);
      const ended = await w.waitEnded(id);

      // The prompt with inputs (given + default), needs and the expected result reached the session.
      const prompt =
        w.show(`vibem/chat-${id.toLowerCase()}`, 'notes/runbook-prompt.txt') ??
        w.show('main', 'notes/runbook-prompt.txt');
      expect(prompt, w.diagnose(ended)).toContain('Connect to 10.0.0.7 and remove com.tcl.ads.');
      expect(prompt).toContain('the apps are gone');
      expect(prompt).not.toContain('{{');

      const after = await until(
        () => {
          const r = w.db.repos.runbooks.get(rb);
          return r?.last_run_at ? r : null;
        },
        15_000,
        'runbook last_run_at',
      );
      expect(after.last_run_id).toBe(id);
      const finished = w.db.repos.events.list({ type: 'runbook.finished' });
      expect(finished).toHaveLength(1);
      expect(JSON.stringify(finished[0]!.data)).toContain(id);
      await expect
        .poll(
          () =>
            w.db.repos.memory
              .list(w.project.id, { kind: 'run_summary', current_only: true })
              .some((m) => m.tags.includes('runbook') && m.tags.some((t) => t.startsWith('runbook:'))),
          { timeout: 15_000 },
        )
        .toBe(true);
    },
  );

  it(
    'scheduled with ask first: the fire asks in the inbox, answering Run starts the runbook chat, auto runs at once',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ providers: ['claude'], config: { modes: { dev: CLAUDE } } });
      const w = world;
      const reply = (text: string) => JSON.stringify({ turns: [{ steps: [text] }] });
      const rb = (
        await w.api<{ id: string }>('POST', '/projects/demo/runbooks', { name: 'Weekly backup', prompt: 'Back up.' })
      ).body.id;
      const sched = await w.api<{ id: string }>('POST', '/schedules', {
        project: 'demo',
        name: 'weekly backup',
        cron: '@weekly',
        action: { kind: 'runbook', runbook_id: rb },
      });
      expect(sched.status, JSON.stringify(sched.body)).toBe(201);
      expect((await w.api('POST', `/schedules/${sched.body.id}/run`)).status).toBe(200);
      // Ask first (the default policy): one open question, no run yet.
      const open = () =>
        w.db.repos.inbox
          .list({ project_id: w.project.id, status: 'open' })
          .filter((i) => i.created_by.startsWith('schedule:'));
      expect(open()).toHaveLength(1);
      expect(open()[0]!.options.map((o) => o.key)).toEqual(['run', 'skip', 'snooze']);
      expect(w.db.repos.runs.list({ project_id: w.project.id })).toHaveLength(0);

      w.queue = [reply('Backup done.')];
      const answered = await w.api('POST', `/inbox/${open()[0]!.id}/answer`, { option: 'run' });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      const run = await until(
        () => (w.db.repos.runs.list({ project_id: w.project.id }) as Run[]).find((r) => r.mode === 'chat') ?? null,
        15_000,
        'the runbook chat to start',
      );
      await eventually(async () => (await texts(w, run.id)).some((t) => t.includes('Backup done')), 30_000, 'answer');
      expect(w.db.repos.runbooks.get(rb)!.last_run_id).toBe(run.id);
      expect(open()).toHaveLength(0);
      await w.api('POST', `/runs/${run.id}/stop`, {});
      await w.waitEnded(run.id);

      // Policy auto: the fire starts the run without asking.
      expect((await w.api('PATCH', `/runbooks/${rb}`, { policy: 'auto' })).status).toBe(200);
      w.queue = [reply('Backup done again.')];
      expect((await w.api('POST', `/schedules/${sched.body.id}/run`)).status).toBe(200);
      const second = await until(
        () =>
          (w.db.repos.runs.list({ project_id: w.project.id }) as Run[]).find(
            (r) => r.mode === 'chat' && r.id !== run.id,
          ) ?? null,
        15_000,
        'the auto runbook chat',
      );
      expect(open()).toHaveLength(0);
      await eventually(async () => (await texts(w, second.id)).some((t) => t.includes('again')), 30_000, 'answer 2');
      await w.api('POST', `/runs/${second.id}/stop`, {});
      await w.waitEnded(second.id);
    },
  );
});
