// CLI e2e (task 195): task, next, handoff/assume, milestone, request and history commands against a real test master.
import type { HistoryUndoResult, Project, Task, TaskBulkResult } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as reviewSync from '../src/review-sync.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

interface Opts {
  stdin?: string;
  env?: Record<string, string>;
  files?: Record<string, string>;
}
async function vibem(argv: string[], opts: Opts = {}) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...opts.env },
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}
const parse = <T>(out: string[]) => JSON.parse(out.join('\n')) as T;

/** A project via the CLI; returns the stored project (key prefix, ULID). */
async function project(name: string): Promise<Project> {
  const res = await vibem(['project', 'new', name, '--json']);
  expect(res.code, res.err.join('\n')).toBe(0);
  return parse<Project>(res.out);
}
function runToken(p: Project, mode: 'dev' | 'test' | 'design' = 'dev'): string {
  const run = m.db.repos.runs.create({
    project_id: p.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return m.tokens.create({ scope: `run:${run.id}` }).secret;
}
const keyOf = (out: string[]) => out[0]!.replace(/^created /, '').split('  ')[0]!;

describe('vibem task show: owner answers (task VM-140)', () => {
  it('prints the answered inbox items linked to the task, also for a run token', async () => {
    const p = await project('Answer Proj');
    const env = { VIBEM_PROJECT: 'answer-proj' };
    const key = keyOf((await vibem(['task', 'add', 'Gitea on the host'], { env })).out);
    const task = m.db.repos.tasks.list(p.id).find((t) => t.key === key)!;
    const item = m.db.repos.inbox.create({
      project_id: p.id,
      type: 'question',
      title: 'Which port for the throwaway Gitea?',
      options: [
        { key: 'a', label: 'Port 3118' },
        { key: 'b', label: 'Port 3117' },
      ],
      task_ids: [task.id],
      created_by: 'run:other',
    });
    m.db.repos.inbox.update(item.id, {
      status: 'answered',
      answer: { option: 'a', text: 'it is free on the host', by: 'owner', at: '2026-11-30T09:15:00.000Z' },
    } as never);
    m.db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Unanswered', task_ids: [task.id] });
    for (const extra of [{}, { VIBEM_TOKEN: runToken(p, 'test') }] as Record<string, string>[]) {
      const show = await vibem(['task', 'show', key], { env: { ...env, ...extra } });
      expect(show.code, show.err.join('\n')).toBe(0);
      expect(show.out, show.err.join('\n')).toContain('owner answers:');
      expect(show.out).toContain(
        '- Which port for the throwaway Gitea? → Port 3118 — it is free on the host (owner, 2026-11-30 09:15; answered)',
      );
      expect(show.out.join('\n')).not.toContain('Unanswered');
    }
    const json = parse<Task & { answers: { id: string }[] }>((await vibem(['task', 'show', key, '--json'])).out);
    expect(json.answers.map((a) => a.id)).toEqual([item.id]);
  });
});

describe('vibem task', () => {
  it('add, ls with filters and list flags, show, set, rm, --json, --if-version conflict, usage errors', async () => {
    const p = await project('Task Proj');
    const env = { VIBEM_PROJECT: 'task-proj' };
    const a = await vibem(['task', 'add', 'First task', '-d', 'Do it', '--acc', 'works, really', '--acc', 'tested'], {
      env,
    });
    expect(a.code, a.err.join('\n')).toBe(0);
    expect(a.out[0]).toMatch(new RegExp(`^created ${p.key_prefix}-1 {2}ready {2}P\\d {2}feature {2}First task$`));
    const k1 = keyOf(a.out);
    const b = await vibem([
      'task',
      'add',
      'Second',
      '-p',
      'task-proj',
      '--dep',
      k1,
      '--label',
      'ui,api',
      '--type',
      'bug',
      '--priority',
      '0',
      '--backlog',
    ]);
    expect(b.out[0]).toMatch(/ {2}backlog {2}P0 {2}bug {2}Second {2}#ui,api$/);
    const k2 = keyOf(b.out);
    await vibem(['task', 'add', 'Third', '--mode', 'test'], { env });

    const ls = await vibem(['task', 'ls'], { env });
    expect(ls.out.map((l) => l.split('  ')[0])).toEqual([k1, k2, `${p.key_prefix}-3`]);
    expect(ls.out.join('\n')).not.toMatch(/undefined|null/);
    expect((await vibem(['task', 'ls', '--status', 'backlog'], { env })).out.map((l) => l.split('  ')[0])).toEqual([
      k2,
    ]);
    expect((await vibem(['task', 'ls', '--label', 'ui'], { env })).out).toHaveLength(1);
    expect((await vibem(['task', 'ls', '-q', 'third'], { env })).out).toHaveLength(1);
    expect((await vibem(['task', 'ls', '--mode', 'test'], { env })).out).toHaveLength(1);
    expect((await vibem(['task', 'ls', '--filter', 'priority=0'], { env })).out.map((l) => l.split('  ')[0])).toEqual([
      k2,
    ]);
    // Types (VM-1766): one or several, a wrong one is a usage error.
    expect((await vibem(['task', 'ls', '--type', 'bug'], { env })).out.map((l) => l.split('  ')[0])).toEqual([k2]);
    expect((await vibem(['task', 'ls', '--type', 'bug,feature'], { env })).out).toHaveLength(3);
    expect((await vibem(['task', 'ls', '--type', 'bogus'], { env })).code).toBe(2);
    const page = await vibem(['task', 'ls', '-n', '2'], { env });
    expect(page.out).toHaveLength(2);
    expect(page.err[0]).toMatch(/^more: --cursor /);
    const cursor = page.err[0]!.split(' ')[2]!;
    expect((await vibem(['task', 'ls', '--cursor', cursor], { env })).out).toHaveLength(1);
    expect((await vibem(['task', 'ls', '-n', '1', '--all'], { env })).out).toHaveLength(3);
    const fields = await vibem(['task', 'ls', '--fields', 'key,status', '--json'], { env });
    expect(parse<{ items: object[] }>(fields.out).items[0]).toEqual({ key: k1, status: 'ready' });

    // Priority words (VM-1766): urgent|high|medium|low = 0-3; anything else is a usage error naming them.
    const high = await vibem(['task', 'add', 'Worded', '--priority', 'high', '--json'], { env });
    expect(JSON.parse(high.out.join('\n')).priority).toBe(1);
    const bad = await vibem(['task', 'add', 'Wrong', '--priority', 'soon'], { env });
    expect(bad.code).toBe(2);
    expect(bad.err[0]).toContain('urgent|high|medium|low');
    expect((await vibem(['task', 'rm', JSON.parse(high.out.join('\n')).key])).code).toBe(0);
    const show = await vibem(['task', 'show', k2]);
    expect(show.out[0]).toBe(`task: ${k2} Second`);
    expect(show.out).toContain('labels: ui, api');
    // Bug 204: references print as keys, and keys are case-insensitive.
    expect(show.out).toContain(`depends on: ${k1}`);
    expect((await vibem(['task', 'show', k2.toLowerCase()])).out[0]).toBe(`task: ${k2} Second`);
    // Bug 208: lower-case keys in --dep/--parent.
    // A second "Third" (VM-1021): warned with the candidate, created with --allow-duplicate.
    const dup = await vibem(['task', 'add', 'Third'], { env });
    expect(dup.code).toBe(1);
    expect(dup.err.join('\n')).toMatch(/possible_duplicate[\s\S]*--allow-duplicate/);
    const k3 = keyOf(
      (
        await vibem(
          ['task', 'add', 'Third', '--dep', k1.toLowerCase(), '--parent', k2.toLowerCase(), '--allow-duplicate'],
          { env },
        )
      ).out,
    );
    const third = (await vibem(['task', 'show', k3])).out;
    expect(third).toContain(`depends on: ${k1}`);
    expect(third).toContain(`parent: ${k2}`);
    expect((await vibem(['task', 'rm', k3])).code).toBe(0);
    // VM-225: a research task filed for an asking task, allowed to file tasks.
    const k4 = keyOf(
      (
        await vibem(['task', 'add', 'Question', '--type', 'research', '--for', k2.toLowerCase(), '--allow-tasks'], {
          env,
        })
      ).out,
    );
    const fourth = (await vibem(['task', 'show', k4])).out;
    expect(fourth).toContain(`for: ${k2}`);
    expect(fourth).toContain('allows tasks: yes (ready follow-ups)');
    expect((await vibem(['task', 'set', k4, '--for', 'none', '--no-allow-tasks'])).code).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', k4, '--json'])).out)).toMatchObject({
      for_task_id: null,
      allow_tasks: false,
    });
    expect((await vibem(['task', 'rm', k4])).code).toBe(0);
    // VM-1643: paths round-trip; commas inside braces stay in the glob; none clears.
    const k5 = keyOf(
      (
        await vibem(
          ['task', 'add', 'Paths', '--paths', './packages/{web,cli}/src/**,docs/SPEC.md', '--paths', 'e2e/x.spec.ts'],
          { env },
        )
      ).out,
    );
    expect(parse<Task>((await vibem(['task', 'show', k5, '--json'])).out).paths).toEqual([
      'packages/{web,cli}/src/**',
      'docs/SPEC.md',
      'e2e/x.spec.ts',
    ]);
    expect((await vibem(['task', 'show', k5])).out).toContain(
      'paths: packages/{web,cli}/src/** docs/SPEC.md e2e/x.spec.ts',
    );
    expect((await vibem(['task', 'set', k5, '--paths', 'none'])).code).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', k5, '--json'])).out).paths).toEqual([]);
    expect((await vibem(['task', 'add', 'Bad', '--paths', '../etc/**'], { env })).code).not.toBe(0);
    expect((await vibem(['task', 'rm', k5])).code).toBe(0);
    // VM-1746: verification round-trip on add and set; task show prints it; none clears on set.
    const k6 = keyOf(
      (
        await vibem(['task', 'add', 'Verify', '--verify', '  run `scripts/cluster-it.sh`\ncheck on a 390 px phone  '], {
          env,
        })
      ).out,
    );
    expect(parse<Task>((await vibem(['task', 'show', k6, '--json'])).out).verification).toBe(
      'run `scripts/cluster-it.sh`\ncheck on a 390 px phone',
    );
    expect((await vibem(['task', 'show', k6])).out.join('\n')).toContain(
      'verification:\n  run `scripts/cluster-it.sh`\n  check on a 390 px phone',
    );
    expect((await vibem(['task', 'set', k6, '--verify', 'e2e/screens-settings.spec.ts'])).code).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', k6, '--json'])).out).verification).toBe(
      'e2e/screens-settings.spec.ts',
    );
    expect((await vibem(['task', 'set', k6, '--verify', 'none'])).code).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', k6, '--json'])).out).verification).toBeNull();
    // VM-2736: whether document-only work gets a test run; by-type goes back to the default.
    const testRun = async () => parse<Task>((await vibem(['task', 'show', k6, '--json'])).out).test_verification;
    expect(await testRun()).toBeNull();
    expect((await vibem(['task', 'set', k6, '--test-run', 'if-needed'])).code).toBe(0);
    expect(await testRun()).toBe(false);
    expect((await vibem(['task', 'show', k6])).out.join('\n')).toContain('test run: if needed');
    expect((await vibem(['task', 'set', k6, '--test-run', 'by-type'])).code).toBe(0);
    expect(await testRun()).toBeNull();
    expect((await vibem(['task', 'set', k6, '--test-run', 'never'])).code).not.toBe(0);
    // VM-3175: in review the choice applies at once; a task that does not qualify says why, and `done` closes it.
    expect((await vibem(['task', 'set', k6, '--status', 'review', '-m', 'measured on the device'])).code).toBe(0);
    const chosen = await vibem(['task', 'set', k6, '--test-run', 'if-needed']);
    expect(chosen.out.join('\n')).toContain('still waits for a test run: no run is known to have worked on it');
    expect((await vibem(['task', 'show', k6])).out.join('\n')).toContain('waits for a test run: no run is known');
    expect((await vibem(['task', 'done', k6, '-m', 'no second measurement'])).code).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', k6, '--json'])).out).status).toBe('done');
    expect((await vibem(['task', 'rm', k6])).code).toBe(0);
    const shown = parse<Task>((await vibem(['task', 'show', k1, '--json'])).out);
    expect(shown.acceptance).toEqual(['works, really', 'tested']);
    expect((await vibem(['task', 'show', k1])).out).toContain('acceptance:');

    const set = await vibem(['task', 'set', k1, '--title', 'First, renamed', '--priority', '1', '--owner-review']);
    expect(set.code, set.err.join('\n')).toBe(0);
    expect(set.out[0]).toMatch(/P1 {2}feature {2}First, renamed$/);
    const unset = await vibem(['task', 'set', k1, '--no-owner-review', '--if-version', String(shown.version + 1)]);
    expect(unset.code, unset.err.join('\n')).toBe(0);
    const stale = await vibem(['task', 'set', k1, '--title', 'X', '--if-version', '1']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict[\s\S]*current version: \d+/);

    expect((await vibem(['task', 'set', k1])).code).toBe(2);
    // Status with a reason, source and attempts (task VM-344).
    expect((await vibem(['task', 'set', k1, '--status', 'done'])).code).toBe(2);
    expect((await vibem(['task', 'set', k1, '-m', 'a reason alone'])).code).toBe(2);
    expect((await vibem(['task', 'set', k1, '--status', 'finished', '-m', 'not a status at all'])).code).toBe(2);
    const moved = await vibem(
      ['task', 'set', k1, '--status', 'review', '-m', 'the owner checked it by hand', '--source', 'controller'],
      { env },
    );
    expect(moved.code, moved.err.join('\n')).toBe(0);
    const after = parse<Task>((await vibem(['task', 'show', k1, '--json'])).out);
    expect(after).toMatchObject({ status: 'review', source: 'controller' });
    expect((await vibem(['task', 'set', k1, '--attempts', '0', '--source', 'owner'])).code).toBe(0);
    expect((await vibem(['task', 'show'])).code).toBe(2);
    expect((await vibem(['task', 'ls'])).code).toBe(2); // no project
    expect((await vibem(['task', 'add', 'x', '--type', 'epic'], { env })).code).toBe(2);
    expect((await vibem(['task', 'add', 'x', '--priority', '7'], { env })).code).toBe(2);
    expect((await vibem(['task', 'add', 'x', '--bogus'], { env })).code).toBe(2);
    const missing = await vibem(['task', 'show', 'ZZ-999']);
    expect(missing.code).toBe(1);
    expect(missing.err[0]).toMatch(/not_found/);

    expect((await vibem(['task', 'rm', `${p.key_prefix}-3`, '--if-version', '9'])).code).toBe(1);
    expect((await vibem(['task', 'rm', `${p.key_prefix}-3`])).out).toEqual([`deleted ${p.key_prefix}-3`]);
    expect((await vibem(['task', 'ls'], { env })).out).toHaveLength(2);
  });

  it('status actions with -m notes (stdin too), --json, illegal moves', async () => {
    const p = await project('Flow Proj');
    const env = { VIBEM_PROJECT: 'flow-proj' };
    const k = keyOf((await vibem(['task', 'add', 'Flow'], { env })).out);
    expect((await vibem(['task', 'start', k])).out[0]).toMatch(/ {2}in_progress {2}/);
    expect((await vibem(['task', 'review', k])).out[0]).toMatch(/ {2}review {2}/);
    const rejected = await vibem(['task', 'reject', k, '-m', '-'], { stdin: 'Fails on empty input\n' });
    expect(rejected.out[0]).toMatch(/ {2}ready {2}/);
    expect((await vibem(['task', 'show', k])).out.find((l) => l.startsWith('handoff: '))).toMatch(
      /Fails on empty input/,
    );
    expect((await vibem(['task', 'show', k])).out).toContain('attempts: 1 of 3');
    await vibem(['task', 'start', k]);
    await vibem(['task', 'review', k]);
    const verified = await vibem(['task', 'verify', k, '--json']);
    expect(parse<Task>(verified.out).status).toBe('done');
    const illegal = await vibem(['task', 'start', k]);
    expect(illegal.code).toBe(1);
    expect(illegal.err[0]).toMatch(/invalid_transition/);
    expect((await vibem(['task', 'reopen', k])).out[0]).toMatch(/ {2}ready {2}/);
    expect((await vibem(['task', 'block', k, '-m', 'needs a key'])).out[0]).toMatch(/ {2}blocked {2}/);
    expect((await vibem(['task', 'reopen', k])).code).toBe(0);
    expect((await vibem(['task', 'done', k])).out[0]).toMatch(/ {2}done {2}/);
    const k2 = keyOf((await vibem(['task', 'add', 'Doomed'], { env })).out);
    const stale = await vibem(['task', 'cancel', k2, '--if-version', '5']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/current version: 1/);
    expect((await vibem(['task', 'cancel', k2, '--if-version', '1'])).out[0]).toMatch(/ {2}cancelled {2}/);
    expect((await vibem(['task', 'start'])).code).toBe(2);
    // A dev run may not verify (403 from the master).
    const k3 = keyOf((await vibem(['task', 'add', 'Run task'], { env })).out);
    const dev = await vibem(['task', 'verify', k3], { env: { VIBEM_TOKEN: runToken(p) } });
    expect(dev.code).toBe(1);
    expect(dev.err[0]).toMatch(/forbidden/);
  });

  it('bulk from stdin and -f, bare arrays, project defaults, failed ops → exit 1', async () => {
    const p = await project('Bulk Proj');
    const body = {
      ops: [
        { op: 'create', ref: 'A', task: { title: 'Bulk A' } },
        { op: 'create', ref: 'B', task: { title: 'Bulk B', depends_on: ['A'] } },
      ],
    };
    const res = await vibem(['task', 'bulk', '-p', 'bulk-proj'], { stdin: JSON.stringify(body) });
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out).toEqual([
      expect.stringMatching(new RegExp(`^#0 {2}ok {2}${p.key_prefix}-1 {2}ready {2}P\\d {2}feature {2}Bulk A$`)),
      expect.stringMatching(new RegExp(`^#1 {2}ok {2}${p.key_prefix}-2 `)),
    ]);
    const file = JSON.stringify([
      { op: 'create', project_id: 'bulk-proj', task: { title: 'From file' } },
      { op: 'action', id: `${p.key_prefix}-1`, action: 'start' },
      { op: 'update', id: `${p.key_prefix}-2`, patch: { title: 'B2' }, expected_version: 99 },
    ]);
    const mixed = await vibem(['task', 'bulk', '-f', '/tmp/ops.json', '--json'], { files: { '/tmp/ops.json': file } });
    expect(mixed.code).toBe(1);
    const results = parse<TaskBulkResult>(mixed.out).results;
    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
    expect(results[2]!.error!.code).toBe('version_conflict');
    const compact = await vibem(['task', 'bulk', '-f', '/tmp/ops.json'], {
      files: { '/tmp/ops.json': JSON.stringify([{ op: 'delete', id: 'NOPE-1' }]) },
    });
    expect(compact.out[0]).toMatch(/^#0 {2}failed {2}not_found {2}/);
    expect((await vibem(['task', 'bulk'], { stdin: '' })).code).toBe(2);
    expect((await vibem(['task', 'bulk'], { stdin: 'ops: []' })).code).toBe(2);
    expect((await vibem(['task', 'bulk'], { stdin: '{"ops": 3}' })).code).toBe(2);
    expect((await vibem(['task', 'bulk'], { stdin: '[{"op":"create","task":{"title":"x"}}]' })).code).toBe(2);
  });
});

