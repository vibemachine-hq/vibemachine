// Run summaries and handoff enforcement (task 54): explicit summaries, generated ones from the transcript tail,
// handoffs on unfinished tasks the run left without one.
import type { Run, TranscriptEntry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { MemoryService } from '../memory/service.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { RunSummaries, runTag } from './summary.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let summaries: RunSummaries;
let projectId: string;
let transcript: TranscriptEntry[];
const at = '2026-11-26T10:00:00.000Z';

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  transcript = [];
  summaries = new RunSummaries({
    repos: mdb.repos,
    memory: new MemoryService({ db: mdb, events }),
    tasks,
    transcriptTail: () => transcript,
  });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

function mkRun(extra: Partial<Run> = {}): Run {
  const r = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  } as never) as Run;
  return mdb.repos.runs.update(r.id, extra as never) as Run;
}
const as = (run: Run): TaskActor => ({ kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: 'dev' });

describe('RunSummaries (task 54)', () => {
  it('a worker run keeps its own summary on the run, not in memory; a rewrite replaces it (VM-1925)', () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'T' } as never);
    const run = mkRun({ task_ids: [task.id], started_at: at, status: 'running' });
    const first = summaries.write(run, '## Added paging\nAll list endpoints page.', as(run));
    expect(first).toMatchObject({ id: run.id, on: 'run', tags: [runTag(run.id), 'dev'] });
    expect(first.title).toMatch(/^dev run \w{6}: Added paging$/);
    summaries.write(run, 'Paging done; cursor docs open.', as(run));
    expect(summaries.find(run)?.body).toBe('Paging done; cursor docs open.');
    expect(mdb.repos.runs.summary(run.id)).toBe('Paging done; cursor docs open.');
    expect(mdb.repos.memory.list(projectId, { kind: 'run_summary' })).toEqual([]);
    // Lists leave it out; the run's own read carries it (GET /runs/:id).
    expect(mdb.repos.runs.get(run.id)).not.toHaveProperty('summary');
  });

  it('a controller session keeps run_summary memory; a rewrite supersedes it', () => {
    const run = mkRun({ mode: 'controller', started_at: at, status: 'running' });
    const first = summaries.write(run, '## Planned lanes', as(run));
    expect(first).toMatchObject({ on: 'memory', tags: [runTag(run.id), 'controller'] });
    expect(mdb.repos.memory.get(first.id)).toMatchObject({ kind: 'run_summary', source: 'agent' });
    const second = summaries.write(run, 'Lanes planned.', as(run));
    expect(summaries.find(run)?.id).toBe(second.id);
    expect(mdb.repos.memory.get(first.id)?.superseded_by).toBe(second.id);
  });

  it('after a run without summary or handoff: generates both from the transcript tail', () => {
    const mine = mdb.repos.tasks.create({ project_id: projectId, title: 'Mine', status: 'ready' } as never);
    const started = mdb.repos.tasks.create({ project_id: projectId, title: 'Picked', status: 'ready' } as never);
    const handed = mdb.repos.tasks.create({ project_id: projectId, title: 'Handed', status: 'ready' } as never);
    const reviewed = mdb.repos.tasks.create({ project_id: projectId, title: 'Reviewed', status: 'ready' } as never);
    const run = mkRun({
      task_ids: [mine.id],
      started_at: at,
      status: 'limited',
      reason: 'usage limit',
      commits: [{ repo: 'workspace', sha: 'a1', message: 'wip' }],
    });
    // What the run did through the API (events by run:<id>).
    tasks.act(started, 'start', as(run));
    tasks.act(handed, 'start', as(run));
    tasks.handoff(mdb.repos.tasks.get(handed.id)!, 'Half done: parser left.', as(run));
    tasks.act(reviewed, 'start', as(run));
    tasks.act(mdb.repos.tasks.get(reviewed.id)!, 'review', as(run));
    transcript = [
      { seq: 1, at, line: '{}', events: [{ kind: 'text', text: 'Working on the parser.' }] },
      { seq: 2, at, line: '{}', events: [{ kind: 'text', text: 'Hit the usage limit while testing.' }] },
    ];
    const res = summaries.afterRun(run);
    expect(res.handoffs.sort()).toEqual([mine.key, started.key].sort());
    expect(mdb.repos.tasks.get(mine.id)?.handoff).toMatch(/ended limited \(usage limit\) without a handoff/);
    expect(mdb.repos.tasks.get(started.id)?.handoff).toContain('Hit the usage limit while testing.');
    expect(mdb.repos.tasks.get(handed.id)?.handoff).toBe('Half done: parser left.');
    expect(mdb.repos.tasks.get(reviewed.id)?.handoff).toBeNull();
    expect(res.summary).toMatchObject({ id: run.id, on: 'run' });
    expect(res.summary!.tags).toEqual([runTag(run.id), 'dev', 'generated']);
    expect(mdb.repos.runs.summary(run.id)).toBe(res.summary!.body);
    expect(mdb.repos.memory.list(projectId, { kind: 'run_summary' })).toEqual([]);
    expect(res.summary!.body).toContain('Outcome: limited — usage limit.');
    expect(res.summary!.body).toContain('Commits: 1 (workspace).');
    expect(res.summary!.body).toContain('Working on the parser.\n\nHit the usage limit while testing.');
    // Idempotent: the run now has a summary and every touched task a handoff.
    expect(summaries.afterRun(run)).toEqual({ summary: null, handoffs: [] });
  });

  it('prefers the final result text, keeps an explicit summary and skips runs that never started', () => {
    const run = mkRun({ started_at: at, status: 'succeeded' });
    transcript = [
      { seq: 1, at, line: '{}', events: [{ kind: 'text', text: 'thinking' }] },
      { seq: 2, at, line: '{}', events: [{ kind: 'result', ok: true, summary: 'Implemented X; tests green.' }] },
    ];
    expect(summaries.afterRun(run).summary?.title).toMatch(/: Implemented X; tests green\.$/);
    const own = mkRun({ started_at: at, status: 'succeeded' });
    summaries.write(own, 'My summary', as(own));
    expect(summaries.afterRun(own).summary).toBeNull();
    expect(summaries.afterRun(mkRun({ status: 'failed' }))).toEqual({ summary: null, handoffs: [] });
  });

  it('says in the summary which background jobs were stopped with the run (VM-3090)', () => {
    const reason = 'agent finished; background job(s) still running were stopped: scripts/gate.sh';
    const silent = mkRun({ started_at: at, status: 'succeeded', reason });
    expect(summaries.afterRun(silent).summary!.body).toContain(`Outcome: succeeded — ${reason}.`);
    const own = mkRun({ started_at: at, status: 'succeeded', reason });
    summaries.write(own, 'My summary', as(own));
    summaries.afterRun(own);
    summaries.afterRun(own);
    expect(mdb.repos.runs.summary(own.id)).toBe(`My summary\n\n**Not finished:** ${reason}.`);
  });
});

