// CLI e2e (task VM-854): repeated/comma list flags, --open, the pagination hint, -m with any task edit, config get
// without a project and artifact add -p — against a real test master.
import type { Project } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO, type FakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string> = {}, setup?: (io: FakeIO) => void) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  setup?.(io);
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}
const parse = <T>(out: string[]) => JSON.parse(out.join('\n')) as T;

async function project(name: string): Promise<Project> {
  const res = await vibem(['project', 'new', name, '--json']);
  expect(res.code, res.err.join('\n')).toBe(0);
  return parse<Project>(res.out);
}

/** Tasks in the given statuses (created ready, then moved by the repo). */
async function tasks(p: Project, statuses: string[]): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const status of statuses) {
    // Repeated statuses repeat the title: confirmed past the duplicate check (VM-1021).
    const res = await vibem(['task', 'add', `Task ${status}`, '-p', p.slug, '--json', '--allow-duplicate']);
    expect(res.code, res.err.join('\n')).toBe(0);
    const t = parse<{ id: string; key: string }>(res.out);
    m.db.repos.tasks.update(t.id, { status } as never);
    keys.set(status, t.key);
  }
  return keys;
}
const statusesOf = (out: string[]) => out.map((l) => l.split('  ')[1]).sort();

describe('list flags take several values (task VM-854)', () => {
  it('task ls: repeated and comma --status, --open; a repeated single-value flag fails loudly', async () => {
    const p = await project('Multi Status');
    await tasks(p, ['ready', 'backlog', 'done', 'cancelled', 'review']);
    for (const argv of [
      ['--status', 'ready', '--status', 'backlog'],
      ['--status', 'ready,backlog'],
      ['--status', 'ready, backlog', '--status', 'ready'],
    ]) {
      const res = await vibem(['task', 'ls', '-p', p.slug, ...argv]);
      expect(res.code, res.err.join('\n')).toBe(0);
      expect(statusesOf(res.out), argv.join(' ')).toEqual(['backlog', 'ready']);
    }
    const one = await vibem(['task', 'ls', '-p', p.slug, '--status', 'review']);
    expect(statusesOf(one.out)).toEqual(['review']);
    const open = await vibem(['task', 'ls', '-p', p.slug, '--open']);
    expect(open.code, open.err.join('\n')).toBe(0);
    expect(statusesOf(open.out)).toEqual(['backlog', 'ready', 'review']);
    // --open with --status, or a status filtered twice: an error, never one silently winning.
    expect((await vibem(['task', 'ls', '-p', p.slug, '--open', '--status', 'ready'])).code).toBe(2);
    const twice = await vibem(['task', 'ls', '-p', p.slug, '--status', 'a,b', '--filter', 'status=ready']);
    expect(twice.code).toBe(2);
    expect(twice.err.join('\n')).toMatch(/status is filtered twice/);
    // One value is the same conflict (VM-912: it was ANDed into a silent empty list).
    const once = await vibem(['task', 'ls', '-p', p.slug, '--status', 'ready', '--filter', 'status=done']);
    expect(once.code).toBe(2);
    expect(once.err.join('\n')).toMatch(/status is filtered twice/);
    // --filter on another field still combines with a flag.
    const other = await vibem(['task', 'ls', '-p', p.slug, '--status', 'ready', '--filter', 'priority=2']);
    expect(other.code, other.err.join('\n')).toBe(0);
    // A typo in a multi-value list is the server's 400 naming the values.
    const typo = await vibem(['task', 'ls', '-p', p.slug, '--status', 'ready,redy']);
    expect(typo.code).not.toBe(0);
    expect(typo.err.join('\n')).toMatch(/expected one of/);
    // Single-value flags given twice (different values) fail; the same value twice is harmless.
    const dup = await vibem(['task', 'ls', '-p', p.slug, '--label', 'a', '--label', 'b']);
    expect(dup.code).toBe(2);
    expect(dup.err.join('\n')).toMatch(/--label given twice \(a, b\)/);
    expect((await vibem(['task', 'ls', '-p', p.slug, '--label', 'a', '--label', 'a'])).code).toBe(0);
    const projectTwice = await vibem(['task', 'ls', '-p', p.slug, '--project', 'other']);
    expect(projectTwice.code).toBe(2);
    expect(projectTwice.err.join('\n')).toMatch(/--project given twice/);
  });

  it('run, inbox, job and memory lists take repeated or comma values', async () => {
    const p = await project('Multi Lists');
    for (const status of ['running', 'failed', 'succeeded'] as const) {
      m.db.repos.runs.create({
        project_id: p.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status,
      } as never);
    }
    const runs = await vibem(['run', 'ls', '-p', p.slug, '--status', 'failed', '--status', 'succeeded', '--json']);
    expect(runs.code, runs.err.join('\n')).toBe(0);
    expect(
      parse<{ items: { status: string }[] }>(runs.out)
        .items.map((r) => r.status)
        .sort(),
    ).toEqual(['failed', 'succeeded']);

    const a = m.db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Open one' });
    const b = m.db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Answered one' });
    m.db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Resolved one' });
    m.db.repos.inbox.update(b.id, {
      status: 'answered',
      answer: { text: 'yes', by: 'owner', at: '2026-12-06T00:00:00.000Z' },
    } as never);
    const resolved = m.db.repos.inbox.list({ project_id: p.id }).find((i) => i.title === 'Resolved one')!;
    m.db.repos.inbox.update(resolved.id, { status: 'resolved' } as never);
    const inbox = await vibem(['inbox', 'ls', '-p', p.slug, '-s', 'open,answered', '--json']);
    expect(inbox.code, inbox.err.join('\n')).toBe(0);
    expect(
      parse<{ items: { id: string }[] }>(inbox.out)
        .items.map((i) => i.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());

    const jobs = ['queued', 'failed', 'succeeded'].map((status) => {
      const j = m.db.repos.jobs.create({ kind: 'gc', scope: 'project', project_id: p.id, created_by: 'owner' });
      m.db.repos.jobs.update(j.id, { status } as never);
      return j.id;
    });
    const jl = await vibem(['job', 'ls', '-p', p.slug, '--status', 'queued', '--status', 'failed', '--json']);
    expect(jl.code, jl.err.join('\n')).toBe(0);
    expect(
      parse<{ items: { id: string }[] }>(jl.out)
        .items.map((j) => j.id)
        .sort(),
    ).toEqual([jobs[0], jobs[1]].sort());

    for (const kind of ['decision', 'fact', 'note'] as const) {
      m.db.repos.memory.create({ project_id: p.id, kind, title: `A ${kind}`, source: 'owner' });
    }
    const mem = await vibem(['memory', 'search', '-p', p.slug, '-k', 'decision,note', '--json']);
    expect(mem.code, mem.err.join('\n')).toBe(0);
    expect(
      parse<{ items: { kind: string }[] }>(mem.out)
        .items.map((x) => x.kind)
        .sort(),
    ).toEqual(['decision', 'note']);
  });
});

describe('pagination is visible to scripts (task VM-854)', () => {
  it('prints the page on stdout and the more hint with "use --all" on stderr; --all prints every page', async () => {
    const p = await project('Paged');
    await tasks(p, ['ready', 'ready', 'ready']);
    const page = await vibem(['task', 'ls', '-p', p.slug, '-n', '2']);
    expect(page.code).toBe(0);
    expect(page.out).toHaveLength(2);
    expect(page.out.join('\n')).not.toMatch(/more/);
    expect(page.err).toHaveLength(1);
    expect(page.err[0]).toMatch(/^more: --cursor \S+ {2}\(only 2 items shown, more exist: use --all for every page\)$/);
    const all = await vibem(['task', 'ls', '-p', p.slug, '-n', '2', '--all']);
    expect(all.out).toHaveLength(3);
    expect(all.err).toEqual([]);
  });
});

describe('task set -m with any edit (task VM-854)', () => {
  it('records the note in the task history; -m alone still needs a change', async () => {
    const p = await project('Set Note');
    const key = (await tasks(p, ['ready'])).get('ready')!;
    const res = await vibem(['task', 'set', key, '--acc', 'it works', '-m', 'the owner narrowed it']);
    expect(res.code, res.err.join('\n')).toBe(0);
    // The version in the task history links the event that carries the note (the task page and Activity show it).
    const act = await vibem(['activity', '-p', p.slug, '-t', 'task']);
    expect(act.code, act.err.join('\n')).toBe(0);
    expect(act.out.join('\n')).toContain(`${key} updated (acceptance): the owner narrowed it`);
    const t = m.db.repos.tasks.list(p.id).find((x) => x.key === key)!;
    const newest = m.db.repos.history!.list('task', t.id)[0] as { event_seq: number | null } | undefined;
    const ev = m.db.repos.events.list({ order: 'asc' }).find((e) => e.seq === newest?.event_seq);
    expect(ev?.summary).toBe(`${key} updated (acceptance): the owner narrowed it`);
    const alone = await vibem(['task', 'set', key, '-m', 'only a note here']);
    expect(alone.code).toBe(2);
    expect(alone.err.join('\n')).toMatch(/-m needs a change/);
    expect((await vibem(['task', 'set', key, '--status', 'review'])).err.join('\n')).toMatch(/needs a reason/);
  });
});

describe('config get without a project (task VM-854)', () => {
  it('reads the global layer for the global controller; writes name --global', async () => {
    const gc = m.tokens.create({ scope: 'controller:global' }).secret;
    const get = await vibem(['config', 'get', '--json'], { VIBEM_TOKEN: gc });
    expect(get.code, get.err.join('\n')).toBe(0);
    expect(parse<{ layer: string }>(get.out).layer).toBe('global');
    expect(get.err.join('\n')).toMatch(/no project given: the global layer/);
    const set = await vibem(['config', 'set', 'limits.max_concurrent_runs', '2'], { VIBEM_TOKEN: gc });
    expect(set.code).toBe(2);
    expect(set.err.join('\n')).toMatch(/--global/);
  });
});

describe('artifact add -p (task VM-854)', () => {
  it("attaches the file to a task of another project than the run's; without -p it points to task attach", async () => {
    const home = await project('Run Home');
    const other = await project('Other Home');
    const key = (await tasks(other, ['ready'])).get('ready')!;
    const run = m.db.repos.runs.create({
      project_id: home.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const put = (io: FakeIO) => io.bytes.set('shot.png', png);
    const bare = await vibem(['artifact', 'add', 'shot.png', '--task', key], { VIBEM_RUN_ID: run.id }, put);
    expect(bare.code).not.toBe(0);
    expect(bare.err.join('\n')).toContain(
      `hint: the task is in another project: vibem task attach ${key} shot.png -p ${other.slug}`,
    );
    // The master says where the task is and how its file gets there (VM-866: API and MCP callers too).
    expect(bare.err.join('\n')).toContain(
      `task ${key} is not in the run's project (${home.slug}) but in ${other.slug}: artifacts belong to their run's ` +
        `project; attach the file to the task instead (POST /tasks/${key}/attachments, vibem task attach ${key} ` +
        `<file> -p ${other.slug})`,
    );
    // A task that does not exist anywhere stays a plain 'not found'.
    const missing = await vibem(['artifact', 'add', 'shot.png', '--task', 'NOPE-1'], { VIBEM_RUN_ID: run.id }, put);
    expect(missing.err.join('\n')).toContain("task NOPE-1 not found in the run's project");
    expect(missing.err.join('\n')).not.toContain('hint:'); // VM-919: no 'another project' hint for a missing key
    const res = await vibem(
      ['artifact', 'add', 'shot.png', '--task', key, '-p', other.slug],
      { VIBEM_RUN_ID: run.id },
      put,
    );
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out[0]).toMatch(/attached to the task instead/);
    const ls = await vibem(['artifact', 'ls', '--task', key]);
    expect(ls.out.join('\n') + ls.err.join('\n')).toContain('shot.png');
  });

  it('from the global controller: its run is in the internal project, --task of another project with -p attaches the file (VM-894)', async () => {
    const other = await project('Global Target');
    const key = (await tasks(other, ['ready'])).get('ready')!;
    const internal = m.db.repos.projects.create({
      slug: 'vibem-internal-894',
      name: 'Internal',
      internal: true,
    } as never);
    const run = m.db.repos.runs.create({
      project_id: internal.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const gc = m.tokens.create({ scope: 'controller:global', name: 'global controller' }).secret;
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const put = (io: FakeIO) => io.bytes.set('gc.png', png);
    const env = { VIBEM_RUN_ID: run.id, VIBEM_TOKEN: gc };
    // Without -p: refused with the working alternative.
    const bare = await vibem(['artifact', 'add', 'gc.png', '--task', key], env, put);
    expect(bare.code).not.toBe(0);
    expect(bare.err.join('\n')).toContain(
      `hint: the task is in another project: vibem task attach ${key} gc.png -p ${other.slug}`,
    );
    // With -p: attached to the task.
    const res = await vibem(['artifact', 'add', 'gc.png', '--task', key, '-p', other.slug], env, put);
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out[0]).toMatch(/attached to the task instead/);
    const shown = await vibem(['artifact', 'ls', '--task', key], { VIBEM_TOKEN: gc });
    expect(shown.out.join('\n') + shown.err.join('\n')).toContain('gc.png');
  });
});
