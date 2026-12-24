// vibem project import-folder (task 330) against a master with the real built-in git provider: a folder becomes a
// workshop's first commit (merged into the protected main), .gitignore and the skip rules apply, the folder is
// untouched, the memory summary is written, the push token is gone afterwards.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretLooking } from '@vibem/shared/import-folder';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-import-e2e-'));
let url = '';
let owner = '';
let close: () => Promise<void> = async () => undefined;
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
// Async: the master serving the clone runs in this process (a sync call would block it).
const git = async (cwd: string, ...args: string[]) =>
  (await promisify(execFile)('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv })).stdout.trim();

beforeAll(async () => {
  // The git base URL names the port, so each attempt builds its own master; EADDRINUSE (another worker took the port
  // between the check and the bind) retries on the next free one (VM-730).
  const port = await listenOnTestPort(async (p) => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const secret = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({
        VIBEM_ROLE: 'master',
        VIBEM_DATA_DIR: join(tmp, `data-${p}`),
        VIBEM_GIT_BASE_URL: `http://127.0.0.1:${p}`,
      }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db: mdb,
      tokens,
    });
    try {
      await app.listen({ port: p, host: '127.0.0.1' });
    } catch (err) {
      await app.close();
      mdb.close();
      throw err;
    }
    owner = secret;
    close = async () => {
      await app.close();
      mdb.close();
    };
  });
  url = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: url, VIBEM_TOKEN: owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

/** A folder like debloatTV: scripts, notes, an APK, a keystore, an .env, a big file, an ignored build dir. */
function sampleFolder(): string {
  const dir = join(tmp, 'TV Tweaks');
  const files: Record<string, string | Buffer> = {
    'README.md': '# TV tweaks\n\nDebloat the living-room TV over adb.\n',
    'notes.txt': 'Remember: keep the launcher.\n',
    'scripts/debloat.sh': '#!/bin/sh\nadb shell pm uninstall --user 0 com.example.bloat\n',
    'apks/launcher.apk': Buffer.alloc(2048, 1),
    'big/firmware.bin': Buffer.alloc(2 * 1024 * 1024, 2),
    'debug.keystore': 'not really a key',
    '.env': 'TOKEN=secret',
    '.env.example': 'TOKEN=',
    '.gitignore': 'build/\n',
    'build/out.txt': 'generated',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const snapshot = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => join(e.parentPath, e.name))
    .map((p) => `${p.slice(dir.length)}:${statSync(p).size}:${statSync(p).mtimeMs}`)
    .sort();

describe('vibem project import-folder (task 330)', () => {
  it('secret-looking names', () => {
    for (const p of ['debug.keystore', 'a/.env', '.env.local', 'id_ed25519', 'certs/x.pem', 'gcp-credentials.json']) {
      expect(secretLooking(p), p).toBe(true);
    }
    for (const p of ['.env.example', 'README.md', 'keys.md', 'env.txt']) expect(secretLooking(p), p).toBe(false);
  });

  it('dry run lists what would be imported and skipped; the real import creates a workshop whose main has the files', async () => {
    const dir = sampleFolder();
    const before = snapshot(dir);
    const dry = await vibem(['project', 'import-folder', dir, '--dry-run', '--max-file-mb', '1']);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(dry.out[0]).toMatch(/^6 files, [\d.]+ MB to import from /);
    expect(dry.out.join('\n')).toMatch(/big\/firmware\.bin {2}larger than 1 MB \(2\.0 MB\)/);
    expect(dry.out.join('\n')).toContain('debug.keystore  looks like a secret');
    expect(dry.out.join('\n')).toContain('.env  looks like a secret');
    expect(dry.out.join('\n')).not.toContain('build/');
    expect((await vibem(['project', 'ls'])).out).toEqual([]);

    const run = await vibem(['project', 'import-folder', dir, '--max-file-mb', '1']);
    expect(run.code, run.err.join('\n')).toBe(0);
    expect(run.out[0]).toMatch(/^created tv-tweaks {2}\S+ {2}active {2}P\d {2}workshop {2}TV Tweaks$/);
    expect(run.out.at(-1)).toBe('next: vibem chat new -p tv-tweaks "<what to do>"');

    // The workspace's protected main has the import on top of the seeded commit.
    const clone = join(tmp, 'clone');
    await git(tmp, 'clone', '--quiet', `http://x:${owner}@${url.slice(7)}/git/tv-tweaks-workspace.git`, clone);
    const files = (await git(clone, 'ls-files')).split('\n');
    expect(files).toEqual(
      expect.arrayContaining([
        'README.md',
        'notes.txt',
        'scripts/debloat.sh',
        'apks/launcher.apk',
        '.env.example',
        '.gitignore',
        '.vibemachine/rules.md',
      ]),
    );
    for (const f of ['big/firmware.bin', 'debug.keystore', '.env', 'build/out.txt']) expect(files).not.toContain(f);
    expect((await git(clone, 'log', '--format=%s', 'main')).split('\n')[0]).toBe('Import TV Tweaks (6 files)');
    expect(await git(clone, 'branch', '-r')).not.toContain('vibem/import-');
    // The original folder is untouched (no .git, same files, sizes and times).
    expect(snapshot(dir)).toEqual(before);

    const mem = await vibem(['memory', 'search', '-p', 'tv-tweaks', '--json']);
    const entry = (JSON.parse(mem.out.join('\n')) as { items: { title: string; body: string }[] }).items[0]!;
    expect(entry.title).toBe('Imported folder TV Tweaks');
    expect(entry.body).toContain('Debloat the living-room TV over adb.');
    expect(entry.body).toContain('Android device work');
    expect(entry.body).toContain('`debug.keystore` — looks like a secret');
  });

  it('refuses a missing folder and a bad size cap', async () => {
    expect((await vibem(['project', 'import-folder', join(tmp, 'nope')])).code).toBe(2);
    expect((await vibem(['project', 'import-folder', tmp, '--max-file-mb', 'x'])).code).toBe(2);
  });
});