describe('workshop chat summaries (task 440)', () => {
  const chatRun = (commits: Run['commits']) =>
    mkRun({ mode: 'chat', started_at: at, status: 'stopped', reason: 'stopped by owner', commits } as never);
  const say = (run: Run, text: string) =>
    mdb.repos.events.append({
      type: 'run.input',
      actor: 'owner',
      project_id: projectId,
      run_id: run.id,
      data: { text },
    });

  it('summarises what was asked, answered and committed; product chats keep the generic summary', () => {
    transcript = [
      {
        seq: 1,
        at,
        line: '{}',
        events: [{ kind: 'result', ok: true, summary: 'Disabled 12 bloat packages over adb.' }],
      },
      {
        seq: 2,
        at,
        line: '{}',
        events: [{ kind: 'result', ok: true, summary: 'Ads off; the launcher still phones home.' }],
      },
    ];
    const product = chatRun([]);
    expect(summaries.afterRun(product).summary!.tags).toEqual([runTag(product.id), 'chat', 'generated']);

    mdb.repos.projects.update(projectId, { kind: 'workshop' });
    const chat = chatRun([
      { repo: 'workspace', sha: 'c1', message: 'Workshop chat turn 1' },
      { repo: 'workspace', sha: 'c2', message: 'Workshop chat turn 2' },
    ]);
    say(chat, 'Clean up the TCL TV');
    say(chat, 'Also disable the launcher ads');
    const { summary } = summaries.afterRun(chat);
    expect(summary).toMatchObject({ on: 'memory' });
    expect(mdb.repos.memory.get(summary!.id)).toMatchObject({ kind: 'run_summary', source: 'system' });
    expect(summary!.tags).toEqual([runTag(chat.id), 'chat', 'workshop', 'generated']);
    expect(summary!.title).toMatch(/^chat \w{6}: Clean up the TCL TV$/);
    expect(summary!.body).toBe(
      [
        `_Workshop chat ${chat.id}, stopped (stopped by owner); summary by VibeMachine._`,
        '',
        '### Asked',
        '- Clean up the TCL TV',
        '- Also disable the launcher ads',
        '',
        '### Done (answers)',
        '- Disabled 12 bloat packages over adb.',
        '',
        '### Where it stopped (last answer)',
        'Ads off; the launcher still phones home.',
        '',
        '### Commits',
        `2 on \`vibem/chat-${chat.id}\``,
        '- Workshop chat turn 1',
        '- Workshop chat turn 2',
      ].join('\n'),
    );
    // A chat that wrote its own summary keeps it.
    expect(summaries.afterRun(chat).summary).toBeNull();
  });
});