describe('vibem next / handoff / assume', () => {
  it('next prints the compact task text; handoff and assume as a run', async () => {
    const p = await project('Next Proj');
    const env = { VIBEM_PROJECT: 'next-proj' };
    const controller = m.tokens.create({ scope: `controller:${p.id}` }).secret;
    const none = await vibem(['next'], { env: { ...env, VIBEM_TOKEN: controller } });
    // Why there is none (VM-505).
    expect(none.out).toEqual(['No actionable task.', 'no ready dev task (nothing open)']);
    const k = keyOf((await vibem(['task', 'add', 'Build it', '--acc', 'it builds', '--mode', 'dev'], { env })).out);
    const dev = runToken(p);
    const next = await vibem(['next'], { env: { ...env, VIBEM_TOKEN: dev } });
    expect(next.code, next.err.join('\n')).toBe(0);
    expect(next.out[0]).toMatch(new RegExp(`^${k} Build it \\(ready`));
    expect(next.out).toContain('- it builds');
    expect(
      parse<{ task: Task | null }>((await vibem(['next', '--json'], { env: { ...env, VIBEM_TOKEN: dev } })).out).task
        ?.key,
    ).toBe(k);
    const test = await vibem(['next', '--mode', 'test'], { env: { ...env, VIBEM_TOKEN: controller } });
    expect(test.out).toEqual(['No actionable task for test.', 'no task in review (open: 1 ready)']);
    expect((await vibem(['next', '--mode', 'prod'], { env })).code).toBe(2);
    // The owner token has no `next` scope (R C only).
    expect((await vibem(['next'], { env })).code).toBe(1);

    const h = await vibem(['handoff', k, 'Parser done, CLI next'], { env: { VIBEM_TOKEN: dev } });
    expect(h.code, h.err.join('\n')).toBe(0);
    expect(h.out[0]).toMatch(new RegExp(`^handoff saved {2}${k} `));
    expect(
      (await vibem(['handoff', k, '@/tmp/h.md'], { env: { VIBEM_TOKEN: dev }, files: { '/tmp/h.md': 'From file' } }))
        .code,
    ).toBe(0);
    expect((await vibem(['task', 'show', k])).out).toContain('handoff: From file');
    const as = await vibem(['assume', k, '-'], { env: { VIBEM_TOKEN: dev }, stdin: 'UTC everywhere\n' });
    expect(as.out[0]).toMatch(new RegExp(`^assumption 1 recorded {2}${k} `));
    expect((await vibem(['task', 'show', k, '--json'])).out.join('\n')).toContain('UTC everywhere');
    // A card needs the kind of risk (VM-3122); a design choice has none.
    const bare = await vibem(['assume', k, 'Badge on the right', '--risky', 'design'], { env: { VIBEM_TOKEN: dev } });
    expect(bare.code).not.toBe(0);
    expect(bare.err.join('\n')).toMatch(/--risky must be one of data_loss, publishing, money, security, owner_device/);
    const card = await vibem(['assume', k, 'Drops old rows', '--risky', 'data_loss'], { env: { VIBEM_TOKEN: dev } });
    expect(card.code).toBe(0);
    const ls = (await vibem(['inbox', 'ls', '--type', 'assumption'])).out.join('\n');
    expect(ls).toMatch(/assumption\s+recorded\(no card\).*UTC everywhere/);
    expect(ls).toMatch(/assumption\s+open.*Drops old rows/);
    expect((await vibem(['assume', k, 'x'])).err[0]).toMatch(/forbidden/); // runs only
    expect((await vibem(['handoff', k], { env: { VIBEM_TOKEN: dev } })).code).toBe(2);
    expect((await vibem(['handoff', k, '   '], { env: { VIBEM_TOKEN: dev } })).code).toBe(2);
    const stale = await vibem(['handoff', k, 'late', '--if-version', '1'], { env: { VIBEM_TOKEN: dev } });
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict/);
  });
});

