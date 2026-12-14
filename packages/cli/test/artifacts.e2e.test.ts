// CLI artifact commands (task 155): add (raw upload with mime/kind from the file name), ls, show, get, rm.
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

async function vibem(argv: string[], setup: (io: FakeIO) => void = () => undefined, env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  setup(io);
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

describe('vibem artifact (task 155)', () => {
  it('uploads, lists, shows, downloads and removes artifacts of a run', async () => {
    const project = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const add = await vibem(['artifact', 'add', 'shots/login.png'], (io) => io.bytes.set('shots/login.png', png), {
      VIBEM_RUN_ID: run.id,
    });
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out[0]).toMatch(/^\S{26} {2}screenshot {2}login\.png {2}8 B {2}sha256 [0-9a-f]{16}…$/);
    const id = add.out[0]!.split('  ')[0]!;
    const task = await vibem(['task', 'add', 'Login page', '--project', 'demo']);
    expect(task.code, task.err.join('\n')).toBe(0);
    const report = await vibem(['artifact', 'add', 'junit.xml', '--run', run.id, '--task', 'DEM-1'], (io) =>
      io.bytes.set('junit.xml', new TextEncoder().encode('<testsuite/>')),
    );
    expect(report.out[0]).toContain('test_report  junit.xml  12 B');
    // Linked tasks are shown by key, not ULID (task 255).
    const reportShow = await vibem(['artifact', 'show', report.out[0]!.split('  ')[0]!]);
    expect(reportShow.out).toContain('tasks: DEM-1');

    const ls = await vibem(['artifact', 'ls', '--run', run.id]);
    expect(ls.out.map((l) => l.split('  ').slice(1, 3).join(' '))).toEqual([
      'test_report junit.xml',
      'screenshot login.png',
    ]);
    const show = await vibem(['artifact', 'show', id]);
    expect(show.out).toContain('mime: image/png');

    const get = await vibem(['artifact', 'get', id, '-o', 'out.png']);
    expect(get.out).toEqual(['saved out.png (8 B)']);
    expect([...get.io.bytes.get('out.png')!]).toEqual([...png]);
    // Default target is the name; an existing file needs --force.
    const exists = await vibem(['artifact', 'get', id], (io) => io.bytes.set('login.png', new Uint8Array([1])));
    expect(exists.code).toBe(2);
    expect(exists.err.join('\n')).toMatch(/login.png exists: pass --force/);
    const stdout = await vibem(['artifact', 'get', id, '-o', '-']);
    expect([...stdout.io.stdoutBytes[0]!]).toEqual([...png]);

    expect((await vibem(['artifact', 'add', 'x.png'], (io) => io.bytes.set('x.png', png))).code).toBe(2); // no run
    const bad = await vibem(['artifact', 'add', 'x.png', '--run', '01J00000000000000000000000'], (io) =>
      io.bytes.set('x.png', png),
    );
    expect(bad.code).toBe(1);
    expect(bad.err[0]).toMatch(/not_found/);
    expect((await vibem(['artifact', 'rm', id])).out).toEqual([`removed ${id}`]);
    expect((await vibem(['artifact', 'show', id])).code).toBe(1);
  });

  it('names before/after shots and records a preview link (VM-1777)', async () => {
    const project = m.db.repos.projects.create({ slug: 'shots', name: 'Shots' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const env = { VIBEM_RUN_ID: run.id };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const put = (io: FakeIO) => io.bytes.set('/tmp/Board view.png', png);
    const before = await vibem(
      ['artifact', 'add', '/tmp/Board view.png', '--shot', 'before', '--width', '1280'],
      put,
      env,
    );
    expect(before.code, before.err.join('\n')).toBe(0);
    expect(before.out[0]).toContain('screenshot  ui-before-1280-board-view.png');
    const after = await vibem(
      ['artifact', 'add', '/tmp/Board view.png', '--shot', 'after', '--width', '390', '--screen', 'Task drawer'],
      put,
      env,
    );
    expect(after.out[0]).toContain('ui-after-390-task-drawer.png');
    const noWidth = await vibem(['artifact', 'add', '/tmp/Board view.png', '--shot', 'after'], put, env);
    expect(noWidth.code).toBe(2);
    expect(noWidth.err.join('\n')).toMatch(/--width/);
    const badPhase = await vibem(
      ['artifact', 'add', '/tmp/Board view.png', '--shot', 'later', '--width', '390'],
      put,
      env,
    );
    expect(badPhase.err.join('\n')).toMatch(/--shot must be one of before, after, test/);
    expect((await vibem(['artifact', 'add', '/tmp/Board view.png', '--width', '390'], put, env)).code).toBe(2);

    const preview = await vibem(['artifact', 'preview', 'https://pr-1.preview.example.com/'], () => undefined, env);
    expect(preview.code, preview.err.join('\n')).toBe(0);
    const id = preview.out[0]!.split('  ')[0]!;
    const got = await vibem(['artifact', 'get', id, '-o', '-']);
    expect(new TextDecoder().decode(got.io.stdoutBytes[0]!)).toBe('https://pr-1.preview.example.com/\n');
    expect((await vibem(['artifact', 'show', id])).out).toContain('mime: text/uri-list');
    expect((await vibem(['artifact', 'preview', 'javascript:alert(1)'], () => undefined, env)).code).toBe(2);
  });
});