describe('runs record the tasks they take (task 301)', () => {
  it('a task the run starts joins run.task_ids; the generated summary lists it, links it and says source system', () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, key: 'P-1', title: 'T', status: 'ready' } as never);
    const run = mkRun({ started_at: at, status: 'running' });
    expect(run.task_ids).toEqual([]);
    tasks.act(task, 'start', as(run));
    expect(mdb.repos.runs.get(run.id)?.task_ids).toEqual([task.id]);
    // Acting again does not add it twice.
    tasks.act(mdb.repos.tasks.get(task.id)!, 'review', as(run));
    expect(mdb.repos.runs.get(run.id)?.task_ids).toEqual([task.id]);
    mdb.repos.runs.update(run.id, { status: 'succeeded' } as never);
    const { summary } = summaries.afterRun(mdb.repos.runs.get(run.id) as Run);
    expect(summary).toMatchObject({ on: 'run', id: run.id });
    expect(summary!.body).toContain('Tasks: P-1.');
  });

  it('vibem next in a run returns its own unfinished task before other candidates', () => {
    const urgent = mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Urgent',
      status: 'ready',
      priority: 0,
    } as never);
    const mine = mdb.repos.tasks.create({
      project_id: projectId,
      title: 'Mine',
      status: 'ready',
      priority: 3,
    } as never);
    const run = mkRun({ task_ids: [mine.id], started_at: at, status: 'running' });
    expect(tasks.next(projectId, 'dev', { runId: run.id }).task?.id).toBe(mine.id);
    expect(tasks.next(projectId, 'dev').task?.id).toBe(urgent.id);
    // Once the run's task is in review, a dev run gets the next candidate; a merge run never gets a dev task.
    mdb.repos.tasks.update(mine.id, { status: 'review' } as never);
    expect(tasks.next(projectId, 'dev', { runId: run.id }).task?.id).toBe(urgent.id);
    mdb.repos.tasks.update(mine.id, { status: 'ready' } as never);
    expect(tasks.next(projectId, 'merge', { runId: run.id }).task).toBeNull();
  });
});