describe('vibem task note (VM-879)', () => {
  it('any run of the project notes a task; task show and next list the notes, newest first', async () => {
    const p = await project('Note Proj');
    const env = { VIBEM_PROJECT: 'note-proj' };
    const k = keyOf((await vibem(['task', 'add', 'Fix the parser', '--mode', 'dev'], { env })).out);
    const tester = runToken(p, 'test');
    const add = await vibem(['task', 'note', k, 'flaky on arm64: see run 01ABC'], {
      env: { ...env, VIBEM_TOKEN: tester },
    });
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out[0]).toMatch(new RegExp(`^note added to ${k} {2}\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d$`));
    const fromFile = await vibem(['task', 'note', k, '@/tmp/n.md', '--json'], {
      env: { ...env, VIBEM_TOKEN: runToken(p, 'design') },
      files: { '/tmp/n.md': 'Mockup in designs/parser' },
    });
    expect(parse<{ text: string; run_mode: string }>(fromFile.out)).toMatchObject({
      text: 'Mockup in designs/parser',
      run_mode: 'design',
    });
    expect((await vibem(['task', 'note', k, '  '], { env: { ...env, VIBEM_TOKEN: tester } })).code).toBe(2);

    const show = await vibem(['task', 'show', k], { env });
    expect(show.code, show.err.join('\n')).toBe(0);
    const at = show.out.indexOf('notes (2, newest first):');
    expect(at).toBeGreaterThan(0);
    expect(show.out[at + 1]).toMatch(/^- design run run:\S+ \d{4}-\d\d-\d\d \d\d:\d\d: Mockup in designs\/parser$/);
    expect(show.out[at + 2]).toMatch(/^- test run run:\S+ .*: flaky on arm64: see run 01ABC$/);
    expect(parse<{ notes: unknown[] }>((await vibem(['task', 'show', k, '--json'], { env })).out).notes).toHaveLength(
      2,
    );

    const next = await vibem(['next'], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(next.code, next.err.join('\n')).toBe(0);
    const n = next.out.indexOf('Notes (newest first):');
    expect(n).toBeGreaterThan(0);
    expect(next.out[n + 1]).toContain('Mockup in designs/parser');
    // Another project's run: refused.
    const stranger = runToken(await project('Other Note Proj'));
    expect((await vibem(['task', 'note', k, 'x'], { env: { VIBEM_TOKEN: stranger } })).code).toBe(1);
  });
});

