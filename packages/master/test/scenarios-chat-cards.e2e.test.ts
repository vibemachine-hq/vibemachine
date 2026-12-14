// Chat request cards on the real platform (VM-999…VM-1002, split from scenarios-chat-requests.e2e for the per-file
// time budget, VM-1932) — master, in-process node, mock Claude CLI as local processes: plans with checkboxes, diff
// previews, progress cards and follow-ups reach the controller session as structured messages.
import type { ChatRequest, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE, eventually, status, texts } from './scenarios/chat.js';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe('plans with checkboxes (VM-999)', () => {
  it(
    'the owner unticks and edits items; the session applies exactly the approved ones and reports per-item results',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({ turns: [{ steps: ['Hello.'] }, { steps: ['P: {{prompt}}'] }] });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Plan paging.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      const task = (key: string, title: string, priority: number) => ({
        id: key,
        kind: 'task',
        title,
        fields: [
          { key: 'type', value: 'feature', options: ['feature', 'bug', 'chore'] },
          { key: 'priority', value: priority },
          { key: 'acceptance', value: 'Pages of 50 with a cursor', multiline: true },
        ],
      });
      const plan = {
        kind: 'plan',
        spec: {
          title: 'Paging for the runs list',
          items: [
            task('api', 'Cursor paging for GET /runs', 1),
            task('ui', 'Load more button on the runs page', 2),
            task('cli', 'vibem run ls --cursor', 3),
          ],
        },
      };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, plan, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bad = await w.api<{ error: { message: string } }>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { items: [{ id: 'api', approved: true, fields: { type: 'epic' } }] },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toContain('api.type: epic is not an option');
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: {
          items: [
            { id: 'api', approved: true, fields: { priority: 0 } },
            { id: 'ui', approved: false },
            { id: 'cli', approved: true, title: 'vibem run ls --cursor and --all' },
          ],
        },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body.summary).toBe('2 of 3 approved (2 edited)');
      const answer = answered.body.answer as {
        approved: { id: string; title: string; fields: Record<string, unknown>; edited: string[] }[];
        declined: string[];
      };
      expect(answer.declined).toEqual(['ui']);
      expect(answer.approved.map((a) => [a.id, a.title, a.fields.priority, a.edited])).toEqual([
        ['api', 'Cursor paging for GET /runs', 0, ['priority']],
        ['cli', 'vibem run ls --cursor and --all', 3, ['title']],
      ]);
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`P: [chat request ${made.body.id} answered] Paging for the runs list → 2 of 3 approved`),
          ),
        30_000,
        'the approved items as the next turn',
      );

      // The session applies exactly the approved items (as the agent would with vibem task add) and reports back.
      const early = await w.api('POST', `/chat-requests/${made.body.id}/results`, { results: [] }, token);
      expect(early.status).toBe(400);
      const created: string[] = [];
      for (const a of answer.approved) {
        const t = await w.api<{ key: string }>(
          'POST',
          '/projects/demo/tasks',
          { title: a.title, type: a.fields.type, priority: a.fields.priority },
          token,
        );
        expect(t.status, JSON.stringify(t.body)).toBe(201);
        created.push(t.body.key);
      }
      const declinedResult = await w.api(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        { results: [{ item: 'ui', status: 'applied' }] },
        token,
      );
      expect(declinedResult.status).toBe(400);
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        {
          results: [
            { item: 'cli', status: 'failed', note: 'duplicate of an open task' },
            { item: 'api', status: 'applied', ref: created[0] },
          ],
        },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      const fixed = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        { results: [{ item: 'cli', status: 'applied', ref: created[1] }] },
        token,
      );
      expect(fixed.body.summary).toBe('2 of 3 approved (2 edited) · 2 applied');
      expect((fixed.body.answer as { results: unknown[] }).results).toEqual([
        { item: 'api', status: 'applied', ref: created[0] },
        { item: 'cli', status: 'applied', ref: created[1] },
      ]);
      const titles = (
        await w.api<{ items: { title: string }[] }>('GET', '/projects/demo/tasks?limit=200')
      ).body.items.map((t) => t.title);
      expect(titles).toContain('vibem run ls --cursor and --all');
      expect(titles).not.toContain('Load more button on the runs page');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('diff previews (VM-1000)', () => {
  it(
    "an owner-only diff applies with the owner's rights; a plain one is approved, made by the session and reported",
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['D1: {{prompt}}'] }, { steps: ['D2: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Tune the config.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // 1. Owner-only (git.push_max_mb): the prepared call goes through the owner action flow.
      const ownerOnly = {
        kind: 'diff',
        spec: {
          title: 'Push limit of demo',
          target: 'config',
          subject: 'git.push_max_mb of project demo',
          format: 'yaml',
          before: 'git:\n  push_max_mb: 200\n',
          after: 'git:\n  push_max_mb: 400\n',
          apply: { method: 'PATCH', path: '/projects/demo/config', body: { git: { push_max_mb: 400 } } },
        },
      };
      const refused = await w.api(
        'POST',
        `/runs/${id}/chat-requests`,
        { ...ownerOnly, spec: { ...ownerOnly.spec, apply: { method: 'POST', path: '/config/danger', body: {} } } },
        token,
      );
      expect(refused.status).toBe(400);
      const first = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ownerOnly, token);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const applied = await w.api<ChatRequest>('POST', `/chat-requests/${first.body.id}/answer`, {
        answer: { decision: 'apply' },
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      expect(applied.body).toMatchObject({
        summary: 'applied: PATCH /projects/demo/config → 200',
        answer: { decision: 'applied', status: 200 },
      });
      expect(JSON.stringify((await w.api('GET', '/projects/demo/config')).body)).toContain('"push_max_mb":400');
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`D1: [chat request ${first.body.id} answered]`)),
        30_000,
        'the result as the next turn',
      );

      // 2. No prepared call: Apply approves, the session makes the change with its own rights and reports it.
      const plain = {
        kind: 'diff',
        spec: {
          title: 'Duplicate threshold',
          target: 'config',
          subject: 'duplicates.threshold of project demo',
          before: 'duplicates:\n  threshold: 0.85\n',
          after: 'duplicates:\n  threshold: 0.9\n',
        },
      };
      const second = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, plain, token);
      const early = await w.api(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'change', status: 'applied' }] },
        token,
      );
      expect(early.status).toBe(409);
      const approved = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { decision: 'apply' },
      });
      expect(approved.body).toMatchObject({ summary: 'approved', answer: { decision: 'approved' } });
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`D2: [chat request ${second.body.id} answered] Duplicate threshold → approved`),
          ),
        30_000,
        'the approval as the next turn',
      );
      const made = await w.api('PATCH', '/projects/demo/config', { duplicates: { threshold: 0.9 } }, token);
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'change', status: 'applied', note: 'config version 3' }] },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      expect(reported.body.summary).toBe('approved · applied: config version 3');
      const wrongItem = await w.api(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'other', status: 'applied' }] },
        token,
      );
      expect(wrongItem.status).toBe(400);

      // 3. Reject: the reason goes to the session; nothing changes.
      const third = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ownerOnly, token);
      const rejected = await w.api<ChatRequest>('POST', `/chat-requests/${third.body.id}/answer`, {
        answer: { decision: 'reject', reason: 'keep 400' },
      });
      expect(rejected.body.summary).toBe('rejected: keep 400');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('progress cards (VM-1001)', () => {
  it(
    'the controller follows a job in a card; when it ends the session gets the finish message with the outcome',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({ turns: [{ steps: ['Hello.'] }, { steps: ['P1: {{prompt}}'] }] });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Sync the packages.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // A job of the project (on a node, so the master's worker leaves it to the test).
      const project = w.db.repos.projects.list().find((p) => p.slug === 'demo')!;
      const job = w.db.repos.jobs.create({
        kind: 'package_sync',
        scope: 'project',
        project_id: project.id,
        runs_on: 'node',
        created_by: 'owner',
      });
      w.db.repos.jobs.update(job.id, { status: 'running', started_at: new Date().toISOString() });
      w.db.repos.jobs.appendLog(job.id, 1, 'installing jq');
      const card = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'progress', spec: { ref: { type: 'job', id: job.id }, what: 'jq for the deploy scripts' } },
        token,
      );
      expect(card.status, JSON.stringify(card.body)).toBe(201);
      const live = await w.api<{ status: string; log: string[]; can_stop: boolean }>(
        'GET',
        `/chat-requests/${card.body.id}/progress`,
      );
      expect(live.body).toMatchObject({ status: 'running', log: ['installing jq'], can_stop: true });

      // Stop on the card (the jobs API): the job ends, the card is answered and the session hears the outcome.
      expect((await w.api('POST', `/jobs/${job.id}/cancel`, {})).status).toBe(200);
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`P1: [chat request ${card.body.id} finished] Job package_sync → cancelled`),
          ),
        30_000,
        'the finish message as the next turn',
      );
      const done = (await w.api<ChatRequest>('GET', `/chat-requests/${card.body.id}`)).body;
      expect(done).toMatchObject({
        state: 'answered',
        resolved_by: 'system',
        delivered_to: id,
        answer: { status: 'cancelled', ok: false, retries: 0 },
      });
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('follow-ups (VM-1002)', () => {
  it(
    'a controller registers a follow-up on an event and one on a time; each wakes the sleeping session with its ' +
      'instruction, and the session reports its result on the card',
    { timeout: 150_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['F1: {{prompt}}'] }, { steps: ['F2: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Check VM-806 after the push.' })).body
        .id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
      const task = await w.addTask('Push through the git proxy');

      // On an event: the task done. Registered with the session's own token, listed in its chat.
      const onEvent = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        {
          kind: 'follow_up',
          spec: { when: { on: 'task_done', task: task.key }, instruction: 'Verify the push on main.' },
        },
        token,
      );
      expect(onEvent.status, JSON.stringify(onEvent.body)).toBe(201);
      const listed = await w.api<{ items: ChatRequest[] }>('GET', `/runs/${id}/chat-requests?state=pending`);
      expect(listed.body.items.map((r) => [r.kind, r.id])).toEqual([['follow_up', onEvent.body.id]]);

      // The session sleeps; the owner finishes the task: the follow-up fires and wakes it with the instruction.
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      expect((await w.api('POST', `/tasks/${task.key}/done`, {})).status).toBe(200);
      await eventually(
        async () =>
          (await texts(w, id)).some(
            (t) =>
              t.includes(
                `F1: [follow-up ${onEvent.body.id} fired] Follow-up: ${task.key} done → ${task.key} is done`,
              ) && t.includes('Verify the push on main.'),
          ),
        30_000,
        'the instruction as the resumed turn',
      );
      // The result on the card, reported with the session's token.
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${onEvent.body.id}/results`,
        { results: [{ item: 'result', status: 'applied', note: 'verified on main' }] },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      expect(reported.body).toMatchObject({
        state: 'answered',
        delivered_to: id,
        summary: `fired: ${task.key} is done · result applied: verified on main`,
      });

      // On a time: two seconds from now, asleep again; its own timer fires it.
      const at = new Date(Date.now() + 2000).toISOString();
      const onTime = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'follow_up', spec: { when: { on: 'time', at }, instruction: 'Look at the queue.' } },
        token,
      );
      expect(onTime.status, JSON.stringify(onTime.body)).toBe(201);
      await eventually(async () => (await w.api<Run>('GET', `/runs/${id}`)).body.status === 'running', 30_000, 'up');
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`F2: [follow-up ${onTime.body.id} fired]`)),
        30_000,
        'the timed follow-up as the next turn',
      );
      expect((await w.api<ChatRequest>('GET', `/chat-requests/${onTime.body.id}`)).body).toMatchObject({
        state: 'answered',
        resolved_by: 'system',
        answer: { met: true },
      });
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});