describe('lane warnings in summaries (task 475)', () => {
  it('a lane run that changed paths outside its lane: the generated and the run’s own summary carry the warning', () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const warn = (run: Run) =>
      events.publish({
        type: 'run.lane_warning',
        actor: 'system',
        project_id: projectId,
        run_id: run.id,
        summary: 'run changed 1 path outside lane A: workspace:docs/x.md',
        data: { lane_id: run.lane_id, lane: 'A', owned_paths: ['web/**'], outside: ['workspace:docs/x.md'] },
      });
    const laneId = '01LANE0000000000000000000A';
    const generated = mkRun({ started_at: at, status: 'succeeded', lane_id: laneId });
    warn(generated);
    expect(summaries.afterRun(generated).summary?.body).toContain(
      '**Warning:** run changed 1 path outside lane A: workspace:docs/x.md.',
    );
    const own = mkRun({ started_at: at, status: 'succeeded', lane_id: laneId });
    summaries.write(own, 'My summary', as(own));
    warn(own);
    summaries.afterRun(own);
    summaries.afterRun(own); // appended once
    expect(summaries.find(own)?.body).toBe(
      'My summary\n\n**Warning:** run changed 1 path outside lane A: workspace:docs/x.md.',
    );
    // Main-stream runs are never checked.
    expect(summaries.afterRun(mkRun({ started_at: at, status: 'succeeded' })).summary?.body).not.toContain('Warning');
  });
});

describe('controller sessions that end without a refresh (task VM-87)', () => {
  it('error, lost or stop writes the refresh summary, tagged for the next controller session', () => {
    for (const [status, reason] of [
      ['failed', 'provider exited 1'],
      ['lost', 'node went away'],
      ['stopped', 'stopped by owner'],
    ] as const) {
      const run = mkRun({ mode: 'controller', started_at: at, status, reason } as never);
      mdb.repos.events.append({
        type: 'run.input',
        actor: 'owner',
        project_id: projectId,
        run_id: run.id,
        data: { text: 'Plan the release for Friday' },
      });
      transcript = [
        { seq: 1, at, line: '{}', events: [{ kind: 'result', ok: true, summary: 'Release planned: VM-1, VM-2.' }] },
      ];
      const { summary } = summaries.afterRun(run);
      expect(summary).toMatchObject({ on: 'memory', title: expect.stringContaining(`ended (${status}: ${reason})`) });
      expect(mdb.repos.memory.get(summary!.id)?.kind).toBe('run_summary');
      expect(summary!.tags).toEqual([runTag(run.id), 'controller', 'ended', 'generated']);
      expect(summary!.body).toContain(`ended (${status}: ${reason})`);
      expect(summary!.body).toContain('Plan the release for Friday');
      expect(summary!.body).toContain('Release planned: VM-1, VM-2.');
      // Idempotent: the run has its summary now.
      expect(summaries.afterRun(run).summary).toBeNull();
    }
    // A refresh keeps its own wording and tags.
    const refreshed = summaries.refresh(mkRun({ mode: 'controller', started_at: at } as never), 'tokens 150000');
    expect(refreshed.tags).toContain('refresh');
    expect(refreshed.title).toMatch(/refreshed \(tokens 150000\)$/);
  });
});

describe('controller refresh: limit errors are no answers (VM-645)', () => {
  it('"Your last answers" leaves out a turn that failed on a usage limit', () => {
    const limit = "You've hit your session limit · resets 5pm (UTC)";
    transcript = [
      { seq: 1, at, line: '{}', events: [{ kind: 'result', ok: true, summary: 'Merged VM-12.' }] },
      {
        seq: 2,
        at,
        line: '{}',
        events: [
          { kind: 'limit', message: limit, reason: 'usage' },
          { kind: 'result', ok: false, summary: limit },
        ],
      },
      { seq: 3, at, line: '{}', events: [{ kind: 'result', ok: false, summary: 'Gate failed: lint.' }] },
    ];
    const memo = summaries.refresh(mkRun({ mode: 'controller', started_at: at } as never), 'tokens 150000');
    expect(memo.body).toContain('### Your last answers\n- Merged VM-12.\n- Gate failed: lint.');
    expect(memo.body).not.toContain('hit your session limit');
  });
});