describe('vibem task revert and scoped run edits (VM-886)', () => {
  it("a run undoes its own last write; others' writes are refused; unrelated tasks point at task note", async () => {
    const p = await project('Revert Proj');
    const env = { VIBEM_PROJECT: 'revert-proj' };
    const k = keyOf((await vibem(['task', 'add', 'Fix the lexer', '--mode', 'dev'], { env })).out);
    const other = keyOf((await vibem(['task', 'add', 'Owner wording', '--mode', 'dev'], { env })).out);
    const dev = { ...env, VIBEM_TOKEN: runToken(p) };
    expect((await vibem(['task', 'start', k], { env: dev })).code).toBe(0);
    expect((await vibem(['task', 'set', k, '--acc', 'wrong acceptance'], { env: dev })).code).toBe(0);
    const undo = await vibem(['task', 'revert', k], { env: dev });
    expect(undo.code, undo.err.join('\n')).toBe(0);
    expect(undo.out[0]).toMatch(new RegExp(`^reverted your last write on ${k} → now v\\d+$`));
    expect(m.db.repos.tasks.getByKey(k)?.acceptance).toEqual([]);

    expect((await vibem(['task', 'set', k, '--acc', 'again'], { env: dev })).code).toBe(0);
    expect((await vibem(['task', 'set', k, '--acc', 'owner says'], { env })).code).toBe(0);
    const refused = await vibem(['task', 'revert', k], { env: dev });
    expect(refused.code).toBe(1);
    expect(refused.err.join('\n')).toMatch(/changed by owner after your last write/);

    const scoped = await vibem(['task', 'set', other, '--acc', 'mine now'], { env: dev });
    expect(scoped.code).toBe(1);
    expect(scoped.err.join('\n')).toContain(`vibem task note ${other}`);
  });
});

