// Design run finish (task VM-523): a design run that sends its design task to review raises one owner inbox item with
// the screenshots, the proposal folder and its handoff (so does the owner or a controller sending it, VM-939); a design
// filed `--for` a task makes that task wait for it.
// Design review (task VM-218): Approve / Request changes on that item, `modes.design.approval`.
import type { Run, Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { DesignReviewRouter } from '../src/inbox/design-review-router.js';
import { InboxService } from '../src/inbox/service.js';
import { assembleContext } from '../src/runs/context.js';
import { approvedDesigns, reviewCount } from '../src/tasks/design-review.js';
import { TaskService, type TaskActor } from '../src/tasks/service.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let tasks: TaskService;
let projectId: string;
const owner: TaskActor = { kind: 'owner', actor: 'owner' };

beforeEach(() => {
  mdb = memoryDb();
  tasks = new TaskService({ db: mdb, events: new EventBus({ repos: mdb.repos, transaction: mdb.transaction }) });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

function runOf(mode: Run['mode']): TaskActor {
  const run = mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'high',
  } as never) as Run;
  return { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode };
}
const shot = (task: Task, runId: string, name: string) =>
  mdb.repos.artifacts.create({
    project_id: projectId,
    run_id: runId,
    task_ids: [task.id],
    kind: 'screenshot',
    name,
    mime: 'image/png',
    size: 10,
    sha256: 'x',
    store_ref: name,
    created_by: `run:${runId}`,
    expires_at: '2027-01-01T00:00:00.000Z',
  });
const items = () => mdb.repos.inbox.list({ project_id: projectId });

describe('design run finish (VM-523)', () => {
  it('a design run sending its design to review creates one owner item with screenshots, the folder and the summary', () => {
    const asking = tasks.create(projectId, { title: 'Registry usage page' }, owner);
    const design = tasks.create(
      projectId,
      { title: 'Design the registry usage page', type: 'design', for_task_id: asking.key },
      owner,
    );
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(design, 'start', run);
    shot(design, run.runId, 'usage-1280.png');
    shot(design, run.runId, 'usage-390.png');
    tasks.handoff(tasks.load(design.id), 'Two artboards: filled and empty; open question: show bytes or GB?', run);
    tasks.act(tasks.load(design.id), 'review', run);

    expect(tasks.load(design.id).status).toBe('review');
    const [item, ...rest] = items();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      type: 'approval',
      gate: 'design',
      status: 'open',
      run_id: run.runId,
      task_ids: [design.id, asking.id],
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'changes', label: 'Request changes' },
      ],
    });
    expect(item!.title).toBe(`Review the design ${design.key}: Design the registry usage page`);
    expect(item!.context).toContain(`docs/design/proposals/${design.key}/`);
    expect(item!.context).toMatch(/\[usage-1280\.png\]\(\/api\/v1\/artifacts\/\w+\/content\)/);
    expect(item!.context).toContain('usage-390.png');
    expect(item!.context).toContain('open question: show bytes or GB?');
  });

  it('a dev run sending a design to review creates its item (VM-1839); none for other tasks or with design off', () => {
    const dev = runOf('dev') as Extract<TaskActor, { kind: 'run' }>;
    const feature = tasks.create(projectId, { title: 'Feature' }, owner);
    tasks.act(feature, 'start', dev);
    tasks.act(tasks.load(feature.id), 'review', dev);
    expect(items()).toEqual([]);
    // A design task a dev run drew goes to its reviewer, not to tests (a dev run holds one kind of work).
    const drawer = runOf('dev') as Extract<TaskActor, { kind: 'run' }>;
    const d1 = tasks.create(projectId, { title: 'Design A', type: 'design' }, owner);
    tasks.act(d1, 'start', drawer);
    tasks.act(tasks.load(d1.id), 'review', drawer);
    expect(items()).toEqual([expect.objectContaining({ type: 'approval', gate: 'design', run_id: drawer.runId })]);
    expect(items()[0]!.context).toContain(`A dev run finished the design **${d1.key}`);
    // Design rules off: a design task is plain dev work, tested like any other.
    mdb.repos.config.put({ modes: { design: { enabled: false } } } as never);
    const d2 = tasks.create(projectId, { title: 'Design B', type: 'design' }, owner);
    tasks.act(d2, 'start', dev);
    tasks.act(tasks.load(d2.id), 'review', dev);
    expect(tasks.load(d2.id).status).toBe('review');
    expect(items()).toHaveLength(1);
  });

  it('the owner or a controller sending a finished design to review creates its review item (VM-939)', () => {
    // The design run finished but could not send it (e.g. refused while the project was paused): a controller does.
    const design = tasks.create(projectId, { title: 'Design the tools page', type: 'design' }, owner);
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(design, 'start', run);
    mdb.repos.runs.update(run.runId, { task_ids: [design.id] });
    const controller: TaskActor = { kind: 'controller', actor: `controller:${projectId}` };
    tasks.act(tasks.load(design.id), 'review', controller);
    expect(tasks.load(design.id).status).toBe('review');
    const [item, ...rest] = items();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ type: 'approval', gate: 'design', status: 'open', run_id: run.runId });
    expect(item!.context).toContain(`controller:${projectId} sent the design **${design.key}`);
    expect(item!.context).toContain(`for its design run ${run.runId}`);
    // The owner, for a design without a run: the item has no run.
    const d2 = tasks.create(projectId, { title: 'Design B', type: 'design' }, owner);
    tasks.act(d2, 'start', owner);
    tasks.act(tasks.load(d2.id), 'review', owner);
    const second = items().find((i) => i.task_ids[0] === d2.id);
    expect(second).toMatchObject({ gate: 'design', status: 'open', run_id: null });
    expect(tasks.load(d2.id).status).toBe('review');
  });

  it('setting for_task_id on an existing design (or making a task a design) makes the asking task wait (VM-544)', () => {
    const asking = tasks.create(projectId, { title: 'Build the page' }, owner);
    const design = tasks.create(projectId, { title: 'Design the page', type: 'design' }, owner);
    expect(tasks.load(asking.id).depends_on).toEqual([]);
    tasks.update(design, { for_task_id: asking.key }, owner);
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    // Once only: another update keeps one dependency.
    tasks.update(tasks.load(design.id), { title: 'Design the page, v2' }, owner);
    tasks.update(tasks.load(design.id), { for_task_id: asking.key }, owner);
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    // A research task filed for it, turned into a design later.
    const other = tasks.create(projectId, { title: 'Build the form' }, owner);
    const idea = tasks.create(projectId, { title: 'Form layout?', type: 'research', for_task_id: other.key }, owner);
    expect(tasks.load(other.id).depends_on).toEqual([]);
    tasks.update(idea, { type: 'design' }, owner);
    expect(tasks.load(other.id).depends_on).toEqual([idea.id]);
    expect(
      mdb.repos.events.list({ type: 'task.updated' }).some((e) => e.summary.includes('waits for its design')),
    ).toBe(true);
  });

  it('a design filed --for a task makes that task depend on it; research --for does not', () => {
    const asking = tasks.create(projectId, { title: 'Build the page' }, owner);
    const dev = runOf('dev');
    const design = tasks.create(projectId, { title: 'Design the page', type: 'design', for_task_id: asking.key }, dev);
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    // The implementation waits: next gives the design task's turn to design runs, not the asking task to dev.
    expect(tasks.next(projectId, 'dev').task?.id).not.toBe(asking.id);
    const research = tasks.create(
      projectId,
      { title: 'Which chart lib?', type: 'research', for_task_id: asking.key },
      dev,
    );
    expect(tasks.load(asking.id).depends_on).toEqual([design.id]);
    expect(research.for_task_id).toBe(asking.id);
  });
});

