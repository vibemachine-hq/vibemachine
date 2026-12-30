// `vibem build` (VM-3139) against a real master: a file and an image, the mark, an installation, and task keys read
// from a real git history.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { keysIn } from '../src/commands/builds.js';
import { main } from '../src/index.js';
import { fakeIO, type FakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let dir: string;
beforeAll(async () => {
  m = await startTestMaster();
  dir = mkdtempSync(join(tmpdir(), 'vibem-build-cli-'));
});
afterAll(async () => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  await m.close();
});

const git = (...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    encoding: 'utf8',
  }).trim();

it('finds whole task keys of the project only', () => {
  expect(keysIn('feat: a (DEM-1, DEM-12)\nXDEM-3 DEM-4-x DEM-0 DEM-1', 'DEM')).toEqual(['DEM-1', 'DEM-12']);
});

it('records, lists, recommends, installs and removes builds', async () => {
  const project = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const run = m.db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Login page' });
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  const vibem = async (argv: string[], setup: (io: FakeIO) => void = () => undefined) => {
    const io = fakeIO({
      env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'demo', VIBEM_RUN_ID: run.id },
    });
    setup(io);
    const code = await main(argv, io);
    return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
  };
  const ok = async (...args: Parameters<typeof vibem>) => {
    const r = await vibem(...args);
    expect(r.code, r.err).toBe(0);
    return r.out;
  };

  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  await ok(['build', 'add', 'out/app.zip', '--package', 'app', '--build-version', '1.0', '--commit', 'HEAD'], (io) =>
    io.bytes.set('out/app.zip', new Uint8Array([1, 2, 3])),
  );
  // A key that is no task (DEM-999) is left out instead of failing the build.
  git('commit', '-q', '--allow-empty', '-m', `feat: login (${task.key}, ${task.key.split('-')[0]}-999)`);
  const second = await ok([
    ...['build', 'add', '--package', 'app', '--image', 'registry.example.com/app:2', '--commit', 'HEAD'],
    ...['--digest', `sha256:${'a'.repeat(64)}`, '--recommend'],
  ]);
  expect(second).toContain(`commit: ${git('rev-parse', 'HEAD')}`);
  expect(second).toContain(`${task.key}  Login page`);
  expect(second).not.toContain('-999');

  const ls = (await ok(['build', 'ls'])).split('\n');
  expect(ls).toHaveLength(2);
  expect(ls[0]).toMatch(/^app@2 {2}test {2}recommended {2}/);
  expect(ls[1]).toMatch(/^app@1 \(1\.0\) {2}test {2}superseded by 2 {2}.*app\.zip \(3 B\)/);
  expect((await ok(['build', 'ls', '--recommended'])).split('\n')).toHaveLength(1);

  expect(await ok(['build', 'recommend', 'app@1', '--tests', 'passed'])).toBe(
    'app@1 (1.0) is the recommended build of test',
  );
  expect(await ok(['build', 'installed', 'app@1', '--on', 'server:web-1', '--note', 'by hand'])).toBe(
    'app@1 (1.0) is installed on server web-1',
  );
  expect(await ok(['build', 'show', 'app@1'])).toMatch(/server:web-1 .*by hand/);
  expect(await ok(['build', 'rm', 'app@2'])).toBe('removed the record of app@2');

  expect((await vibem(['build', 'installed', 'app@1', '--on', 'web-1'])).code).toBe(2);
  expect((await vibem(['build', 'add', '--package', 'app'])).code).toBe(2);
  expect((await vibem(['build', 'show', 'app@9'])).code).toBe(2);
});

it('refuses a run of another project before it uploads the file', async () => {
  const run = (slug: string) => {
    const project = m.db.repos.projects.create({ slug, name: slug });
    return m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
  };
  run('here');
  const other = run('there');
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  io.bytes.set('x.zip', new Uint8Array([1]));
  expect(await main(['build', 'add', 'x.zip', '-p', 'here', '--package', 'p', '--run', other.id], io)).toBe(2);
  const err = io.stderr.join('\n');
  expect(err).toContain(`run ${other.id} belongs to another project, not to here`);
  expect(err).not.toContain('--artifact');
  expect(m.db.repos.artifacts.list({ project_id: other.project_id })).toEqual([]);
});