describe('dev review sync (VM-2002)', () => {
  it.each(['research', 'design', 'feature'])('checks the clone plan only for ordinary dev work (%s)', async (type) => {
    const p = await project(`Review ${type}`);
    const task = m.db.repos.tasks.create({ project_id: p.id, title: 'Review task', type } as never);
    const run = m.db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const env = {
      VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret,
      VIBEM_RUN_ID: run.id,
      VIBEM_GIT_PUSH_BRANCH: 'vibem/run-A',
    };
    const started = await vibem(['task', 'start', task.key], { env });
    expect(started.code, started.err.join('\n')).toBe(0);
    const plan = vi.spyOn(reviewSync, 'readPlan').mockResolvedValue(null);
    try {
      const result = await vibem(['task', 'review', task.key], { env });
      expect(result.code, result.err.join('\n')).toBe(0);
      expect(plan).toHaveBeenCalledTimes(type === 'feature' ? 1 : 0);
    } finally {
      plan.mockRestore();
    }
  });
});

describe('design review (VM-218)', () => {
  it('a design run sends its design to review; changes reopen it with the feedback, approve unblocks the page', async () => {
    const p = await project('Design Review Proj');
    const env = { VIBEM_PROJECT: 'design-review-proj' };
    const page = keyOf((await vibem(['task', 'add', 'Usage page', '--mode', 'dev'], { env })).out);
    const add = await vibem(['task', 'add', 'Design the usage page', '--type', 'design', '--for', page], { env });
    expect(add.code, add.err.join('\n')).toBe(0);
    const design = keyOf(add.out);
    const finish = async () => {
      const run = { VIBEM_TOKEN: runToken(p, 'design') };
      expect((await vibem(['task', 'start', design], { env: run })).code).toBe(0);
      expect((await vibem(['handoff', design, 'Filled and empty artboards.'], { env: run })).code).toBe(0);
      expect((await vibem(['task', 'review', design], { env: run })).code).toBe(0);
      return m.db.repos.inbox.list({ project_id: p.id, status: 'open' }).find((i) => i.gate === 'design')!;
    };
    const item = await finish();
    expect(item.title).toBe(`Review the design ${design}: Design the usage page`);

    const changes = await vibem(['inbox', 'answer', item.id, 'changes', '-m', 'Bytes, not GB.'], { env });
    expect(changes.code, changes.err.join('\n')).toBe(0);
    const shown = (await vibem(['task', 'show', design], { env })).out.join('\n');
    expect(shown).toContain('status: ready');
    expect(shown).toContain('Changes requested by owner (design review, round 1):');
    expect(shown).toContain('Bytes, not GB.');

    const again = await finish();
    expect((await vibem(['inbox', 'answer', again.id, 'approve'], { env })).code).toBe(0);
    expect((await vibem(['task', 'show', design], { env })).out.join('\n')).toContain('status: done');
    const next = await vibem(['next'], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(next.code, next.err.join('\n')).toBe(0);
    expect(next.out[0]).toMatch(new RegExp(`^${page} Usage page`));
    expect(next.out).toContain(
      `- ${design} Design the usage page: \`docs/design/proposals/${design}/\` (README and artboards)`,
    );
  });
});

describe('vibem milestone', () => {
  it('add, ls, show, set, check, rm and tasks attached by milestone key', async () => {
    await project('Mile Proj');
    const env = { VIBEM_PROJECT: 'mile-proj' };
    const add = await vibem(['milestone', 'add', 'Core', '--acc', 'API works', '--order', '1'], { env });
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out).toEqual(['created M0  open  0/0 done  Core']);
    await vibem(['milestone', 'add', 'Later', '--key', 'M5'], { env });
    expect((await vibem(['milestone', 'ls'], { env })).out).toEqual([
      'M0  open  0/0 done  Core',
      'M5  open  0/0 done  Later',
    ]);
    const inM0 = await vibem(['task', 'add', 'In M0', '--milestone', 'M0'], { env });
    expect(inM0.out).toHaveLength(1); // a milestone: no hint
    const k = keyOf(inM0.out);
    // No milestone given or inherited (VM-340): a hint; a subtask inherits its parent's (no hint); `none` keeps none.
    const moved = await vibem(['task', 'add', 'Moved'], { env });
    expect(moved.out[1]).toMatch(/^hint: no milestone — pass --milestone <key>/);
    const k2 = keyOf(moved.out);
    const parent = keyOf((await vibem(['task', 'add', 'In M5', '--milestone', 'M5'], { env })).out);
    const sub = await vibem(['task', 'add', 'Sub of M5', '--parent', parent], { env });
    expect(sub.out).toHaveLength(1);
    expect((await vibem(['task', 'show', keyOf(sub.out)])).out).toContain('milestone: M5');
    const bare = await vibem(['task', 'add', 'Bare', '--parent', parent, '--milestone', 'none'], { env });
    expect(bare.out).toHaveLength(1);
    expect((await vibem(['task', 'show', keyOf(bare.out)])).out).not.toContain('milestone: M5');
    expect((await vibem(['task', 'set', k2, '--milestone', 'M0'])).code).toBe(0);
    expect((await vibem(['task', 'show', k2])).out).toContain('milestone: M0'); // bug 204: key, not ULID
    expect((await vibem(['task', 'ls', '--milestone', 'M0'], { env })).out).toHaveLength(2);
    expect((await vibem(['task', 'set', k2, '--milestone', 'none'])).code).toBe(0);
    expect((await vibem(['task', 'ls', '--milestone', 'M0'], { env })).out).toHaveLength(1);
    expect((await vibem(['task', 'add', 'x', '--milestone', 'first'], { env })).code).toBe(2);
    expect((await vibem(['task', 'add', 'x', '--milestone', 'M9'], { env })).code).toBe(1);
    await vibem(['task', 'done', k]);

    const show = await vibem(['milestone', 'show', 'M0'], { env });
    expect(show.out).toContain('progress: 1 done, 0 open, 0 cancelled (1 total)');
    expect(show.out).toContain('acceptance: - API works');
    expect(
      (await vibem(['milestone', 'set', 'M0', '--title', 'Core API', '--acc', 'a', '--acc', 'b'], { env })).out,
    ).toEqual(['M0  open  1/1 done  Core API']);
    expect((await vibem(['milestone', 'set', 'M0', '--title', 'X', '--if-version', '1'], { env })).code).toBe(1);
    expect((await vibem(['milestone', 'set', 'M0'], { env })).code).toBe(2);
    const check = await vibem(['milestone', 'check', 'M0', '--passed', '-m', 'all green'], { env });
    expect(check.out).toEqual(['M0  done  1/1 done  Core API  checked']);
    expect((await vibem(['milestone', 'show', 'M0'], { env })).out.find((l) => l.startsWith('checked: '))).toMatch(
      /by owner {2}all green$/,
    );
    expect((await vibem(['milestone', 'check', 'M0', '--failed', '--json'], { env })).out.join('\n')).toMatch(
      /"checked": null/,
    );
    await vibem(['milestone', 'check', 'M0', '--failed', '-m', 'b is broken'], { env });
    expect((await vibem(['milestone', 'ls'], { env })).out[0]).toBe('M0  open  1/1 done  Core API  check failed');
    expect((await vibem(['milestone', 'show', 'M0'], { env })).out.find((l) => l.startsWith('check failed: '))).toMatch(
      /by owner {2}b is broken$/,
    );
    expect((await vibem(['milestone', 'check', 'M0'], { env })).code).toBe(2);
    expect((await vibem(['milestone', 'check', 'M0', '--passed', '--failed'], { env })).code).toBe(2);
    expect((await vibem(['milestone', 'ls', '--filter', 'key=M5', '--json'], { env })).out.join('\n')).toContain(
      '"Later"',
    );
    expect((await vibem(['milestone', 'rm', 'M5'], { env })).out).toEqual(['deleted M5']);
    expect((await vibem(['milestone', 'ls'], { env })).out).toHaveLength(1);
  });
});