describe('design review answers (VM-218)', () => {
  let inbox: InboxService;
  beforeEach(() => {
    inbox = new InboxService({ db: mdb, tasks });
  });

  /** A design filed for `asking`, finished by a design run (two screenshots), and its review item. */
  function finishedDesign(overrides?: object) {
    if (overrides) mdb.repos.projects.update(projectId, { config_overrides: overrides } as never);
    const asking = tasks.create(projectId, { title: 'Registry usage page' }, owner);
    const design = tasks.create(
      projectId,
      { title: 'Design the registry usage page', type: 'design', for_task_id: asking.key },
      owner,
    );
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(design, 'start', run);
    const shots = [shot(design, run.runId, 'usage-1280.png'), shot(design, run.runId, 'usage-390.png')];
    tasks.handoff(tasks.load(design.id), 'Two artboards: filled and empty.', run);
    tasks.act(tasks.load(design.id), 'review', run);
    return { asking, design, run, shots, item: items().find((i) => i.gate === 'design') };
  }

  it('while the review is open, the implementation waits and no test run takes the design', () => {
    const { asking, design } = finishedDesign();
    expect(tasks.load(design.id).status).toBe('review');
    // A design in review is not approved: unlike other dependencies, review does not unblock dev work.
    expect(tasks.next(projectId, 'dev').task?.id).not.toBe(asking.id);
    expect(tasks.next(projectId, 'dev', { explain: true }).reason).toContain(`waits for ${design.key} (review)`);
    expect(tasks.next(projectId, 'test').task).toBeNull();
    expect(tasks.next(projectId, 'test', { explain: true }).reason).toContain(
      `${design.key} is a design waiting for its review item`,
    );
  });

  it('Approve: the design is done, the item resolved and the implementation becomes workable with the design', () => {
    const { asking, design, item, shots } = finishedDesign();
    inbox.answer(item!, { option: 'approve' }, owner);
    expect(tasks.load(design.id).status).toBe('done');
    expect(mdb.repos.inbox.get(item!.id)).toMatchObject({ status: 'resolved', answer: { option: 'approve' } });
    expect(tasks.next(projectId, 'dev').task?.id).toBe(asking.id);
    expect(approvedDesigns(mdb.repos, tasks.load(asking.id))).toEqual([
      {
        key: design.key,
        title: 'Design the registry usage page',
        folder: `docs/design/proposals/${design.key}/`,
        screenshots: shots.map((a) => ({ id: a.id, name: a.name })),
      },
    ]);
  });

  it('Request changes: the design goes back to ready with the feedback heading its handoff, for the next design run', () => {
    const { asking, design, item } = finishedDesign();
    inbox.answer(item!, { option: 'changes', text: 'Show bytes, not GB; add the error state.' }, owner);
    const reopened = tasks.load(design.id);
    expect(reopened).toMatchObject({ status: 'ready', attempts: 1 });
    expect(reopened.handoff).toMatch(/^Changes requested by owner \(design review, round 1\):\n/);
    expect(reopened.handoff).toContain('Show bytes, not GB; add the error state.');
    expect(reopened.handoff).toContain(`Start from the previous proposal in \`docs/design/proposals/${design.key}/\``);
    expect(reopened.handoff).toContain('Previous handoff:\nTwo artboards: filled and empty.');
    expect(mdb.repos.inbox.get(item!.id)?.status).toBe('resolved');
    // The implementation keeps waiting; the next design run gets the design with the feedback in its prompt.
    expect(tasks.next(projectId, 'dev').task?.id).not.toBe(asking.id);
    const next = tasks.next(projectId, 'design');
    expect(next.task?.id).toBe(design.id);
    const prompt = assembleContext({
      run: { id: 'R2', mode: 'design' },
      project: { name: 'P', slug: 'p' },
      harness: 'harness',
      state: null,
      task: next.task,
      answers: next.answers,
      memory: [],
      lastSummary: null,
      budgetTokens: 4000,
    }).prompt;
    expect(prompt).toContain('Handoff from the previous run:\nChanges requested by owner (design review, round 1):');
    expect(prompt).toContain('Show bytes, not GB; add the error state.');

    // Round two: the run sends it again, a new item; the owner's rounds never block the design.
    const run2 = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(tasks.load(design.id), 'start', run2);
    tasks.act(tasks.load(design.id), 'review', run2);
    const second = items().find((i) => i.gate === 'design' && i.status === 'open')!;
    inbox.answer(second, { option: 'changes', text: 'Closer.' }, owner);
    expect(tasks.load(design.id)).toMatchObject({ status: 'ready', attempts: 2 });
  });

  it('a text without an option requests changes too', () => {
    const { design, item } = finishedDesign();
    inbox.answer(item!, { text: 'Use the table component.' }, owner);
    expect(tasks.load(design.id).status).toBe('ready');
    expect(tasks.load(design.id).handoff).toContain('Use the table component.');
  });

  it('owner approval (default): a controller cannot answer; with approval controller it can', () => {
    const controller: TaskActor = { kind: 'controller', actor: 'controller:p' };
    const { item } = finishedDesign();
    expect(() => inbox.answer(item!, { option: 'approve' }, controller)).toThrow(/only the owner/);

    const other = finishedDesign({ modes: { design: { approval: 'controller' } } });
    inbox.answer(other.item!, { option: 'approve' }, controller);
    expect(tasks.load(other.design.id).status).toBe('done');
  });

  it('approval none: the design is done at once and the inbox keeps a resolved record', () => {
    const { asking, design, item } = finishedDesign({ modes: { design: { approval: 'none' } } });
    expect(tasks.load(design.id).status).toBe('done');
    expect(item).toMatchObject({ status: 'resolved', gate: 'design' });
    expect(item!.context).toContain('modes.design.approval: none');
    expect(tasks.next(projectId, 'dev').task?.id).toBe(asking.id);
  });

  it('designs waiting for review do not fill the review queue', () => {
    finishedDesign();
    expect(reviewCount(mdb.repos, projectId)).toBe(0);
    const dev = runOf('dev');
    const feature = tasks.create(projectId, { title: 'Feature' }, owner);
    tasks.act(feature, 'start', dev);
    tasks.act(tasks.load(feature.id), 'review', dev);
    expect(reviewCount(mdb.repos, projectId)).toBe(1);
  });

  it('the owner moving the design out of review resolves its item', () => {
    const { design, item } = finishedDesign();
    tasks.act(tasks.load(design.id), 'done', owner);
    expect(mdb.repos.inbox.get(item!.id)?.status).toBe('resolved');
  });

  it('a second review round leaves one open item: the owner reject resolved the first (VM-543)', () => {
    const { design, item } = finishedDesign();
    tasks.act(tasks.load(design.id), 'reject', owner, 'Wrong layout.');
    expect(mdb.repos.inbox.get(item!.id)?.status).toBe('resolved');
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(tasks.load(design.id), 'start', run);
    tasks.act(tasks.load(design.id), 'review', run);
    const open = items().filter((i) => i.gate === 'design' && i.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(item!.id);
  });
});

describe('controller design review routing (VM-218)', () => {
  it('with approval controller a new design review item goes to the controller; otherwise nothing', async () => {
    const said: string[] = [];
    const notes: string[] = [];
    const router = new DesignReviewRouter({
      repos: mdb.repos,
      send: async (_p, text) => {
        said.push(text);
        return { id: 'R' };
      },
      note: (_i, text) => notes.push(text),
    });
    const design = tasks.create(projectId, { title: 'Design X', type: 'design' }, owner);
    const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
    tasks.act(design, 'start', run);
    tasks.act(tasks.load(design.id), 'review', run);
    const item = items()[0]!;
    await router.onCreated(item);
    expect(said).toEqual([]);

    mdb.repos.projects.update(projectId, {
      config_overrides: { modes: { design: { approval: 'controller' } } },
    } as never);
    await router.onCreated(item);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`Design review (inbox item ${item.id}): ${design.key} Design X`);
    expect(said[0]).toContain('docs/DESIGN.md');
    expect(said[0]).toContain(`vibem inbox answer ${item.id} approve`);
    expect(said[0]).toContain(`vibem inbox answer ${item.id} changes -m`);

    const failing = new DesignReviewRouter({
      repos: mdb.repos,
      send: async () => {
        throw new Error('no controller account');
      },
      note: (_i, text) => notes.push(text),
    });
    await failing.onCreated(item);
    expect(notes).toEqual([
      'The project controller could not take this design review (no controller account); it is yours.',
    ]);
  });
});

