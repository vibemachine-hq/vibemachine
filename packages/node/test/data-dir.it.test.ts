// Real Docker check of the node data directory (task 210): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/data-dir.it.test.ts
// Uses alpine:latest (must exist locally); every container is memory-capped, labelled and removed.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir, type AccountLease } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const runId = (n: string) => `01DD${tag}${n}`.padEnd(26, '0');
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 } });
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
let tmp: string;
let data: NodeDataDir;

beforeAll(async () => {
  if (!enabled) return;
  tmp = await mkdtemp(join(tmpdir(), 'vibem-data-it-'));
  data = new NodeDataDir(join(tmp, 'data'));
  await data.init();
  const bin = join(await data.toolVersionDir('claude', '9.9.9-test'), 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\necho "data-dir claude 9.9.9-test"\n', { mode: 0o755 });
  await data.activateTool('claude', '9.9.9-test');
});

afterAll(async () => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
  await rm(tmp, { recursive: true, force: true });
});

/** Runs one session with the account; takes the account lock for it unless the caller holds one (`lease`). */
async function session(n: string, script: string, lease?: AccountLease) {
  const own = lease ?? (await new AccountLocks(data.path('locks')).acquire('ACCIT', `session-${n}`));
  try {
    return await sessionWith(n, script, own);
  } finally {
    if (!lease) await own.release();
  }
}

async function sessionWith(n: string, script: string, lease: AccountLease) {
  const s = await data.sessionData({ account: lease, provider: 'claude' });
  const h = await rt.start({
    runId: runId(n),
    image: 'alpine:latest',
    argv: ['sh', '-c', script],
    env: s.env,
    cwd: '/tmp',
    user,
    mounts: s.mounts,
    labels: { 'vibem.it': tag },
  });
  const inspect = JSON.parse(execFileSync('docker', ['inspect', h.id], { encoding: 'utf8' }))[0] as {
    Mounts: { Source: string; Destination: string; RW: boolean }[];
  };
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return { out, exit: await h.wait(), mounts: inspect.Mounts };
}

describe.skipIf(!enabled)('node data directory in a real container (task 210)', () => {
  it('tools from the data dir are on PATH, the account dir is writable and a token refresh persists', async () => {
    const first = await session(
      'A',
      'claude; echo "$CLAUDE_CONFIG_DIR"; echo refreshed-1 > "$CLAUDE_CONFIG_DIR/.credentials.json" && echo wrote; ' +
        'touch /vibem/tools/x 2>/dev/null && echo tools-writable || echo tools-ro',
    );
    expect(first.exit.exitCode, first.out.join('\n')).toBe(0);
    expect(first.out).toEqual(['data-dir claude 9.9.9-test', '/vibem/account/claude', 'wrote', 'tools-ro']);
    expect(await readFile(join(data.accountDir('ACCIT'), 'claude', '.credentials.json'), 'utf8')).toBe('refreshed-1\n');
    // The next session sees what the previous one wrote (rotating refresh tokens survive).
    const second = await session('B', 'cat "$CLAUDE_CONFIG_DIR/.credentials.json"');
    expect(second.out).toEqual(['refreshed-1']);
    // Nothing of the host user's own login is mounted.
    const host = homedir();
    for (const m of [...first.mounts, ...second.mounts]) {
      expect(m.Source.startsWith(join(host, '.claude')) || m.Source.startsWith(join(host, '.codex'))).toBe(false);
      expect(m.Source.startsWith(data.root), m.Source).toBe(true);
    }
    expect(first.mounts.find((m) => m.Destination === '/vibem/account')?.RW).toBe(true);
  });

  it('a second concurrent session for the same account waits for the lock', async () => {
    const locks = new AccountLocks(data.path('locks'), { pollMs: 50 });
    const order: string[] = [];
    const run = async (n: string, holder: string) => {
      const lease = await locks.acquire('ACCIT', holder, { timeoutMs: 60_000 });
      try {
        order.push(`start ${holder}`);
        await session(n, 'sleep 1', lease);
        order.push(`end ${holder}`);
      } finally {
        await locks.release('ACCIT', holder);
      }
    };
    await Promise.all([run('C', 'one'), run('D', 'two')]);
    expect(order).toEqual(['start one', 'end one', 'start two', 'end two']);
  });
});

describe.skipIf(!enabled)("the node's vibem CLI in the run image (task 302)", () => {
  it('a session runs the node CLI bundle (first on PATH, read-only), not the image build', async () => {
    const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';
    // A "newer" CLI than the image's: its main answers a command the image's build does not know.
    const src = join(tmp, 'cli-bundle');
    await mkdir(src, { recursive: true });
    await writeFile(
      join(src, 'vibem.mjs'),
      "#!/usr/bin/env node\nconst { main } = await import('./main.mjs');\nprocess.exitCode = main(process.argv.slice(2));\n",
    );
    await writeFile(
      join(src, 'main.mjs'),
      'export const main = (a) => { console.log("node cli", ...a); return 0; };\n',
    );
    // vibem-mcp travels with the bundle (task 350): runs use this master's server, not the image's.
    await writeFile(join(src, 'vibem-mcp.mjs'), '#!/usr/bin/env node\nconsole.log("node mcp");\n');
    const hash = await data.installCli(src);
    const s = await data.sessionData();
    const h = await rt.start({
      runId: runId('C'),
      image,
      argv: [
        'sh',
        '-c',
        'command -v vibem; vibem brand-new-command; command -v vibem-mcp; vibem-mcp; echo "$VIBEM_CLI_BUNDLE"; ' +
          'touch /vibem/cli/x 2>/dev/null && echo cli-writable || echo cli-ro',
      ],
      env: s.env,
      cwd: '/tmp',
      user,
      mounts: s.mounts,
      labels: { 'vibem.it': tag },
      limits: { memoryMb: 256 },
    });
    const out: string[] = [];
    for await (const l of h.output()) out.push(l);
    expect((await h.wait()).exitCode, out.join('\n')).toBe(0);
    expect(out.filter((l) => !l.startsWith('vibem-run'))).toEqual([
      '/vibem/cli/vibem',
      'node cli brand-new-command',
      '/vibem/cli/vibem-mcp',
      'node mcp',
      hash,
      'cli-ro',
    ]);
  }, 120_000);
});