describe('vibem request', () => {
  it('creates a request in another project and puts the calling task into waiting', async () => {
    const app = await project('Req App');
    const lib = await project('Req Lib');
    const env = { VIBEM_PROJECT: 'req-app' };
    const k = keyOf((await vibem(['task', 'add', 'Needs lib'], { env })).out);
    const dev = runToken(app);
    const res = await vibem(
      ['request', 'req-lib', 'Export the parser', '-d', 'We need it', '--acc', 'exported', '-p', '1', '--task', k],
      { env: { ...env, VIBEM_TOKEN: dev } },
    );
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out).toEqual([
      expect.stringMatching(
        new RegExp(
          `^requested ${lib.key_prefix}-1 in req-lib {2}${lib.key_prefix}-1 {2}ready {2}P1 {2}request {2}Export`,
        ),
      ),
      `${k} now waits on ${lib.key_prefix}-1`,
    ]);
    expect((await vibem(['task', 'ls', '--status', 'waiting'], { env })).out[0]).toMatch(/waiting on /);
    expect((await vibem(['task', 'show', k])).out).toContain(`waiting on: ${lib.key_prefix}-1`); // bug 204
    const to = await vibem(['request', 'Second ask', '--to', 'req-lib', '--json'], { env });
    expect(to.code, to.err.join('\n')).toBe(0);
    const body = parse<{ request: Task; waiting: Task | null }>(to.out);
    expect(body.request.title).toBe('Second ask');
    expect(body.waiting).toBeNull();
    expect((await vibem(['request', 'only-title'], { env })).code).toBe(2);
    expect((await vibem(['request', '--to', 'req-lib'], { env })).code).toBe(2);
    expect((await vibem(['request', 'a', 'b', '--to', 'req-lib'], { env })).code).toBe(2);
    expect((await vibem(['request', 'req-lib', 'x', '-p', '9'], { env })).code).toBe(2);
    expect((await vibem(['request', 'req-app', 'Self'], { env })).code).toBe(1);
  });
});

describe('vibem history', () => {
  it('history revert confirms a dangerous grant only with --yes (VM-2025)', async () => {
    const p = await project('Config History');
    const config_overrides = { permissions: { dev: { nodes: { host_exec: 'allow' } } } };
    const v = m.db.repos.projects.update(p.id, { config_overrides })!.version;
    m.db.repos.projects.update(p.id, { config_overrides: {} });
    const args = ['history', 'revert', 'project', p.slug, String(v)];
    expect((await vibem(args)).code).toBe(1);
    expect(m.db.repos.projects.get(p.id)?.config_overrides).toEqual({});
    const result = await vibem([...args, '--yes']);
    expect(result.code, result.err.join('\n')).toBe(0);
    expect(m.db.repos.projects.get(p.id)?.config_overrides).toEqual(config_overrides);
  });

  it('lists versions, diffs, reverts (with If-Match) and undoes an actor', async () => {
    const p = await project('Hist Proj');
    const env = { VIBEM_PROJECT: 'hist-proj' };
    const k = keyOf((await vibem(['task', 'add', 'Original', '--priority', '2'], { env })).out);
    await vibem(['task', 'set', k, '--title', 'Renamed']);
    const ls = await vibem(['history', 'task', k]);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out.map((l) => l.split('  ').slice(0, 3).join(' '))).toEqual(['v2 update owner', 'v1 create owner']);
    expect((await vibem(['history', 'task', k, '-n', '1'])).out).toHaveLength(1);
    expect((await vibem(['history', 'task', k, '--filter', 'op=create'])).out).toHaveLength(1);
    expect((await vibem(['history', 'diff', 'task', k, '1', '2'])).out).toEqual(['title: "Original" → "Renamed"']);
    expect((await vibem(['history', 'diff', 'task', k, '2', '2'])).out).toEqual(['no changes between v2 and v2']);
    expect((await vibem(['history', 'revert', 'task', k, '1', '--if-version', '1'])).code).toBe(1);
    const rev = await vibem(['history', 'revert', 'task', k, '1', '--if-version', '2']);
    expect(rev.out).toEqual([`reverted task ${k} to v1 → now v3`]);
    expect((await vibem(['task', 'show', k])).out[0]).toBe(`task: ${k} Original`);

    await vibem(['milestone', 'add', 'Hist M'], { env });
    await vibem(['milestone', 'set', 'M0', '--order', '4'], { env });
    expect((await vibem(['history', 'milestone', 'M0'], { env })).out).toHaveLength(2);
    expect((await vibem(['history', 'project', 'hist-proj', '--json'])).out.join('\n')).toContain(
      '"entity": "project"',
    );

    // Undo a project controller's changes: preview first, then apply.
    const controller = m.tokens.create({ scope: `controller:${p.id}` }).secret;
    const ctl = { ...env, VIBEM_TOKEN: controller };
    const made = keyOf((await vibem(['task', 'add', 'By controller'], { env: ctl })).out);
    await vibem(['task', 'set', k, '--title', 'Controller title'], { env: ctl });
    const actor = `controller:${p.id}`;
    // The test master runs on a fake clock, so absolute times here; relative ones (`1h`) are checked below.
    const since = '2026-01-01T00:00:00Z';
    const preview = await vibem(['history', 'undo', '--actor', actor, '--since', since]);
    expect(preview.code, preview.err.join('\n')).toBe(0);
    // The preview names its plan and the absolute start, ready to run (VM-2908).
    const command = preview.out.at(-1)!;
    expect(command).toMatch(
      /^vibem history undo --actor controller:\S+ --since 2026-01-01T00:00:00\.000Z --plan \d+\.[0-9a-f]+ --apply$/,
    );
    const applyArgs = command.slice('vibem '.length).split(' ');
    const planArg = applyArgs[applyArgs.indexOf('--plan') + 1]!;
    expect(preview.out).toContain(`plan ${planArg}  since 2026-01-01T00:00:00.000Z`);
    expect(preview.out.some((l) => l.startsWith('delete  task  '))).toBe(true);
    // Rows name what they change (VM-2074).
    expect(preview.out.some((l) => l.startsWith('delete  task  ') && l.endsWith(' · By controller'))).toBe(true);
    expect(preview.out).toContainEqual(
      expect.stringMatching(new RegExp(`^revert {2}task {2}\\S+ {2}${k} · Controller title {2}to v3$`)),
    );
    expect((await vibem(['task', 'show', made])).code).toBe(0);
    // An entity of the plan changed since: nothing is undone, preview again.
    await vibem(['task', 'set', k, '--title', 'Controller title 2'], { env: ctl });
    const stale = await vibem(applyArgs);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/nothing was undone: preview again/);
    expect((await vibem(['task', 'show', made])).code).toBe(0);
    expect((await vibem(['task', 'show', k])).out[0]).toBe(`task: ${k} Controller title 2`);
    // What the actor does after the preview stays.
    const again = parse<HistoryUndoResult & { since: string }>(
      (await vibem(['history', 'undo', '--actor', actor, '--since', since, '--json'])).out,
    );
    expect(again.since).toBe('2026-01-01T00:00:00.000Z');
    const later = keyOf((await vibem(['task', 'add', 'After the preview'], { env: ctl })).out);
    const applied = await vibem([
      ...['history', 'undo', '--actor', actor, '--since', again.since, '--plan', again.plan, '--apply', '--json'],
    ]);
    const result = parse<HistoryUndoResult>(applied.out);
    expect((await vibem(['task', 'show', later])).code).toBe(0);
    expect(result.dry_run).toBe(false);
    expect(result.items.every((i) => i.applied)).toBe(true);
    expect((await vibem(['task', 'show', made])).code).toBe(1);
    expect((await vibem(['task', 'show', k])).out[0]).toBe(`task: ${k} Original`);
    expect((await vibem(['history', 'undo', '--actor', 'nobody', '--since', '1h'])).out).toEqual([
      'nothing to undo for nobody',
    ]);

    expect((await vibem(['history'])).code).toBe(2);
    expect((await vibem(['history', 'run', 'x'])).code).toBe(2);
    expect((await vibem(['history', 'diff', 'task', k, '1', 'two'])).code).toBe(2);
    expect((await vibem(['history', 'undo', '--since', '1h'])).code).toBe(2);
    expect((await vibem(['history', 'undo', '--actor', 'owner'])).code).toBe(2);
    const undoOwner = ['history', 'undo', '--actor', 'owner', '--since', '1h'];
    expect((await vibem([...undoOwner, '--plan', planArg])).code).toBe(2);
    expect((await vibem([...undoOwner, '--plan', 'x', '--apply'])).code).toBe(2);
    expect((await vibem(['history', 'undo', '--actor', 'owner', '--since', 'yesterday'])).code).toBe(2);
  });
});

