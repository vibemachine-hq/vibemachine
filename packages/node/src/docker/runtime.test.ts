import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FrameDecoder, tarFiles } from './engine.js';
import { DockerRuntime, runContainerName } from './runtime.js';

/** The parts of the create body the tests read. */
interface CreateBody {
  Cmd: string[];
  Env: string[];
  User?: string;
  Labels: Record<string, string>;
  OpenStdin: boolean;
  HostConfig: Record<string, unknown> & { Mounts: unknown[] };
}

describe('DockerRuntime.createBody (task 36)', () => {
  const rt = new DockerRuntime();
  const spec = {
    runId: '01RUN',
    image: 'vibem-project-p:abc',
    argv: ['claude', '-p', 'hi'],
    env: { VIBEM_API: 'http://m:3100', VIBEM_TOKEN: 'vbm_x' },
    cwd: '/work/ws',
    mounts: [
      { source: '/work', target: '/work', readonly: false },
      { source: 'vibem-cache-p-npm', target: '/home/vibem/.npm', type: 'volume' as const, readonly: false },
      { source: '/creds/claude/main', target: '/home/vibem/.claude' },
    ],
    limits: { memoryMb: 1024, cpus: 1.5, pids: 256 },
    labels: { 'vibem.project': '01P', 'vibem.task': 'SM-1' },
  };

  it('sets limits, labels, mounts and keeps the run off the host network', () => {
    const body = rt.createBody(spec) as unknown as CreateBody;
    expect(body.Cmd).toEqual(['claude', '-p', 'hi']);
    // The image's tini runs under Docker's init: as a subreaper it neither warns nor leaks zombies (task 248).
    expect(body.Env).toEqual(['TINI_SUBREAPER=1', 'VIBEM_API=http://m:3100', 'VIBEM_TOKEN=vbm_x']);
    expect(body.User).toBeUndefined(); // the image's non-root user
    expect(body.Labels).toEqual({
      'vibem.project': '01P',
      'vibem.task': 'SM-1',
      'vibem.managed': 'true',
      'vibem.kind': 'run',
      'vibem.run': '01RUN',
      'vibem.created_by': 'system',
    });
    expect(body.HostConfig).toMatchObject({
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 1.5e9,
      PidsLimit: 256,
      NetworkMode: 'bridge',
      Init: true,
      SecurityOpt: ['no-new-privileges'],
      CapDrop: ['ALL'],
      RestartPolicy: { Name: 'no' },
    });
    expect(body.HostConfig).not.toHaveProperty('CapAdd');
    expect(body.HostConfig.Mounts).toEqual([
      { Type: 'bind', Source: '/work', Target: '/work', ReadOnly: false },
      { Type: 'volume', Source: 'vibem-cache-p-npm', Target: '/home/vibem/.npm', ReadOnly: false },
      { Type: 'bind', Source: '/creds/claude/main', Target: '/home/vibem/.claude', ReadOnly: true },
    ]);
    expect(body.OpenStdin).toBe(false);
    expect(() => rt.createBody({ ...spec, network: 'host' })).toThrow(/host network/);
    expect(() => rt.createBody({ ...spec, image: undefined })).toThrow(/image/);
    expect((rt.createBody({ ...spec, limits: undefined }) as unknown as CreateBody).HostConfig).toMatchObject({
      Memory: 2048 * 1024 * 1024,
      NanoCpus: 2e9,
      PidsLimit: 1024,
    });
    expect(runContainerName('01ABC')).toBe('vibem-run-01abc');
  });

  it('drops every capability, keeps a minimal set only for explicit root runs, allow-lists networks (task 236)', () => {
    const caps = (user?: string) =>
      (rt.createBody({ ...spec, ...(user ? { user } : {}) }) as unknown as { HostConfig: { CapAdd?: string[] } })
        .HostConfig.CapAdd;
    expect(caps()).toBeUndefined();
    expect(caps('1000:1000')).toBeUndefined();
    expect(caps('0:0')).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL']);
    expect(caps('root')).toHaveLength(7);
    for (const network of ['container:abc', 'other-net', 'VIBEM-x', 'host']) {
      expect(() => rt.createBody({ ...spec, network }), network).toThrow(/not allowed|host network/);
    }
    for (const network of ['bridge', 'none', 'vibem-test-stack_default']) {
      expect(() => rt.createBody({ ...spec, network }), network).not.toThrow();
    }
  });
});

describe('Docker stream helpers', () => {
  it('puts a restricted-egress run on its internal network (task 178)', () => {
    const body = new DockerRuntime().createBody({
      runId: '01RUN',
      image: 'img',
      argv: ['true'],
      env: {},
      cwd: '/tmp',
      network: 'bridge',
      egress: { allow: ['x.com'] },
    }) as {
      HostConfig: { NetworkMode: string };
    };
    expect(body.HostConfig.NetworkMode).toBe('vibem-net-01run');
  });

  it('FrameDecoder splits multiplexed frames across chunk boundaries', () => {
    const frame = (type: number, s: string) => {
      const p = Buffer.from(s);
      const h = Buffer.alloc(8);
      h[0] = type;
      h.writeUInt32BE(p.length, 4);
      return Buffer.concat([h, p]);
    };
    const all = Buffer.concat([frame(1, 'out line\n'), frame(2, 'err line\n'), frame(1, 'x')]);
    const got: string[] = [];
    const d = new FrameDecoder((stream, payload) => got.push(`${stream}:${payload.toString()}`));
    for (let i = 0; i < all.length; i += 5) d.push(all.subarray(i, i + 5));
    expect(got).toEqual(['stdout:out line\n', 'stderr:err line\n', 'stdout:x']);
  });

  it('tarFiles writes a valid ustar archive owned by the run user', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-tar-'));
    try {
      const long = `${'d'.repeat(80)}/${'e'.repeat(60)}/file.txt`;
      const tar = tarFiles({ '/home/vibem/.mcp.json': '{"a":1}\n', 'opt/run.sh': 'echo hi\n', [long]: 'deep' });
      execFileSync('tar', ['-x', '-C', dir], { input: tar });
      expect(execFileSync('cat', [join(dir, 'home/vibem/.mcp.json')], { encoding: 'utf8' })).toBe('{"a":1}\n');
      expect(execFileSync('cat', [join(dir, long)], { encoding: 'utf8' })).toBe('deep');
      const listing = execFileSync('tar', ['-tvf', '-', '--numeric-owner'], { input: tar, encoding: 'utf8' });
      expect(listing).toMatch(/-rwxr-xr-x 1000\/1000 .* opt\/run\.sh/);
      expect(listing).toMatch(/-rw-r--r-- 1000\/1000 .* home\/vibem\/\.mcp\.json/);
      expect(() => tarFiles({ '../x': 'no' })).toThrow(/invalid file path/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
