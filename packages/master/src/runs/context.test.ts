// A test run's review queue in the prompt (task VM-140): every queued task carries its latest handoff and the owner's
// answers on it, clipped so the queue fits the budget.
import type { InboxItem, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { assembleContext, deadlineLine, handoffSpecs, nodeLine, reposBlock } from './context.js';

const task = (key: string, over: Partial<Task> = {}): Task =>
  ({
    id: `id-${key}`,
    key,
    title: `Title ${key}`,
    status: 'review',
    priority: 1,
    description: '',
    acceptance: ['works'],
    handoff: null,
    assumptions: [],
    labels: [],
    ...over,
  }) as Task;

const answered = (id: string, taskId: string, text: string, at: string): InboxItem =>
  ({
    id,
    title: `Question ${id}`,
    task_ids: [taskId],
    answer: { option: null, text, by: 'owner', at },
  }) as unknown as InboxItem;

const base = {
  run: { id: 'R1', mode: 'test' },
  project: { name: 'Shop', slug: 'shop' },
  harness: 'harness',
  state: null,
  answers: [],
  memory: [],
  lastSummary: null,
};

describe('test run queue (task VM-140)', () => {
  it('each queued task shows its handoff and the owner answers on it, oldest answer first', () => {
    const a = task('SH-1', { handoff: 'Done: API.\nVerify: pnpm test packages/api' });
    const b = task('SH-2');
    const ctx = assembleContext({
      ...base,
      task: task('SH-0'),
      queue: [a, b],
      queueAnswers: new Map([
        [
          a.id,
          [
            answered('I2', a.id, 'second', '2026-11-30T10:00:00Z'),
            answered('I1', a.id, 'use port 3118', '2026-11-30T09:00:00Z'),
          ],
        ],
      ]),
      budgetTokens: 10_000,
    });
    expect(ctx.prompt).toContain(
      [
        '- SH-1 — Title SH-1',
        '  - works',
        '  Handoff:',
        '    Done: API.',
        '    Verify: pnpm test packages/api',
        '  Owner answers:',
        '  - Question I1 → use port 3118',
        '  - Question I2 → second',
        '- SH-2 — Title SH-2',
      ].join('\n'),
    );
  });

  it('clips long handoffs and answers', () => {
    const a = task('SH-1', { handoff: 'x'.repeat(5000) });
    const ctx = assembleContext({
      ...base,
      task: null,
      queue: [a],
      queueAnswers: new Map([[a.id, [answered('I1', a.id, 'y'.repeat(5000), '2026-11-30T09:00:00Z')]]]),
      budgetTokens: 10_000,
    });
    const line = ctx.prompt.split('\n').find((l) => l.startsWith('    x'))!;
    expect(line.length).toBeLessThan(820);
    expect(line.endsWith('…')).toBe(true);
    const answer = ctx.prompt.split('\n').find((l) => l.includes('→ yyy'))!;
    expect(answer.length).toBeLessThan(320);
  });
});

describe('e2e specs named in dev handoffs (task VM-1031)', () => {
  it('a test run lists the specs of its task and queue, from the whole handoff', () => {
    const long = `${'x'.repeat(2000)}\nTest run: e2e/inbox-answers.spec.ts and e2e/settings.spec.ts.`;
    const ctx = assembleContext({
      ...base,
      task: task('SH-0', { handoff: 'Cover `e2e/inbox-answers.spec.ts` (inbox page).' }),
      queue: [task('SH-1', { handoff: long }), task('SH-2', { handoff: 'No UI change; files.e2e.test.ts green.' })],
      budgetTokens: 10_000,
    });
    expect(ctx.prompt).toContain(
      [
        '## e2e specs the dev handoffs name — run them besides the full suites',
        '- e2e/inbox-answers.spec.ts — SH-0, SH-1',
        '- e2e/settings.spec.ts — SH-1',
      ].join('\n'),
    );
    // Dev runs get no such list; nor does a test run whose handoffs name none.
    expect(
      assembleContext({
        ...base,
        run: { id: 'R2', mode: 'dev' },
        task: task('SH-0', { handoff: 'e2e/a.spec.ts' }),
        budgetTokens: 10_000,
      }).prompt,
    ).not.toContain('e2e specs the dev handoffs name');
    expect(assembleContext({ ...base, task: task('SH-2'), budgetTokens: 10_000 }).prompt).not.toContain(
      'e2e specs the dev handoffs name',
    );
  });

  it('finds Playwright and Cypress specs, not vitest files', () => {
    const t = (key: string, handoff: string) => ({ key, handoff });
    expect(
      handoffSpecs([
        t(
          'A-1',
          'specs: board.spec.ts, e2e/runs/run-page.spec.tsx, cypress/e2e/login.cy.js; vitest: x.test.ts, y.e2e.test.ts',
        ),
        t('A-2', 'again board.spec.ts'),
      ]),
    ).toEqual([
      ['board.spec.ts', ['A-1', 'A-2']],
      ['e2e/runs/run-page.spec.tsx', ['A-1']],
      ['cypress/e2e/login.cy.js', ['A-1']],
    ]);
  });
});

describe('run deadline in the run context (task VM-84)', () => {
  it('names the limit, the end time in UTC and the no-new-task margin; work runs only', () => {
    const deadline = { at: '2026-11-30T15:33:07.123Z', limit_minutes: 120, min_minutes_for_new_task: 30 };
    expect(deadlineLine(deadline)).toBe(
      'Time limit: 120 min — this run ends at 2026-11-30T15:33Z (UTC; `date -u` shows the time now). Take no new ' +
        'task with less than 30 min left: finish, hand over, write the summary.',
    );
    expect(deadlineLine({ ...deadline, min_minutes_for_new_task: 0 })).not.toMatch(/no new task/);
    const ctx = assembleContext({ ...base, task: null, budgetTokens: 4000, deadline });
    expect(ctx.prompt).toContain('this run ends at 2026-11-30T15:33Z');
    expect(assembleContext({ ...base, task: null, budgetTokens: 4000 }).prompt).not.toContain('Time limit:');
  });
});

describe('repos in the run context (task VM-153)', () => {
  const repos = [
    { name: 'workspace', path: '.', role: 'workspace', merge_to: 'main', readonly: false },
    { name: 'internal', path: 'internal', role: 'code', merge_to: 'main', readonly: false },
    { name: 'design-kit', path: 'ref/design-kit', role: 'reference', merge_to: 'main', readonly: false },
    { name: 'vendored', path: 'vendor/lib/', role: 'code', merge_to: 'develop', readonly: true },
  ];

  it('says only the run branch is pushed and which repos the platform merges after the run (VM-806)', () => {
    expect(reposBlock(repos)).toBe(
      "Repos (`git push` takes only this run's branch; never ask for other push access, push_allow changes or " +
        'hand-applied bundles — the platform merges your branch):\n' +
        "- workspace `.` (workspace): commit and push this run's branch; merged into main after the run\n" +
        "- internal `internal/` (code): commit and push this run's branch; merged into main after the run\n" +
        '- design-kit `ref/design-kit/` (reference): not merged — changes here are lost; file a task or ask instead\n' +
        '- vendored `vendor/lib/` (code, read-only): not merged — changes here are lost; file a task or ask instead',
    );
    const ctx = assembleContext({ ...base, task: null, budgetTokens: 4000, repos });
    expect(ctx.prompt).toContain("- internal `internal/` (code): commit and push this run's branch; merged into main");
    expect(assembleContext({ ...base, task: null, budgetTokens: 4000 }).prompt).not.toContain('Repos (');
  });
});

describe("the run's node platforms in the run context (task VM-509)", () => {
  const at = '2026-12-02T19:00:00.000Z';
  it('names native and QEMU-emulated platforms, no emulation, unknown and not reported', () => {
    const emulated = nodeLine({
      name: 'deck',
      platforms: {
        checked_at: at,
        native: 'linux/amd64',
        emulated: ['linux/arm64'],
        source: 'host-inspect',
        note: null,
      },
    });
    expect(emulated).toBe(
      'Node: deck — runs containers for linux/amd64 (native), linux/arm64 under QEMU (test containers only; images ' +
        'you build or ship stay native). Never register binfmt yourself.',
    );
    expect(
      nodeLine({
        name: 'pi',
        platforms: { checked_at: at, native: 'linux/arm64', emulated: [], source: 'binfmt', note: 'no entries' },
      }),
    ).toContain('linux/arm64 (native) only — no QEMU emulation, foreign-architecture containers do not run here');
    expect(
      nodeLine({
        name: 'pi',
        platforms: { checked_at: at, native: 'linux/arm64', emulated: [], source: 'unknown', note: 'no Docker' },
      }),
    ).toContain(
      'emulation unknown (no Docker): check one with `docker run --rm --platform <platform> alpine uname -m`',
    );
    expect(nodeLine({ name: 'old', platforms: null })).toContain('container platforms not reported');
    const ctx = assembleContext({ ...base, task: null, budgetTokens: 4000, node: { name: 'deck', platforms: null } });
    expect(ctx.prompt).toMatch(/## Run context\n.*\nNode: deck — /);
    expect(assembleContext({ ...base, task: null, budgetTokens: 4000 }).prompt).not.toContain('Node: ');
  });
});

describe('controller: open tasks without a milestone (VM-340)', () => {
  it('names the count and the newest keys in the run context; nothing without any', () => {
    const keys = Array.from({ length: 18 }, (_, i) => `SH-${30 - i}`);
    const ctx = assembleContext({
      ...base,
      run: { id: 'R2', mode: 'controller' },
      task: null,
      noMilestone: keys,
      budgetTokens: 10_000,
    });
    expect(ctx.prompt).toContain('Open tasks without a milestone: 18 (SH-30, SH-29,');
    expect(ctx.prompt).toContain('SH-16, … 3 more)');
    expect(ctx.prompt).toContain('vibem task set <key> --milestone');
    expect(assembleContext({ ...base, task: null, noMilestone: [], budgetTokens: 10_000 }).prompt).not.toContain(
      'without a milestone',
    );
  });
});

describe('checks by touched path of a test run (VM-1745)', () => {
  const merged = (paths: string[]) => ({
    workspace: { sha: 'abc', at: '2026-12-14T08:00:00Z', run_id: null, base: 'develop', paths },
  });
  const pathChecks = [
    {
      paths: ['packages/shared/src/config/**'],
      commands: ['pnpm vitest run packages/shared/src/config'],
      e2e: ['e2e/screens-settings.spec.ts'],
    },
    { paths: ['docs/**'], commands: [], e2e: ['e2e/docs.spec.ts'] },
  ];

  it('lists per task the commands and specs its merged paths need; nothing for other tasks or modes', () => {
    const ctx = assembleContext({
      ...base,
      task: task('SH-1', { merged: merged(['packages/shared/src/config/schema.ts', 'docs/SPEC.md']) }),
      queue: [task('SH-2', { merged: merged(['README.md']) }), task('SH-3')],
      pathChecks,
      budgetTokens: 10_000,
    });
    expect(ctx.prompt).toContain(
      '## Checks by touched path (`verification.paths`) — run these for the tasks you verify\n' +
        '- SH-1: run `pnpm vitest run packages/shared/src/config`; e2e `e2e/screens-settings.spec.ts`, `e2e/docs.spec.ts`\n',
    );
    expect(ctx.prompt).not.toMatch(/- SH-2: run|- SH-3: run/);
    const dev = assembleContext({
      ...base,
      run: { id: 'R2', mode: 'dev' },
      task: task('SH-1', { merged: merged(['docs/SPEC.md']) }),
      pathChecks,
      budgetTokens: 10_000,
    });
    expect(dev.prompt).not.toContain('Checks by touched path');
  });
});