describe('the mode that takes a task type (VM-1617)', () => {
  it('task add/set --type say which mode takes it; a research task asking for code gets a hint, no block', async () => {
    await project('Route Proj');
    const env = { VIBEM_PROJECT: 'route-proj' };
    const audit = await vibem(
      ['task', 'add', 'Audit and remove leftovers', '--type', 'research', '--milestone', 'none'],
      {
        env,
      },
    );
    expect(audit.code, audit.err.join('\n')).toBe(0);
    expect(audit.out.slice(1)).toEqual([
      'mode: research → dev run (research rules): writes only docs/proposals/**, docs/research/**',
      expect.stringMatching(/^hint: a research task goes to a dev run of research work, .* files them as dev tasks/),
    ]);
    const k = keyOf(audit.out);
    const set = await vibem(['task', 'set', k, '--type', 'chore'], { env });
    expect(set.code, set.err.join('\n')).toBe(0);
    expect(set.out.slice(1)).toEqual(['mode: chore → dev run']);
    // Without --type nothing more is said; a research question without code wording gets no hint.
    expect((await vibem(['task', 'add', 'Plain', '--milestone', 'none'], { env })).out).toHaveLength(1);
    const question = await vibem(['task', 'add', 'Compare two caches', '--type', 'research', '--milestone', 'none'], {
      env,
    });
    expect(question.out.slice(1)).toEqual([
      'mode: research → dev run (research rules): writes only docs/proposals/**, docs/research/**',
    ]);
  });
});

describe('vibem task pre-gate (VM-1704)', () => {
  it('a test run reports a failed gate with its failures; the run’s review tasks go back', async () => {
    const p = await project('Gate Proj');
    const t = m.db.repos.tasks.create({ project_id: p.id, title: 'Settings change' } as never);
    const run = m.db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [t.id],
    } as never);
    m.db.repos.runs.update(run.id, { status: 'succeeded' } as never);
    const hold = m.db.repos.tasks.create({
      project_id: p.id,
      title: `Pre-merge gate before merging run ${run.id}`,
      type: 'merge',
      status: 'backlog',
      untrusted: true,
      labels: ['merge', 'pre-gate'],
    } as never);
    m.db.repos.tasks.update(t.id, { status: 'review', depends_on: [hold.id] });
    const env = { VIBEM_TOKEN: runToken(p, 'test') };
    expect((await vibem(['task', 'pre-gate', hold.key, 'maybe'], { env })).code).toBe(2);
    expect((await vibem(['task', 'pre-gate', hold.key, 'failed', '--passed', '3'], { env })).code).toBe(2);
    const res = await vibem(
      [
        'task',
        'pre-gate',
        hold.key,
        'failed',
        '--failure',
        `e2e/a.spec.ts › rows :: ${t.key} :: expected 1 row`,
        '--failure',
        'b.test.ts › renders :: Error: boom',
        '--passed',
        '3',
        '--failed',
        '2',
      ],
      { env },
    );
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out[0]).toMatch(/^pre-merge gate failed: .* {2}cancelled {2}/);
    expect(res.out).toContain(`  sent back: ${t.key}`);
    const back = m.db.repos.tasks.get(t.id)!;
    expect(back.status).toBe('ready');
    expect(back.handoff).toContain('pre-merge gate of run');
    expect(back.handoff).toContain('Failures of this task:\n- e2e/a.spec.ts › rows: expected 1 row');
    expect(back.handoff).toContain('Other failures:\n- b.test.ts › renders: Error: boom');
  });
});

describe('vibem task pre-gate --and (VM-1707)', () => {
  it('one batch passed for two holds: one report each, both settled, the note names the batch', async () => {
    const p = await project('Batch Gate');
    const holds = [0, 1].map(() => {
      const run = m.db.repos.runs.create({
        project_id: p.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
      } as never);
      m.db.repos.runs.update(run.id, { status: 'succeeded' } as never);
      return m.db.repos.tasks.create({
        project_id: p.id,
        title: `Pre-merge gate before merging run ${run.id}`,
        type: 'merge',
        status: 'backlog',
        untrusted: true,
        labels: ['merge', 'pre-gate'],
      } as never);
    });
    const env = { VIBEM_TOKEN: runToken(p, 'test') };
    const res = await vibem(['task', 'pre-gate', holds[0]!.key, 'passed', '--and', holds[1]!.key], { env });
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out.filter((l) => l.startsWith('pre-merge gate passed: '))).toHaveLength(2);
    for (const h of holds) expect(m.db.repos.tasks.get(h.id)!.status).toBe('done');
    const reports = m.db.repos.events.list({ type: 'run.pre_gate', project_id: p.id });
    expect(reports.map((e) => e.data?.hold).sort()).toEqual(holds.map((h) => h.key).sort());
  });
});

