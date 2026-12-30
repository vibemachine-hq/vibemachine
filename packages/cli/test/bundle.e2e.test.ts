// Task 227: the bundled CLI (dist/bundle) behaves like the sources — built into a temp dir, run as a child process
// against a real test master. Start-up time is measured by `bench.mjs`, not asserted here (the Pi's load varies).
import { VERSION } from '@vibem/shared';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM build script without types
import { bundleCli } from '../build.mjs';
import { startTestMaster, type TestMaster } from './master.js';

let dir: string;
let bin: string;
let m: TestMaster;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-bundle-'));
  bin = (await bundleCli(join(dir, 'bundle'))) as string;
  m = await startTestMaster();
}, 60_000);
afterAll(async () => {
  await m?.close();
  await rm(dir, { recursive: true, force: true });
});

const vibem = (args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(
      process.execPath,
      [bin, ...args],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          XDG_CACHE_HOME: join(dir, 'cache'),
          VIBEM_CONFIG: join(dir, 'config.json'),
          VIBEM_API: m.url,
          VIBEM_TOKEN: m.owner,
          ...env,
        },
      },
      (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout, err: stderr }),
    );
  });

describe('bundled vibem CLI (task 227)', () => {
  it('is a small self-contained bundle without zod', async () => {
    // main.mjs plus the chunks it loads lazily (VM-1127): the entry stays small, the commands are chunks.
    const entry = await readFile(join(dir, 'bundle', 'main.mjs'), 'utf8');
    expect(entry.length).toBeLessThan(40_000);
    const chunks = await readdir(join(dir, 'bundle', 'chunks'));
    expect(chunks.length).toBeGreaterThan(10);
    const main = [
      entry,
      ...(await Promise.all(chunks.map((c) => readFile(join(dir, 'bundle', 'chunks', c), 'utf8')))),
    ].join('\n');
    expect(main).not.toMatch(/from ['"](zod|@vibem\/)/);
    expect(main).not.toContain('ZodError');
    // ~400 KB at task VM-95 (inbox mute, pause-point commands), ~451 KB at VM-206 (registry test, verify
    // --no-browser) and VM-274 (node rm, provision notes), ~501 KB at merge task VM-476 (node exec/cordon/problems,
    // run memory), ~550 KB at VM-460 (inbox take), ~558 KB at VM-590 (self-update from the master's bundles), ~601 KB
    // at VM-774 (project pins, export --repos), ~655 KB at VM-911 (tool add|rm|search|migrate, deprecations, guessed
    // command words, lanes; growth spread over the commands, the largest workspace input is the route manifest at
    // ~43 KB), ~666 KB more with VM-809's waits (run, node, provision, job, artifact wait), ~770 KB at VM-1095 (task
    // notes, duplicates, revert, chat requests, integrations, approval waits; CLI sources ~640 KB, shared ~125 KB, no
    // dependency), ~800 KB at VM-1022/VM-985 (diagnosis commands; still zod-free), split into main.mjs + chunks at
    // VM-1127 (same total); ~900 KB at VM-1785 (direct-mode phase in `run mode`); ~950 KB at VM-1946 (memory
    // prune/supersede VM-1926/VM-1938, rights table and presets VM-1927/VM-1928, checks by path VM-1745, task add
    // --start VM-1940; spread over the commands, CLI sources ~766 KB, shared ~160 KB, no dependency); ~1,089 KB
    // at VM-3145 (project files, test devices, builds and more; again spread over the commands, CLI sources ~894 KB,
    // shared ~194 KB, no dependency); zod would add far more.
    expect(main.length).toBeLessThan(1_200_000);
  });

  it('runs commands against a master: version, project new/ls, task add/ls, errors and exit codes', async () => {
    // The bundle carries the build identity it was stamped with (VM-533): `<version>+<short sha>[-dirty]`.
    expect((await vibem(['--version'])).out.trim()).toMatch(
      new RegExp(`^${VERSION.replaceAll('.', '\\.')}\\+([0-9a-f]{8}(-dirty)?|unknown)$`),
    );
    const created = await vibem(['project', 'new', 'Bundle Demo', '--json']);
    expect(created.code, created.err).toBe(0);
    const slug = (JSON.parse(created.out) as { slug: string }).slug;
    expect((await vibem(['project', 'ls'])).out).toContain(slug);
    const add = await vibem(['task', 'add', 'From the bundle', '--project', slug]);
    expect(add.code, add.err).toBe(0);
    const ls = await vibem(['task', 'ls', '--project', slug]);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toContain('From the bundle');
    // API errors keep their codes and messages; usage errors exit 2.
    const missing = await vibem(['task', 'show', 'NOPE-1']);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/not found/i);
    expect((await vibem(['task', 'ls', '--bogus'])).code).toBe(2);
    const unauth = await vibem(['project', 'ls'], { VIBEM_TOKEN: 'vbm_wrong' });
    expect(unauth.code).toBe(1);
    expect(unauth.err).toMatch(/unauthorized|401/i);
  });
});