describe('controller summary title (VM-378)', () => {
  it('says "refreshed" once, by owner or by controller', async () => {
    const { controllerSummaryTitle } = await import('./summary.js');
    const id = '01M8XAJD1J5DN6442ZM6164667';
    expect(controllerSummaryTitle(id, 'by owner', 'refresh')).toBe('controller run 164667: refreshed (by owner)');
    expect(controllerSummaryTitle(id, 'refreshed (by owner)', 'refresh')).toBe(
      'controller run 164667: refreshed (by owner)',
    );
    expect(controllerSummaryTitle(id, 'by controller', 'refresh')).toBe(
      'controller run 164667: refreshed (by controller)',
    );
    expect(controllerSummaryTitle(id, 'stopped: refreshed (by owner)', 'ended')).toBe(
      'controller run 164667: ended (stopped: refreshed (by owner))',
    );
  });
});

describe('post-run "Needs you" check (task VM-245)', () => {
  it('finds the section: headings, bold labels, list items; "nothing" is none', async () => {
    const { needsYouSection } = await import('./summary.js');
    expect(needsYouSection('Done: X.\n\nNeeds you: Cancel VM-152. VM-78 fully covers it.')).toBe(
      'Needs you: Cancel VM-152. VM-78 fully covers it.',
    );
    expect(
      needsYouSection('## Done\n- a\n\n## Needs the owner\n- approve the deploy\n- rotate the key\n\n## Next\n- b'),
    ).toBe('## Needs the owner\n- approve the deploy\n- rotate the key');
    expect(needsYouSection('**Needs owner action:** check the Pi\n**Next:**\nmore')).toBe(
      '**Needs owner action:** check the Pi',
    );
    expect(needsYouSection('- needs the controller: merge VM-9 first')).toBe(
      '- needs the controller: merge VM-9 first',
    );
    expect(needsYouSection('Needs you: nothing.')).toBeNull();
    expect(needsYouSection('## Needs you\nNone\n')).toBeNull();
    expect(needsYouSection('The parser needs your input files.')).toBeNull();
  });

  it('"nothing — all good" is none, a fenced example never starts a section (task VM-251)', async () => {
    const { needsYouSection } = await import('./summary.js');
    for (const empty of [
      'Needs you: nothing — all good',
      'Needs you: Nothing - all green.',
      'Needs you: none (all done)',
      '**Needs you:** nothing new.',
      '## Needs you\nNothing right now; the queue is empty.\n',
      'Needs you: n/a, see the handoff',
      'Needs you: —',
    ])
      expect(needsYouSection(empty), empty).toBeNull();
    expect(needsYouSection('Needs you: nothing, but approve the deploy')).toBe(
      'Needs you: nothing, but approve the deploy',
    );
    expect(needsYouSection('Needs you: nothing works without the key: rotate it')).toBe(
      'Needs you: nothing works without the key: rotate it',
    );
    expect(needsYouSection('Done.\n\n```\nNeeds you: x\n```\n')).toBeNull();
    expect(needsYouSection('Example:\n~~~~md\n## Needs the owner\n- a\n~~~~\nNext: b')).toBeNull();
    // After a fenced block the real section is still found, and a block inside it belongs to it.
    expect(
      needsYouSection(
        '```\nNeeds you: x\n```\n\n## Needs you\nRun this on the Pi:\n```sh\n# as root\nreboot\n```\n## Next\nc',
      ),
    ).toBe('## Needs you\nRun this on the Pi:\n```sh\n# as root\nreboot\n```');
  });

  it('the phrase must be a label: a UI name or a code span is no request (task VM-754)', async () => {
    const { needsYouSection } = await import('./summary.js');
    // VM-383's handoff: "Needs you" is the dashboard section whose pills changed.
    const vm383 = [
      'Done (e676b05d, a56a5224), all items of the three rounds:',
      "- Phone live-run cards: tokens + commit count are one nowrap item, so '50k tok ⊸ 0' wraps together.",
      "- Needs you pills: inboxTone delegates to InboxPage edgeTone (health red, owner_task orange, update blue); label = typeLabel ('urgent system health').",
      '- Activity: GET /activity leaves out job progress ticks.',
      'Verify: pnpm vitest run packages/web/src/pages/DashboardPage.test.tsx (67 pass).',
    ].join('\n');
    expect(needsYouSection(vm383)).toBeNull();
    for (const text of [
      '- `Needs you` section: wider cards',
      'Needs you section renamed in the sidebar.',
      '## Needs your attention badge',
      '**Needs you** pills now orange',
    ])
      expect(needsYouSection(text), text).toBeNull();
    // Labels still count: a dash, a parenthetical, a bold label alone on its line.
    expect(needsYouSection('Needs you — approve the deploy')).toBe('Needs you — approve the deploy');
    expect(needsYouSection('- Needs the owner - rotate the key')).toBe('- Needs the owner - rotate the key');
    expect(needsYouSection('### Needs you (owner)\n- plug in the GPU')).toBe(
      '### Needs you (owner)\n- plug in the GPU',
    );
    expect(needsYouSection('**Needs you**\n- plug in the GPU')).toBe('**Needs you**\n- plug in the GPU');
    expect(needsYouSection('**Needs the owner (VM-9):** answer')).toBe('**Needs the owner (VM-9):** answer');
  });

  it('files nothing when every task of the run is done or cancelled (task VM-754)', () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const s = new RunSummaries({ repos: mdb.repos, memory: new MemoryService({ db: mdb, events }), tasks, events });
    const done = mdb.repos.tasks.create({ project_id: projectId, title: 'D', status: 'done' } as never);
    const gone = mdb.repos.tasks.create({ project_id: projectId, title: 'C', status: 'cancelled' } as never);
    const run = mkRun({ task_ids: [done.id, gone.id], started_at: at, status: 'running' });
    s.write(run, 'Needs you: cancel VM-152.', as(run));
    s.afterRun(mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run);
    expect(mdb.repos.inbox.list({ project_id: projectId }).filter((i) => i.run_id === run.id)).toEqual([]);
  });

  it('files one owner_task item from the summary or the run’s own handoff when the run asked nothing; else none', () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const s = new RunSummaries({ repos: mdb.repos, memory: new MemoryService({ db: mdb, events }), tasks, events });
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'T', status: 'ready' } as never);
    // 1. In the summary, nothing filed → one item, linked to the run and its tasks; a second check adds none.
    const run = mkRun({ task_ids: [task.id], started_at: at, status: 'running' });
    s.write(run, 'Moved VM-1 to review.\n\nNeeds you: Cancel VM-152. VM-78 fully covers it.', as(run));
    const ended = mdb.repos.runs.update(run.id, { status: 'succeeded' } as never) as Run;
    s.afterRun(ended);
    s.afterRun(ended);
    const items = mdb.repos.inbox.list({ project_id: projectId });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'owner_task', run_id: run.id, task_ids: [task.id], created_by: 'system' });
    expect(items[0]!.title).toMatch(/^Needs you \(from dev run \w{6}\): Cancel VM-152\. VM-78 fully covers it\.$/);
    expect(items[0]!.context).toContain('From the run summary:');
    expect(mdb.repos.events.list({ type: 'inbox.created' })).toHaveLength(1);
    // 2. In a handoff the run wrote (no summary section) → filed from the handoff.
    const t2 = mdb.repos.tasks.create({ project_id: projectId, title: 'T2', status: 'ready' } as never);
    const run2 = mkRun({ task_ids: [t2.id], started_at: at, status: 'running' });
    tasks.handoff(t2, 'Half done.\n\n## Needs the owner\n- give the bot write access to repo lib', as(run2));
    s.write(run2, 'Half of T2 done.', as(run2));
    s.afterRun(mdb.repos.runs.update(run2.id, { status: 'succeeded' } as never) as Run);
    const second = mdb.repos.inbox.list({ project_id: projectId }).find((i) => i.run_id === run2.id);
    expect(second?.context).toContain(`From the handoff of ${t2.key}:`);
    // 3. The run asked properly (a question item of its own) → nothing more.
    const run3 = mkRun({ task_ids: [], started_at: at, status: 'running' });
    mdb.repos.inbox.create({
      project_id: projectId,
      type: 'question',
      title: 'Q?',
      run_id: run3.id,
      created_by: `run:${run3.id}`,
    });
    s.write(run3, 'Needs you: answer the question in the inbox.', as(run3));
    s.afterRun(mdb.repos.runs.update(run3.id, { status: 'succeeded' } as never) as Run);
    expect(mdb.repos.inbox.list({ project_id: projectId }).filter((i) => i.run_id === run3.id)).toHaveLength(1);
    // 3b. A notice (VM-882) is no answer to a "Needs you" point: the item is still filed.
    const run3b = mkRun({ task_ids: [], started_at: at, status: 'running' });
    mdb.repos.inbox.create({
      project_id: projectId,
      type: 'notice',
      title: 'FYI: the gate is slow',
      run_id: run3b.id,
      created_by: `run:${run3b.id}`,
    });
    s.write(run3b, 'Needs you: approve the deploy.', as(run3b));
    s.afterRun(mdb.repos.runs.update(run3b.id, { status: 'succeeded' } as never) as Run);
    expect(
      mdb.repos.inbox
        .list({ project_id: projectId })
        .filter((i) => i.run_id === run3b.id)
        .map((i) => i.type)
        .sort(),
    ).toEqual(['notice', 'owner_task']);
    // 4. A handoff another run wrote does not count for this run; chats are not checked.
    const t4 = mdb.repos.tasks.create({ project_id: projectId, title: 'T4', status: 'ready' } as never);
    const other = mkRun({ started_at: at, status: 'running' });
    tasks.handoff(t4, 'Needs you: old request', as(other));
    const run4 = mkRun({ task_ids: [t4.id], started_at: at, status: 'running' });
    s.afterRun(mdb.repos.runs.update(run4.id, { status: 'succeeded' } as never) as Run);
    const chat = mkRun({ mode: 'chat', started_at: at, status: 'running' } as never);
    s.write(chat, 'Needs you: reply in the chat', as(chat));
    s.afterRun(mdb.repos.runs.update(chat.id, { status: 'idle' } as never) as Run);
    expect(
      mdb.repos.inbox.list({ project_id: projectId }).filter((i) => i.run_id === run4.id || i.run_id === chat.id),
    ).toEqual([]);
  });
});

