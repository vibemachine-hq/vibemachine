// CLI skills (task 145): vibem skill ls|show|add|edit|rm|enable|disable against a test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await m.close();
});

const md = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps.\n`;

async function vibem(argv: string[], files: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  for (const [path, content] of Object.entries(files)) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem skill', () => {
  it('add (global, project override with a file), ls, show, enable/disable per mode, edit, rm', async () => {
    const add = await vibem(['skill', 'add', 'notes.md'], { 'notes.md': md('notes', 'Global notes.') });
    expect(add.code, add.err).toBe(0);
    expect(add.out).toMatch(/added global skill notes/);
    expect((await vibem(['skill', 'ls'])).out).toMatch(/notes\s+global[\s\S]*vibem-protocol\s+built-in/);
    const builtins = (await vibem(['skill', 'ls', '--scope', 'builtin'])).out;
    expect(builtins).toMatch(/vibem-protocol/);
    expect(builtins).not.toMatch(/notes/);

    // A project override of the built-in, with an extra file.
    const over = await vibem(['skill', 'add', 'p.md', '-p', 'shop', '--file', 'scripts/check.sh=@check.sh'], {
      'p.md': md('vibem-protocol', 'Shop protocol.'),
      'check.sh': 'echo ok',
    });
    expect(over.code, over.err).toBe(0);
    expect(over.out).toMatch(/added project \(overrides built-in\) skill vibem-protocol/);
    const ls = (await vibem(['skill', 'ls', '-p', 'shop'])).out;
    expect(ls).toMatch(/vibem-protocol\s+project \(overrides built-in\)\s+dev,test,merge,research,design\s+~\d+ tok/);
    expect(ls).toMatch(/notes\s+global\s+off/);
    const show = await vibem(['skill', 'show', 'vibem-protocol', '-p', 'shop']);
    expect(show.out).toMatch(/files:\s+scripts\/check.sh/);
    expect(show.out).toContain('Shop protocol.');

    const on = await vibem(['skill', 'enable', 'notes', '-p', 'shop', '--mode', 'dev,controller']);
    expect(on.code, on.err).toBe(0);
    expect((await vibem(['skill', 'ls', '-p', 'shop'])).out).toMatch(/notes\s+global\s+dev,controller/);
    await vibem(['skill', 'disable', 'notes', '-p', 'shop', '-m', 'dev']);
    expect((await vibem(['skill', 'ls', '-p', 'shop'])).out).toMatch(/notes\s+global\s+controller/);
    expect((await vibem(['skill', 'enable', 'notes', '-p', 'shop', '-m', 'nope'])).code).toBe(2);

    const edit = await vibem(['skill', 'edit', 'notes', 'n2.md'], { 'n2.md': md('notes', 'Better notes.') });
    expect(edit.out).toBe('notes: version 2');
    // A name a project resolves to a global skill is not edited through the project.
    expect((await vibem(['skill', 'edit', 'notes', 'n2.md', '-p', 'shop'], { 'n2.md': md('notes', 'x') })).code).toBe(
      2,
    );
    const rmBuiltin = await vibem(['skill', 'rm', 'vibem-protocol']);
    expect(rmBuiltin.err, JSON.stringify(rmBuiltin)).toMatch(/built-in and read-only/);
    expect((await vibem(['skill', 'rm', 'vibem-protocol', '-p', 'shop'])).out).toMatch(/removed project/);
    expect((await vibem(['skill', 'ls', '-p', 'shop'])).out).toMatch(/vibem-protocol\s+built-in/);
    expect((await vibem(['skill', 'rm', 'notes'])).code).toBe(0);
  });

  it('rename: the config list follows and the old name still finds it with a hint (VM-104)', async () => {
    expect((await vibem(['skill', 'add', 'd.md'], { 'd.md': md('deploy-notes', 'Deploy notes.') })).code).toBe(0);
    await vibem(['skill', 'enable', 'deploy-notes', '-p', 'shop', '-m', 'dev']);
    const r = await vibem(['skill', 'rename', 'deploy-notes', 'release-notes']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/renamed global skill deploy-notes → release-notes \(version 2\)/);
    expect((await vibem(['skill', 'ls', '-p', 'shop'])).out).toMatch(/release-notes\s+global\s+dev/);
    const old = await vibem(['skill', 'show', 'deploy-notes']);
    expect(old.code, old.err).toBe(0);
    expect(old.out).toContain('name: release-notes');
    expect(old.err).toMatch(/skill deploy-notes was renamed to release-notes/);
    expect((await vibem(['skill', 'rename', 'vibem-protocol', 'x'])).code).toBe(2);
  });
});
