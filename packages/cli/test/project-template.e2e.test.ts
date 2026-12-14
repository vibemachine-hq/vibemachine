// `vibem template ls|show|save|rm` and `vibem project new --template` (SPEC §17.14, task VM-777).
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

async function vibem(argv: string[], io: FakeIO = fakeIO()) {
  Object.assign(io, { env: { ...io.env, VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  io.stdout.length = 0;
  io.stderr.length = 0;
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem template (VM-777)', () => {
  it('lists, shows, saves from a checkout, creates from it and removes', async () => {
    const ls = await vibem(['template', 'ls']);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out.map((l) => l.split(/\s+/)[0])).toEqual([
      'android',
      'docs-only',
      'generic',
      'node-ts',
      'python-uv',
      'rust',
    ]);
    const show = await vibem(['template', 'show', 'python-uv']);
    expect(show.out[0]).toBe('python-uv — Python (uv) (built-in)');
    expect(show.out.join('\n')).toContain('milestone: Skeleton');

    const py = await vibem(['project', 'new', 'Py Tool', '--template', 'python-uv']);
    expect(py.code, py.err.join('\n')).toBe(0);
    const project = m.db.repos.projects.getBySlug('py-tool')!;
    expect(m.db.repos.milestones.list(project.id).map((x) => x.title)).toEqual(['Skeleton', 'First feature']);

    const io = fakeIO();
    io.files.set('ws/.vibemachine/setup.sh', { content: 'set -e\nuv sync --frozen\n', mode: undefined });
    io.files.set('ws/.vibemachine/rules.md', { content: '# Rules\n', mode: undefined });
    const save = await vibem(['template', 'save', 'py-tool', 'py-house', '--from', 'ws', '-d', 'House style'], io);
    expect(save.code, save.err.join('\n')).toBe(0);
    // The built-in's config is the verification level (VM-1756); its run rules are a prompt (VM-1735).
    expect(save.out[0]).toBe('saved template py-house: 2 files · settings verification · 2 milestones · 1 prompts');
    const json = await vibem(['template', 'show', 'py-house', '--json']);
    expect(JSON.parse(json.out.join('\n')).bundle.files).toEqual([
      { path: '.vibemachine/rules.md', content: '# Rules\n' },
      { path: '.vibemachine/setup.sh', content: 'set -e\nuv sync --frozen\n' },
    ]);
    expect((await vibem(['template', 'save', 'py-tool', 'x', '--from', 'nowhere'])).code).not.toBe(0);

    expect((await vibem(['project', 'new', 'Py Two', '--template', 'py-house'])).code).toBe(0);
    expect((await vibem(['template', 'rm', 'py-house'])).out[0]).toBe('removed template py-house');
    expect((await vibem(['template', 'rm', 'rust'])).code).not.toBe(0);
  });
});
