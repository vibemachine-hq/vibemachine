// `vibem project export|import` (SPEC §17.16, task VM-23): export from one master to a gzip file, import into a fresh
// master; counts match and secret values stay out of the file.
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { parseRemotes, readArchive } from '../src/commands/project-archive.js';
import { fakeIO, type FakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let a: TestMaster;
let b: TestMaster;
beforeAll(async () => {
  // The built-in git (VM-1519: only its repos are provisioned anew on import).
  a = await startTestMaster({ providers: true });
  b = await startTestMaster({ providers: true });
});
afterAll(async () => {
  await a.close();
  await b.close();
});

async function vibem(m: TestMaster, argv: string[], io: FakeIO = fakeIO()) {
  Object.assign(io, { env: { ...io.env, VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  io.stdout.length = 0;
  io.stderr.length = 0;
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

describe('vibem project export / import (VM-23)', () => {
  it('moves a project between masters through a .gz archive', async () => {
    const io = fakeIO();
    expect((await vibem(a, ['project', 'new', 'Archive Demo'], io)).code).toBe(0);
    const secretValue = 'zz-archive-secret-value-4471';
    io.files.set('token.txt', { content: secretValue, mode: undefined });
    const set = await vibem(
      a,
      ['secret', 'set', 'DEMO_TOKEN', '--file', 'token.txt', '--projects', 'archive-demo'],
      io,
    );
    expect(set.code, set.err.join('\n')).toBe(0);
    expect((await vibem(a, ['task', 'add', 'First', '-p', 'archive-demo'], io)).code).toBe(0);
    expect((await vibem(a, ['task', 'add', 'Second', '-p', 'archive-demo'], io)).code).toBe(0);
    expect((await vibem(a, ['memory', 'add', 'Use SQLite', '--kind', 'decision', '-p', 'archive-demo'], io)).code).toBe(
      0,
    );

    const exp = await vibem(a, ['project', 'export', 'archive-demo'], io);
    expect(exp.code, exp.err.join('\n')).toBe(0);
    expect(exp.out[0]).toMatch(/^saved archive-demo\.vibem-project\.json\.gz/);
    expect(exp.out.join('\n')).toContain('DEMO_TOKEN');
    const file = io.bytes.get('archive-demo.vibem-project.json.gz')!;
    expect(gunzipSync(file).toString('utf8')).not.toContain(secretValue);
    // A second export without --force refuses to overwrite.
    expect((await vibem(a, ['project', 'export', 'archive-demo'], io)).code).not.toBe(0);

    const dry = await vibem(b, ['project', 'import', 'archive-demo.vibem-project.json.gz', '--dry-run'], io);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(dry.out[0]).toBe('dry run: nothing created');
    expect(b.db.repos.projects.getBySlug('archive-demo')).toBeUndefined();

    const imp = await vibem(b, ['project', 'import', 'archive-demo.vibem-project.json.gz'], io);
    expect(imp.code, imp.err.join('\n')).toBe(0);
    expect(imp.out[0]).toMatch(/^imported archive-demo \([A-Z0-9]+, paused\)$/);
    expect(imp.out).toContain('missing secrets (add them with vibem secret set or vibem secret import):');
    expect(imp.out).toContain('  DEMO_TOKEN: run environment');
    expect(imp.out.join('\n')).toContain('repo workspace (workspace): provisioned (new repo)');
    const target = b.db.repos.projects.getBySlug('archive-demo')!;
    expect(b.db.repos.tasks.list(target.id).map((t) => t.title)).toEqual(['First', 'Second']);
    expect(b.db.repos.memory.list(target.id).map((m) => m.title)).toEqual(['Use SQLite']);

    // --json prints the full result.
    const again = await vibem(
      b,
      ['project', 'import', 'archive-demo.vibem-project.json.gz', '--name', 'Copy', '--json'],
      io,
    );
    expect(again.code, again.err.join('\n')).toBe(0);
    expect(JSON.parse(again.out.join('\n'))).toMatchObject({ dry_run: false, project: { slug: 'copy' } });
  });

  it('exports chosen parts and imports them into an existing project (VM-1487)', async () => {
    const io = fakeIO();
    expect((await vibem(a, ['project', 'new', 'Parts Demo'], io)).code).toBe(0);
    expect((await vibem(a, ['task', 'add', 'Keep me', '-p', 'parts-demo'], io)).code).toBe(0);
    expect((await vibem(a, ['task', 'add', 'Shared title', '-p', 'parts-demo'], io)).code).toBe(0);
    expect((await vibem(a, ['memory', 'add', 'Not wanted', '--kind', 'decision', '-p', 'parts-demo'], io)).code).toBe(
      0,
    );
    expect((await vibem(a, ['project', 'export', 'parts-demo', '--only', 'nope'], io)).code).toBe(2);
    const exp = await vibem(a, ['project', 'export', 'parts-demo', '--only', 'tasks,settings', '-o', 'p.json'], io);
    expect(exp.code, exp.err.join('\n')).toBe(0);
    expect(exp.out[0]).toMatch(/^saved p\.json \(.*\): settings, tasks$/);

    expect((await vibem(b, ['project', 'new', 'Parts Target'], io)).code).toBe(0);
    expect((await vibem(b, ['task', 'add', 'Shared title', '-p', 'parts-target'], io)).code).toBe(0);
    expect((await vibem(b, ['project', 'import', 'p.json', '--settings', 'merge'], io)).code).toBe(2);
    const dry = await vibem(b, ['project', 'import', 'p.json', '--into', 'parts-target', '--dry-run'], io);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(dry.out).toContain('parts: settings, tasks');
    expect(dry.out.join('\n')).toContain(
      'note: 1 tasks already in parts-target (same name, key or title): kept as they are',
    );
    const imp = await vibem(b, ['project', 'import', 'p.json', '--into', 'parts-target'], io);
    expect(imp.code, imp.err.join('\n')).toBe(0);
    expect(imp.out[0]).toMatch(/^imported into parts-target \(/);
    const target = b.db.repos.projects.getBySlug('parts-target')!;
    expect(
      b.db.repos.tasks
        .list(target.id)
        .map((t) => t.title)
        .sort(),
    ).toEqual(['Keep me', 'Shared title']);
    expect(b.db.repos.memory.list(target.id)).toEqual([]);
  });

  it('vibem settings export / import moves the global config (VM-1543)', async () => {
    const io = fakeIO();
    a.db.repos.config.put({ ...(a.db.repos.config.get()?.data ?? {}), models: { dev: { claude: { effort: 'low' } } } });
    const exp = await vibem(a, ['settings', 'export', '-o', 'settings.json'], io);
    expect(exp.code, exp.err.join('\n')).toBe(0);
    expect(exp.out[0]).toBe('saved settings.json');
    // A project archive is not a settings archive.
    io.bytes.set('p.json', new TextEncoder().encode('{"format":"vibem-project-archive"}'));
    expect((await vibem(b, ['settings', 'import', 'p.json'], io)).code).toBe(2);
    const dry = await vibem(b, ['settings', 'import', 'settings.json', '--dry-run'], io);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(dry.out[0]).toBe('dry run: nothing changed');
    expect(dry.out).toContain('  models.dev.claude.effort: (unset) → "low"');
    const imp = await vibem(b, ['settings', 'import', 'settings.json'], io);
    expect(imp.code, imp.err.join('\n')).toBe(0);
    expect(b.db.repos.config.get()?.data).toMatchObject({ models: { dev: { claude: { effort: 'low' } } } });
  });

  it('reads plain and gzip archives and parses --remote pairs', async () => {
    const plain = new TextEncoder().encode('{"format":"vibem-project-archive"}');
    expect((await readArchive(plain)).format).toBe('vibem-project-archive');
    await expect(readArchive(new TextEncoder().encode('nope'))).rejects.toThrow(/not a project archive/);
    expect(parseRemotes(['app=https://x.example/app.git'])).toEqual({ app: 'https://x.example/app.git' });
    expect(() => parseRemotes(['app'])).toThrow(/<repo>=<url>/);
  });
});
