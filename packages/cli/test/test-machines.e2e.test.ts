// CLI test machine commands (task VM-534): `vibem test-machine create|ls|exec|rm` inside a run ($VIBEM_RUN_ID, the
// run's own token) against a real master and a node with a fake test machine handler.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NodeExecResult, NodeTestMachine } from '@vibem/shared';
import { NodeAgent, joinMaster, nodeHello, type TestMachineHandler } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(
  argv: string[],
  env: Record<string, string>,
  stdin?: string,
  prepare?: (io: ReturnType<typeof fakeIO>) => void,
) {
  const io = fakeIO({ env: { VIBEM_API: m.url, ...env }, ...(stdin !== undefined ? { stdin } : {}) });
  prepare?.(io);
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

class Machines implements TestMachineHandler {
  machines: NodeTestMachine[] = [];
  scripts: string[] = [];
  archive = Buffer.alloc(0);
  async create(input: { id: string; run_id: string; memory_mb: number; expires_at: string }) {
    const tm: NodeTestMachine = {
      id: input.id,
      run_id: input.run_id,
      container: `vibem-test-machine-${input.id}`,
      volume: `vibem-test-machine-${input.id}-docker`,
      image: 'vibem-test-machine:abc',
      arch: 'amd64',
      status: 'running',
      memory_mb: input.memory_mb,
      created_at: null,
      expires_at: input.expires_at,
    };
    this.machines.push(tm);
    return tm;
  }
  async list(runId?: string) {
    return this.machines.filter((t) => !runId || t.run_id === runId);
  }
  async copyIn(_input: { run_id: string; id: string; path: string }, tar: AsyncIterable<Uint8Array>) {
    const chunks: Buffer[] = [];
    for await (const chunk of tar) chunks.push(Buffer.from(chunk));
    this.archive = Buffer.concat(chunks);
  }
  async copyOut() {
    return (await import('node:stream')).Readable.from([this.archive]);
  }
  async exec(input: { script: string }, out: (s: 'stdout' | 'stderr', l: string[]) => void): Promise<NodeExecResult> {
    this.scripts.push(input.script);
    out('stdout', ['running']);
    out('stderr', ['degraded? no']);
    return {
      exit_code: input.script.includes('false') ? 1 : 0,
      signal: null,
      timed_out: false,
      cancelled: false,
      duration_ms: 3,
      stdout_bytes: 8,
      stderr_bytes: 12,
      truncated: false,
      user: 'root (test machine)',
      error: null,
    };
  }
  async remove(runId: string, id?: string) {
    const gone = this.machines.filter((t) => t.run_id === runId && (!id || t.id === id));
    this.machines = this.machines.filter((t) => !gone.includes(t));
    return { removed: gone, errors: [] };
  }
  async reap() {
    return { removed: [], errors: [] };
  }
}

describe('vibem test-machine (task VM-534)', () => {
  it('create, ls, exec, copy files and rm with the run token', async () => {
    const help = await vibem(['test-machine', '--help'], { VIBEM_TOKEN: m.owner });
    expect(help.out.join('\n')).toMatch(/test-machine cp/);
    expect(help.out.join('\n')).toMatch(/8 MiB/);
    const owner = { VIBEM_TOKEN: m.owner };
    const created = await vibem(['node', 'token', 'create', '--name', 'deck'], owner);
    const joined = await joinMaster({
      master: m.url,
      joinToken: created.out[1] as string,
      name: 'deck',
      hello: nodeHello(),
    });
    const machines = new Machines();
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
      testMachines: machines,
    });
    agent.start();
    try {
      for (let i = 0; i < 250 && agent.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 20));
      const project = m.db.repos.projects.create({ slug: 'tm', name: 'TM' });
      const run = m.db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      });
      m.db.repos.runs.update(run.id, { started_at: new Date().toISOString() });
      const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };

      // Off: the reason names the switch.
      const off = await vibem(['test-machine', 'create', '--node', 'deck'], env);
      expect(off.code).not.toBe(0);
      expect(off.err.join('\n')).toMatch(/test_machines\.enabled/);
      const set = await vibem(['node', 'set', 'deck', '--set', 'runtime.allow_test_machines=true'], owner);
      expect(set.code, set.err.join('\n')).toBe(0);
      const cfg = await vibem(['config', 'set', 'test_machines.enabled', 'true', '-p', 'tm'], owner);
      expect(cfg.code, cfg.err.join('\n')).toBe(0);
      const c = await vibem(['test-machine', 'create', '--node', 'deck', '--memory-mb', '2048', '--ttl', '30'], env);
      expect(c.code, c.err.join('\n')).toBe(0);
      expect(machines.machines[0]).toMatchObject({ memory_mb: 2048 });
      const id = machines.machines[0]!.id;
      expect(id).toBe(`${run.id.slice(-8).toLowerCase()}-1`);

      const ls = await vibem(['test-machine', 'ls'], env);
      expect(ls.code, ls.err.join('\n')).toBe(0);
      expect(ls.out.join('\n')).toContain(`${id}  running  deck (amd64)`);

      const ex = await vibem(['test-machine', 'exec', id, '--', 'systemctl', 'is-system-running'], env);
      expect(ex.code, ex.err.join('\n')).toBe(0);
      expect(ex.out).toEqual(['running']);
      expect(ex.err).toContain('degraded? no');
      const viaStdin = await vibem(['test-machine', 'exec', id], env, 'docker info\nfalse\n');
      expect(viaStdin.code).toBe(1);
      expect(machines.scripts).toEqual(['systemctl is-system-running', 'docker info\nfalse']);
      const largeScript = `# ${'x'.repeat(1024 * 1024 - 2)}`;
      const large = await vibem(['test-machine', 'exec', id], env, largeScript);
      expect(large.code, large.err.join('\n')).toBe(0);
      expect(machines.scripts.at(-1)).toBe(largeScript);
      expect((await vibem(['test-machine', 'exec', id], env, '  \n')).code).toBe(2);

      const file = Buffer.alloc(50 * 1024 * 1024, 0x6d);
      const uploaded = await vibem(
        ['test-machine', 'cp', 'large file.bin', `${id}:/tmp/large file.bin`],
        env,
        undefined,
        (io) => io.bytes.set('large file.bin', file),
      );
      expect(uploaded.code, uploaded.err.join('\n')).toBe(0);
      expect(machines.archive.length).toBeGreaterThan(file.length);
      const downloaded = await vibem(['test-machine', 'cp', `${id}:/tmp/large file.bin`, 'downloaded file.bin'], env);
      expect(downloaded.code, downloaded.err.join('\n')).toBe(0);
      // Buffer.compare, not toEqual: vitest's deep equality walks the 50 MiB byte by byte (~47 s of CPU, past the
      // test's budget on a loaded runner, VM-1554).
      const got = downloaded.io.bytes.get('downloaded file.bin');
      expect(got?.length).toBe(file.length);
      expect(got && Buffer.compare(got, file), 'downloaded bytes differ from the uploaded file').toBe(0);

      const sibling = m.db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      });
      const denied = await vibem(
        ['test-machine', 'cp', `${id}:/tmp/large file.bin`, 'denied.bin', '--run', sibling.id],
        env,
      );
      expect(denied.code).not.toBe(0);
      expect(denied.err.join('\n')).toMatch(/own run|own test machines/i);

      const rm = await vibem(['test-machine', 'rm', id], env);
      expect(rm.code, rm.err.join('\n')).toBe(0);
      expect(rm.out[0]).toBe(`${id} removed from deck (vibem-test-machine-${id}, vibem-test-machine-${id}-docker)`);
      expect((await vibem(['test-machine', 'ls'], env)).out).toEqual(['no test machines']);
      // Without a run: usage error.
      expect((await vibem(['test-machine', 'ls'], { VIBEM_TOKEN: m.owner })).code).toBe(2);
    } finally {
      agent.stop();
    }
  }, 120_000);
});