describe('automatic handoff (task VM-170)', () => {
  it('after a timeout: reason, branch, the commits naming the task, files, the gate state and the last 5 messages', () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'Paging', status: 'in_progress' } as never);
    const other = mdb.repos.tasks.create({ project_id: projectId, title: 'Other', status: 'in_progress' } as never);
    const run = mkRun({
      task_ids: [task.id, other.id],
      started_at: at,
      status: 'limited',
      reason: 'timed out after 120 min',
      branches: { workspace: 'vibem/run-01RUN' },
      commits: [
        { repo: 'workspace', sha: 'aaaaaaaaaaaa1', message: `feat(api): paging (${task.key})` },
        { repo: 'workspace', sha: 'bbbbbbbbbbbb2', message: 'chore: format' },
        { repo: 'workspace', sha: 'cccccccccccc3', message: `test(api): cursor edge cases (${task.key})` },
      ],
    });
    transcript = [
      {
        seq: 1,
        at,
        line: '{}',
        events: [
          { kind: 'text', text: 'Message 1' },
          { kind: 'tool', name: 'Edit', input: { file_path: 'packages/api/paging.ts' } },
          { kind: 'tool', name: 'Write', input: { file_path: 'packages/api/paging.test.ts' } },
          { kind: 'tool', name: 'Edit', input: { file_path: 'packages/api/paging.ts' } },
          { kind: 'text', text: 'Message 2' },
          { kind: 'text', text: 'Message 3' },
          {
            kind: 'tool',
            name: 'Bash',
            input: { command: 'scripts/gate.sh --fast > /tmp/gate.log 2>&1', run_in_background: true },
          },
          {
            kind: 'background_task',
            id: 'toolu_1',
            status: 'running',
            tool: 'Bash',
            command: 'scripts/gate.sh --fast > /tmp/gate.log 2>&1',
          },
          { kind: 'text', text: 'Message 4' },
          { kind: 'text', text: 'Message 5' },
          { kind: 'text', text: 'Message 6: the gate is running in the background.' },
        ],
      },
    ] as never;
    const res = summaries.afterRun(run);
    expect(res.handoffs.sort()).toEqual([task.key, other.key].sort());
    const h = mdb.repos.tasks.get(task.id)!.handoff!;
    expect(h).toContain(`Run ${run.id} (dev) ended limited (timed out after 120 min) without a handoff`);
    expect(h).toContain('Branch: vibem/run-01RUN (workspace)');
    expect(h).toContain(`Commits for ${task.key} (2 of 3 in the run):`);
    expect(h).toContain(`- aaaaaaaa feat(api): paging (${task.key})`);
    expect(h).toContain(`- cccccccc test(api): cursor edge cases (${task.key})`);
    expect(h).not.toContain('chore: format');
    expect(h).toContain('Files edited (transcript) (2): packages/api/paging.ts, packages/api/paging.test.ts');
    expect(h).toContain(
      'Gate: still running in the background when the run ended (`scripts/gate.sh --fast > /tmp/gate.log 2>&1`)',
    );
    expect(h).toContain('Last messages of the agent (oldest first):\n1. Message 2\n2. Message 3');
    expect(h).toContain('5. Message 6: the gate is running in the background.');
    expect(h).not.toContain('Message 1');
    // A task no commit names: the run's commits.
    expect(mdb.repos.tasks.get(other.id)!.handoff).toContain(`Commits: none names ${other.key}; the run's 3:`);
  });

  it("the node's changed paths win over the transcript; a finished gate with its exit code; no commits", () => {
    const task = mdb.repos.tasks.create({ project_id: projectId, title: 'T', status: 'in_progress' } as never);
    const run = mkRun({ task_ids: [task.id], started_at: at, status: 'failed', reason: 'crashed' });
    const withPaths = new RunSummaries({
      repos: mdb.repos,
      memory: new MemoryService({ db: mdb }),
      tasks,
      transcriptTail: () =>
        [
          {
            seq: 1,
            at,
            line: '{}',
            events: [
              { kind: 'tool', name: 'Edit', input: { file_path: 'x.ts' } },
              { kind: 'background_task', id: 'g', status: 'running', command: 'bash scripts/gate.sh' },
              { kind: 'background_task', id: 'g', status: 'failed', exitCode: 1 },
            ],
          },
        ] as never,
      changedPaths: () => ({ workspace: ['a.ts', 'b.ts'], internal: ['docs/c.md'] }),
    });
    withPaths.afterRun(run);
    const h = mdb.repos.tasks.get(task.id)!.handoff!;
    expect(h).toContain('Branch: vibem/run-');
    expect(h).toContain('Commits: none.');
    expect(h).toContain('Files changed (3): workspace: a.ts, workspace: b.ts, internal: docs/c.md');
    expect(h).toContain('Gate: failed, exit 1 (`bash scripts/gate.sh`)');
    expect(h).not.toContain('x.ts');
  });
});