describe('vibem task set --append-description / --append-acc (VM-1769)', () => {
  it('adds to the stored text without reading it first; refuses mixing with -d/--acc and an empty text', async () => {
    const p = await project('Append Proj');
    const env = { VIBEM_PROJECT: p.slug };
    const key = keyOf((await vibem(['task', 'add', 'Append me', '-d', 'First part.\n', '--acc', 'one'], { env })).out);
    const a = await vibem(['task', 'set', key, '--append-description', 'Second part.']);
    expect(a.code, a.err.join('\n')).toBe(0);
    const b = await vibem(
      ['task', 'set', key, '--append-description', '@notes.md', '--append-acc', 'two', '--append-acc', 'three'],
      {
        files: { 'notes.md': 'From a file.\n' },
      },
    );
    expect(b.code, b.err.join('\n')).toBe(0);
    const t = parse<Task>((await vibem(['task', 'show', key, '--json'])).out);
    expect(t.description).toBe('First part.\n\nSecond part.\n\nFrom a file.');
    expect(t.acceptance).toEqual(['one', 'two', 'three']);
    // A run appends to its own task the same way (stdin works too).
    const token = runToken(p);
    const own = keyOf((await vibem(['task', 'add', 'Run task'], { env: { ...env, VIBEM_TOKEN: token } })).out);
    const r = await vibem(['task', 'set', own, '--append-description', '-'], {
      env: { VIBEM_TOKEN: token },
      stdin: 'found on the way',
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(parse<Task>((await vibem(['task', 'show', own, '--json'])).out).description).toBe('found on the way');

    expect((await vibem(['task', 'set', key, '-d', 'x', '--append-description', 'y'])).code).toBe(2);
    expect((await vibem(['task', 'set', key, '--acc', 'x', '--append-acc', 'y'])).code).toBe(2);
    expect((await vibem(['task', 'set', key, '--append-description', '  '])).code).toBe(2);
    // The API refuses both at once too.
    const both = await m.app.inject({
      method: 'PATCH',
      url: `/api/v1/tasks/${key}`,
      headers: { authorization: `Bearer ${m.owner}` },
      payload: { description: 'x', append_description: 'y' },
    });
    expect(both.statusCode).toBe(400);
  });
});

describe('vibem task start: a task another run holds (VM-1772, VM-1893)', () => {
  it('exits 4 naming the run that holds it and says to take another task', async () => {
    const p = await project('Taken Proj');
    const env = { VIBEM_PROJECT: 'taken-proj' };
    const key = keyOf((await vibem(['task', 'add', 'One fix'], { env })).out);
    const task = m.db.repos.tasks.list(p.id).find((t) => t.key === key)!;
    m.db.repos.tasks.update(task.id, { status: 'ready' } as never);
    const first = await vibem(['task', 'start', key], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(first.code, first.err.join('\n')).toBe(0);
    const holder = m.db.repos.runs.list({ project_id: p.id }).find((r) => r.task_ids.length > 0)!;
    const lost = await vibem(['task', 'start', key], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(lost.code).toBe(4);
    // VM-1895: the first line names the holder and says what to do.
    expect(lost.err[0]).toBe(`${key} is held by run ${holder.id} (dev): take another task`);
    expect(lost.err[1]).toContain(`error: taken_by_run: ${key} is taken by dev run ${holder.id}`);
    expect(lost.err.join('\n')).toContain('take another with `vibem next --start`');
  });
});

describe('vibem next --start: the atomic take (VM-1895)', () => {
  it('starts the next task for the run in one call; a second run gets another task, then none', async () => {
    const p = await project('Take Proj');
    const env = { VIBEM_PROJECT: 'take-proj' };
    const keys: string[] = [];
    for (const title of ['First take', 'Second take']) {
      const key = keyOf((await vibem(['task', 'add', title], { env })).out);
      const task = m.db.repos.tasks.list(p.id).find((t) => t.key === key)!;
      m.db.repos.tasks.update(task.id, { status: 'ready' } as never);
      keys.push(key);
    }
    const a = await vibem(['next', '--start', '--json'], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(a.code, a.err.join('\n')).toBe(0);
    const took = parse<{ task: Task; started: boolean }>(a.out);
    expect(took.started).toBe(true);
    expect(took.task.status).toBe('in_progress');
    const b = await vibem(['next', '--start'], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(b.code, b.err.join('\n')).toBe(0);
    const other = keys.find((k) => k !== took.task.key)!;
    expect(b.out.join('\n')).toContain(other);
    expect(b.out.join('\n')).toContain('started: in_progress, yours');
    const c = await vibem(['next', '--start'], { env: { ...env, VIBEM_TOKEN: runToken(p) } });
    expect(c.code, c.err.join('\n')).toBe(0);
    expect(c.out.join('\n')).not.toContain(took.task.key);
    expect(c.out.join('\n')).not.toContain(other);
    // Outside a run there is nothing to claim for; --mode is the run's own.
    const owner = await vibem(['next', '--start'], { env });
    expect(owner.code).toBe(1);
    expect(owner.err.join('\n')).toContain('error: forbidden');
    expect((await vibem(['next', '--start', '--mode', 'dev'], { env })).code).toBe(2);
  });
});

describe('vibem task add: a red test already in work (VM-1898)', () => {
  it('lists the similar task in review and files the bug only with --not-duplicate', async () => {
    const p = await project('Red Test Proj');
    const env = { VIBEM_PROJECT: 'red-test-proj' };
    const fix = keyOf(
      (
        await vibem(['task', 'add', 'Fix inbox swipe', '-d', 'screens-inbox.spec.ts times out', '--type', 'bug'], {
          env,
        })
      ).out,
    );
    const t = m.db.repos.tasks.list(p.id).find((x) => x.key === fix)!;
    m.db.repos.tasks.update(t.id, { status: 'review' } as never);
    const run = { ...env, VIBEM_TOKEN: runToken(p) };
    const argv = ['task', 'add', 'Gate red on develop', '-d', 'e2e/screens-inbox.spec.ts fails', '--type', 'bug'];
    const refused = await vibem(argv, { env: run });
    expect(refused.code).toBe(1);
    const err = refused.err.join('\n');
    expect(err).toContain('similar_tasks');
    expect(err).toContain(`${fix} (review; same test file screens-inbox.spec.ts): Fix inbox swipe`);
    expect(err).toContain(`vibem task note ${fix}`);
    expect(err).toContain('--not-duplicate');
    const filed = await vibem([...argv, '--not-duplicate'], { env: run });
    expect(filed.code, filed.err.join('\n')).toBe(0);
    expect(m.db.repos.tasks.list(p.id)).toHaveLength(2);
  });
});
