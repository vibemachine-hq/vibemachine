// POST /projects/import-folder (VM-2833) on a master with the real built-in git provider: an uploaded archive becomes
// a workshop whose main has the files; a dry run and a refused archive leave nothing behind.
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FolderImportResult } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { tarGz, zip, type ArchiveEntry } from './folder-archives.js';
import { listenOnTestPort } from './ports.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-folder-import-'));
let url = '';
let dataDir = '';
let owner = '';
let controller = '';
let mdb: ReturnType<typeof memoryDb>;
let close: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  const port = await listenOnTestPort(async (p) => {
    mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    controller = tokens.create({ scope: 'controller:global' }).secret;
    dataDir = join(tmp, `data-${p}`);
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dataDir, VIBEM_GIT_BASE_URL: `http://127.0.0.1:${p}` }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db: mdb,
      tokens,
    });
    close = async () => {
      await app.close();
      mdb.close();
    };
    try {
      await app.listen({ port: p, host: '127.0.0.1' });
    } catch (err) {
      await close();
      throw err;
    }
  });
  url = `http://127.0.0.1:${port}`;
  // A whole master with its git server starts here: slow on a loaded node.
}, 60_000);
afterAll(async () => {
  await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function upload(body: Buffer, query: Record<string, string> = {}, token = owner) {
  const res = await fetch(`${url}/api/v1/projects/import-folder?${new URLSearchParams(query)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(body),
  });
  return { status: res.status, body: (await res.json()) as FolderImportResult & { error?: { message: string } } };
}
const projects = () => mdb.repos.projects.list().filter((p) => !p.internal);
const left = () => readdirSync(join(dataDir, 'folder-imports'));

const folder: ArchiveEntry[] = [
  { path: 'TV Tweaks/README.md', data: '# TV tweaks\n\nDebloat the TV over adb.\n' },
  { path: 'TV Tweaks/scripts/debloat.sh', data: '#!/bin/sh\n', mode: 0o755 },
  { path: 'TV Tweaks/pages/[id].tsx', data: 'export {};\n' },
  { path: 'TV Tweaks/*', data: 'a file named like a pattern\n' },
  { path: 'TV Tweaks/.env', data: 'TOKEN=x' },
  { path: 'TV Tweaks/debug.keystore', data: 'x' },
  { path: 'TV Tweaks/big.bin', data: Buffer.alloc(2 * 1024 * 1024, 7) },
  { path: 'TV Tweaks/.gitignore', data: 'build/\n' },
  { path: 'TV Tweaks/build/out.txt', data: 'generated' },
  { path: 'TV Tweaks/latest', link: 'README.md' },
];
const skipped = [
  { path: '.env', reason: 'looks like a secret' },
  { path: 'big.bin', reason: 'larger than 1 MB (2.0 MB)' },
  { path: 'build/', reason: 'ignored by .gitignore' },
  { path: 'debug.keystore', reason: 'looks like a secret' },
  { path: 'latest', reason: 'symlink' },
];

describe('POST /projects/import-folder', () => {
  it('a dry run reports and writes nothing', async () => {
    const res = await upload(zip(folder), { dry_run: 'true', max_file_mb: '1' });
    expect(res.status, res.body.error?.message).toBe(201);
    expect(res.body).toMatchObject({ dry_run: true, project: null, name: 'TV Tweaks', files: 5, skipped_count: 5 });
    expect([...res.body.skipped].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(skipped);
    expect(res.body.bytes).toBe(res.body.included.reduce((sum, f) => sum + f.size, 0));
    expect(projects()).toEqual([]);
    expect(left()).toEqual([]);
  });

  it.each([
    ['zip', zip, 'tv-tweaks'],
    ['tar.gz', tarGz, 'tv-tweaks-2'],
  ])('a %s becomes a workshop whose main has the files', async (_name, pack, slug) => {
    const res = await upload(pack(folder), { max_file_mb: '1' });
    expect(res.status, res.body.error?.message).toBe(201);
    expect(res.body).toMatchObject({
      dry_run: false,
      files: 5,
      project: { slug, kind: 'workshop', name: 'TV Tweaks' },
    });
    expect(left()).toEqual([]);

    const clone = join(tmp, slug);
    const git = async (...args: string[]) =>
      (await promisify(execFile)('git', args, { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout;
    await git('clone', '--quiet', `http://x:${owner}@${url.slice(7)}/git/${slug}-workspace.git`, clone);
    const files = (await git('-C', clone, 'ls-files', '-z', '--stage')).split('\0').map((l) => l.replace(/ .*\t/, ' '));
    expect(files).toEqual(
      expect.arrayContaining([
        '100644 README.md',
        '100755 scripts/debloat.sh',
        '100644 pages/[id].tsx',
        '100644 *',
        '100644 .gitignore',
        '100644 .vibemachine/rules.md',
      ]),
    );
    for (const s of skipped)
      expect(
        files.some((f) => f.includes(` ${s.path}`)),
        s.path,
      ).toBe(false);
    expect((await git('-C', clone, 'log', '-1', '--format=%s|%an <%ae>')).trim()).toBe(
      'Import TV Tweaks (5 files)|VibeMachine agent <agent@vibemachine.invalid>',
    );
    const [note] = mdb.repos.memory.list(res.body.project!.id, { kind: 'state' });
    expect(note).toMatchObject({ title: 'Imported folder TV Tweaks', tags: ['import'] });
    expect(note!.body).toContain('Debloat the TV over adb.');
  });

  it('refused archives, an unnamed one, an empty one and other callers create nothing', async () => {
    const before = projects().length;
    const status = async (...args: Parameters<typeof upload>) => (await upload(...args)).status;
    expect(await status(tarGz([{ path: 'a/x' }, { path: '../x' }]))).toBe(400);
    expect(await status(zip([{ path: 'a/x' }, { path: 'a/l', link: '/etc' }]))).toBe(400);
    expect(await status(Buffer.from('not an archive'))).toBe(415);
    expect(await status(Buffer.alloc(0))).toBe(400);
    expect(await status(zip([{ path: 'x.txt', data: 'x' }]))).toBe(400);
    expect(await status(zip([{ path: 'a/.env', data: 'x' }]))).toBe(400);
    expect(await status(zip(folder), { git_provider: 'none' })).toBe(409);
    expect(await status(zip(folder), {}, controller)).toBe(403);
    expect(projects()).toHaveLength(before);
    expect(left()).toEqual([]);
  });
});
