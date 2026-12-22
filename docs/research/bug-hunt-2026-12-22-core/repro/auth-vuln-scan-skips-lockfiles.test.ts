/**
 * VM-2222: the dependency vulnerability scan (VM-1134) leaves lockfiles out without a word and reports "no
 * vulnerabilities": (a) `requirements-dev.txt` and the like are copied and listed as scanned, but trivy reads only
 * `requirements.txt` unless it gets `--file-patterns "pip:…"` (trivy docs, "Customizing file handling"), which
 * `hostTrivy` never passes; (b) a lockfile below a directory with a non-ASCII name: `git ls-tree` without `-z` prints
 * the path quoted, and the quoted name is no lockfile name.
 * Expected: SPEC §17.33.1: the tip's lockfiles are scanned, `requirements*.txt` among them, none but `node_modules`
 * left out.
 */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { JsonObject } from '@vibem/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { hostTrivy, vulnScanRunner } from '../../../../packages/master/src/security/vuln-scan.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { startHttpGit, type HttpGitServer } from '../../../../packages/node/test/http-git.js';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
let tmp: string;
let server: HttpGitServer;
let db: MasterDatabase;
let projectId: string;
let trivyBin: string;

/** trivy's file detection for pip: the default name, plus what `--file-patterns pip:<regex>` adds. One finding a file. */
const TRIVY = `#!/usr/bin/env node
const { readdirSync } = require('node:fs');
const { join, basename, relative } = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('Version: 0.77.0'); process.exit(0); }
const patterns = args.flatMap((a, i) => (a === '--file-patterns' && args[i + 1].startsWith('pip:') ? [new RegExp(args[i + 1].slice(4))] : []));
const dir = args.at(-1);
const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)));
const read = files.filter((f) => basename(f) === 'requirements.txt' || patterns.some((p) => p.test(f)));
console.log(JSON.stringify({ Results: read.map((Target) => ({ Target, Type: 'pip', Vulnerabilities: [{ VulnerabilityID: 'CVE-2026-0001', PkgName: 'example-lib', InstalledVersion: '1.0.0', FixedVersion: '1.0.1', Severity: 'HIGH' }] })) }));
`;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-vuln-skip-'));
  trivyBin = join(tmp, 'trivy');
  await writeFile(trivyBin, TRIVY);
  await chmod(trivyBin, 0o755);
  const root = join(tmp, 'remote');
  await mkdir(root);
  for (const [name, path] of [
    ['plain', 'api/requirements.txt'],
    ['dev', 'api/requirements-dev.txt'],
    ['accent', 'küche/requirements.txt'],
  ] as const) {
    git('init', '--quiet', '--bare', '-b', 'main', join(root, `${name}.git`));
    const work = join(tmp, `w-${name}`);
    git('init', '--quiet', '-b', 'main', work);
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), 'example-lib==1.0.0\n');
    git('-C', work, 'add', '.');
    git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'init');
    git('-C', work, 'push', '--quiet', join(root, `${name}.git`), 'main');
  }
  await listenOnTestPort(async (port) => {
    server = await startHttpGit(root, port, { username: 'u', password: 'pw' });
  });
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterAll(async () => {
  await server?.close();
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

async function scan(name: string): Promise<JsonObject> {
  const repo = db.repos.repos.create({
    project_id: projectId,
    name,
    path: name,
    remote: `${server.url}/${name}.git`,
    credential: 'C',
  } as never);
  const run = vulnScanRunner({
    repos: db.repos,
    git: {},
    vault: { reveal: () => 'u:pw' },
    cacheDir: join(tmp, 'cache'),
    trivyCache: join(tmp, 'trivy-cache'),
    trivy: hostTrivy(trivyBin),
    notice: () => 'N1',
    fileTask: () => null,
  });
  const ctx = { params: { repo_id: repo.id }, log: () => {}, progress: () => {}, signal: AbortSignal.timeout(60_000) };
  return (await run(ctx as never)) as JsonObject;
}

it('control: requirements.txt is scanned', async () => {
  expect(await scan('plain')).toMatchObject({ lockfiles: ['api/requirements.txt'], findings: 1, items: ['N1'] });
});

it('requirements-dev.txt, which the result lists as scanned, is scanned', async () => {
  expect(await scan('dev')).toMatchObject({ lockfiles: ['api/requirements-dev.txt'], findings: 1, items: ['N1'] });
});

it('a lockfile below a directory with an umlaut is scanned', async () => {
  expect(await scan('accent')).toMatchObject({ lockfiles: ['küche/requirements.txt'], findings: 1, items: ['N1'] });
});