describe('design variants review (VM-504)', () => {
  let inbox: InboxService;
  beforeEach(() => {
    inbox = new InboxService({ db: mdb, tasks });
    mdb.repos.projects.update(projectId, {
      config_overrides: { modes: { design: { variants: [{ provider: 'claude' }, { provider: 'codex' }] } } },
    } as never);
  });

  /** A design filed for `asking`, split into variants claude and codex; `finish` sends one to review by its run. */
  function variants() {
    const asking = tasks.create(projectId, { title: 'Registry usage page' }, owner);
    const design = tasks.create(
      projectId,
      { title: 'Design the registry usage page', type: 'design', for_task_id: asking.key, acceptance: ['1280/390'] },
      owner,
    );
    const work = tasks.variantWork(projectId);
    const [claude, codex] = work.map((w) => w.task);
    const finish = (variant: Task, provider: string) => {
      const run = runOf('design') as Extract<TaskActor, { kind: 'run' }>;
      mdb.repos.runs.update(run.runId, { provider, task_ids: [variant.id] } as never);
      tasks.act(tasks.load(variant.id), 'start', run);
      shot(tasks.load(variant.id), run.runId, `${provider}-1280.png`);
      tasks.handoff(tasks.load(variant.id), `The ${provider} take.`, run);
      tasks.act(tasks.load(variant.id), 'review', run);
      mdb.repos.runs.update(run.runId, { status: 'succeeded' } as never); // the run ended
      return run;
    };
    return { asking, design, claude: claude!, codex: codex!, finish };
  }
  const variantItems = () => items().filter((i) => i.gate === 'design');

  it('no item per variant; the last one in review makes one item with each variant and Pick / Request changes', () => {
    const { asking, design, claude, codex, finish } = variants();
    finish(claude, 'claude');
    expect(variantItems()).toEqual([]);
    // A variant in review waits for the reviewer, never for a test run.
    expect(tasks.next(projectId, 'test').task).toBeNull();
    finish(codex, 'codex');
    const [item] = variantItems();
    expect(variantItems()).toHaveLength(1);
    expect(item).toMatchObject({
      type: 'approval',
      status: 'open',
      title: `Pick a design for ${design.key}: Design the registry usage page`,
      task_ids: [design.id, claude.id, codex.id, asking.id],
    });
    expect(item!.options.map((o) => o.key)).toEqual([
      'pick:claude',
      'pick:codex',
      'changes',
      'changes:claude',
      'changes:codex',
    ]);
    expect(item!.context).toContain('## Variant claude');
    expect(item!.context).toContain(`docs/design/proposals/${design.key}/codex/`);
    expect(item!.context).toContain('codex-1280.png');
    expect(item!.context).toContain('The codex take.');
    expect(reviewCount(mdb.repos, projectId)).toBe(0);
    expect(tasks.next(projectId, 'test').task).toBeNull();
  });

  it('Pick: the variant is the design, the other is not chosen, the design done and the implementation workable', () => {
    const { asking, design, claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    const [item] = variantItems();
    inbox.answer(item!, { option: 'pick:codex', text: 'Cleaner table.' }, owner);
    expect(tasks.load(codex.id).status).toBe('done');
    expect(tasks.load(claude.id)).toMatchObject({
      status: 'cancelled',
      labels: ['design-variant:claude', 'not-chosen'],
    });
    const done = tasks.load(design.id);
    expect(done.status).toBe('done');
    expect(done.handoff).toContain(`variant codex (${codex.key})`);
    expect(mdb.repos.inbox.get(item!.id)).toMatchObject({ status: 'resolved', answer: { option: 'pick:codex' } });
    expect(tasks.next(projectId, 'dev').task?.id).toBe(asking.id);
    const [approved] = approvedDesigns(mdb.repos, tasks.load(asking.id));
    expect(approved).toMatchObject({ key: design.key, folder: `docs/design/proposals/${design.key}/codex/` });
    expect(approved!.screenshots.map((s) => s.name)).toEqual(['codex-1280.png']);
    // The not-chosen screenshots stay on their variant.
    expect(
      mdb.repos.artifacts.list({ project_id: projectId }).filter((a) => a.task_ids.includes(claude.id)),
    ).toHaveLength(1);
  });

  it('Request changes to one variant: only it goes back; once it is in review again a new item shows both', () => {
    const { claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    const [item] = variantItems();
    inbox.answer(item!, { option: 'changes:claude', text: 'Larger type.' }, owner);
    const back = tasks.load(claude.id);
    expect(back.status).toBe('ready');
    expect(back.handoff).toContain('Larger type.');
    expect(back.handoff).toContain(`docs/design/proposals/${tasks.load(claude.parent_id!).key}/claude/`);
    expect(tasks.load(codex.id).status).toBe('review');
    expect(mdb.repos.inbox.get(item!.id)!.status).toBe('resolved');
    expect(tasks.variantWork(projectId).map((w) => w.task.id)).toEqual([claude.id]);
    finish(tasks.load(claude.id), 'claude');
    expect(variantItems().filter((i) => i.status === 'open')).toHaveLength(1);
  });

  it('Request changes (all) and a text without an option send every variant back', () => {
    const { claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    inbox.answer(variantItems()[0]!, { text: 'Both miss the empty state.' }, owner);
    expect([tasks.load(claude.id).status, tasks.load(codex.id).status]).toEqual(['ready', 'ready']);
  });

  it('with approval controller the controller gets the pick commands', () => {
    mdb.repos.projects.update(projectId, {
      config_overrides: {
        modes: { design: { approval: 'controller', variants: [{ provider: 'claude' }, { provider: 'codex' }] } },
      },
    } as never);
    const { claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    const item = variantItems()[0]!;
    const router = new DesignReviewRouter({ repos: mdb.repos, send: async () => undefined, note: () => undefined });
    const text = router.message(item)!;
    expect(text).toContain(`vibem inbox answer ${item.id} pick:claude`);
    expect(text).toContain(`vibem inbox answer ${item.id} pick:codex`);
    expect(text).toContain('changes:<name>');
  });

  it('edge (test run): an unknown pick option is refused and changes nothing', () => {
    const { design, claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    const [item] = variantItems();
    expect(() => inbox.answer(item!, { option: 'pick:nope' }, owner)).toThrow();
    expect([tasks.load(claude.id).status, tasks.load(codex.id).status]).toEqual(['review', 'review']);
    expect(tasks.load(design.id).status).not.toBe('done');
    expect(mdb.repos.inbox.get(item!.id)!.status).toBe('open');
  });

  it('edge (test run): a second answer after a pick is refused', () => {
    const { claude, codex, finish } = variants();
    finish(claude, 'claude');
    finish(codex, 'codex');
    const [item] = variantItems();
    inbox.answer(item!, { option: 'pick:claude' }, owner);
    expect(() => inbox.answer(mdb.repos.inbox.get(item!.id)!, { option: 'pick:codex' }, owner)).toThrow();
    expect(tasks.load(claude.id).status).toBe('done');
    expect(tasks.load(codex.id).status).toBe('cancelled');
  });

  it('edge (test run): one variant cancelled by the owner; the other in review makes the item alone', () => {
    const { claude, codex, finish } = variants();
    tasks.act(tasks.load(claude.id), 'cancel', owner, 'Not needed.');
    finish(codex, 'codex');
    const open = variantItems().filter((i) => i.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]!.options.map((o) => o.key)).toContain('pick:codex');
    expect(open[0]!.options.map((o) => o.key)).not.toContain('pick:claude');
  });
});
