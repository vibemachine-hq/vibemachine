import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkNodeHealth,
  evaluateNodeHealth,
  nodeHealthPath,
  NodeHealthWriter,
  type NodeHealthState,
} from './health.js';
import { nodeMain } from './main.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'vibem-health-'));
  dirs.push(d);
  return d;
}

const T0 = Date.parse('2026-12-02T10:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function state(over: Partial<NodeHealthState> = {}): NodeHealthState {
  return {
    version: 1,
    pid: 1,
    started_at: iso(T0),
    updated_at: iso(T0),
    state: 'connected',
    state_since: iso(T0),
    last_connected_at: iso(T0),
    docker: { ok: true, checked_at: iso(T0) },
    ...over,
  };
}

describe('node health (VM-454)', () => {
  it('lives next to the node config unless VIBEM_NODE_HEALTH_FILE says otherwise', () => {
    expect(nodeHealthPath({ VIBEM_NODE_CONFIG: '/data/node.json' })).toBe('/data/node-health.json');
    expect(nodeHealthPath({ VIBEM_NODE_CONFIG: '/data/node.json', VIBEM_NODE_HEALTH_FILE: '/x/h.json' })).toBe(
      '/x/h.json',
    );
  });

  it('judges the state: connected, reconnecting within the limit, Docker, staleness, incompatible', () => {
    expect(evaluateNodeHealth(state(), T0 + 10_000)).toMatchObject({ ok: true, detail: /connected/ });
    // Reconnecting after a master restart: healthy for 5 minutes after the last connection, then not.
    const waiting = state({ state: 'waiting', state_since: iso(T0), updated_at: iso(T0 + 290_000) });
    expect(evaluateNodeHealth(waiting, T0 + 299_000)).toMatchObject({
      ok: true,
      detail: 'healthy: reconnecting to the master (waiting; last connected 299 s ago)',
    });
    const long = state({ state: 'waiting', updated_at: iso(T0 + 301_000) });
    expect(evaluateNodeHealth(long, T0 + 301_000)).toMatchObject({
      ok: false,
      detail: /not connected to the master for 301 s/,
    });
    // Never connected since the start: the start counts.
    const fresh = state({ state: 'connecting', last_connected_at: null, started_at: iso(T0), updated_at: iso(T0) });
    expect(evaluateNodeHealth(fresh, T0 + 60_000).ok).toBe(true);
    expect(evaluateNodeHealth(fresh, T0 + 60_000, { disconnectedMs: 30_000 }).ok).toBe(false);
    // No Docker: unhealthy even when connected; no Docker in use (replay mode): not checked.
    const noDocker = state({
      docker: { ok: false, checked_at: iso(T0), error: 'connect ENOENT /var/run/docker.sock' },
    });
    expect(evaluateNodeHealth(noDocker, T0)).toEqual({
      ok: false,
      detail: 'unhealthy: Docker unreachable (connect ENOENT /var/run/docker.sock)',
    });
    expect(evaluateNodeHealth(state({ docker: null }), T0).ok).toBe(true);
    expect(evaluateNodeHealth(state(), T0 + 91_000)).toMatchObject({ ok: false, detail: /not updated .* 91 s/ });
    expect(evaluateNodeHealth(state({ state: 'incompatible' }), T0)).toMatchObject({ ok: false, detail: /protocol/ });
    expect(evaluateNodeHealth(state({ state: 'stopped' }), T0).ok).toBe(false);
  });

  it('the writer records state changes, the last connection and Docker, atomically', async () => {
    const path = join(await tmp(), 'sub', 'node-health.json');
    let now = T0;
    let docker = true;
    const w = new NodeHealthWriter({
      path,
      now: () => now,
      dockerPing: () => (docker ? Promise.resolve() : Promise.reject(new Error('docker down'))),
    });
    await w.start();
    const read = async () => JSON.parse(await readFile(path, 'utf8')) as NodeHealthState;
    expect(await read()).toMatchObject({ state: 'idle', last_connected_at: null, docker: { ok: true } });
    now = T0 + 1000;
    w.onState('connected');
    now = T0 + 60_000;
    await w.tick();
    expect(await read()).toMatchObject({ state: 'connected', last_connected_at: iso(T0 + 60_000) });
    now = T0 + 70_000;
    w.onState('waiting');
    docker = false;
    now = T0 + 100_000;
    await w.tick();
    const h = await read();
    expect(h).toMatchObject({
      state: 'waiting',
      state_since: iso(T0 + 70_000),
      last_connected_at: iso(T0 + 70_000),
      updated_at: iso(T0 + 100_000),
      docker: { ok: false, error: 'docker down' },
    });
    await w.stop();
  });

  it('checkNodeHealth and `vibem-node health`: missing, broken and good files', async () => {
    const dir = await tmp();
    const path = join(dir, 'node-health.json');
    expect(await checkNodeHealth(path, T0)).toMatchObject({ ok: false, detail: /no health file .*not running yet/ });
    await writeFile(path, '{nope');
    expect(await checkNodeHealth(path, T0)).toMatchObject({ ok: false, detail: /bad health file/ });

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      env: { VIBEM_NODE_CONFIG: join(dir, 'node.json') },
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    };
    expect(await nodeMain(['health'], io)).toBe(1);
    expect(err[0]).toMatch(/^unhealthy: bad health file/);
    const now = Date.now();
    await writeFile(path, JSON.stringify(state({ updated_at: iso(now), state_since: iso(now - 5000) })));
    expect(await nodeMain(['health'], io)).toBe(0);
    expect(out[0]).toMatch(/^healthy: connected to the master since /);
    expect(await nodeMain(['health', '--x'], io)).toBe(2);
  });
});
