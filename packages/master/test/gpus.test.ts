// GPU requests (task VM-271, SPEC §4.8): owner share settings (exclusive | shared, max_shared_runs), the run's GPU
// request (task requirement over config), the GPUs a node can give (pickGpus) and their locks (acquireGpus/release).
import type { Device, DiscoveredDevice, GpuInfo, Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { describeGpuRequest, DeviceService, pickGpus, runGpuRequest } from '../src/nodes/devices.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let node: Node;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'gpu-box', arch: 'amd64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const info = (over: Partial<GpuInfo> = {}): GpuInfo => ({
  vendor: 'nvidia',
  model: 'RTX 4070',
  vram_mb: 12282,
  driver: '550.54',
  index: 0,
  unavailable: null,
  ...over,
});

const gpu = (index: number, over: Partial<GpuInfo> = {}): DiscoveredDevice => ({
  kind: 'gpu',
  match: { vendor: '10de', product: '2786', path: `0000:0${index + 1}:00.0` },
  name: `NVIDIA ${index}`,
  dev_path: `/dev/dri/renderD${128 + index}`,
  gpu: info({ index, ...over }),
});

const call = async (method: 'GET' | 'PATCH', url: string, payload?: object) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as never };
};

/** Registers the GPUs, exposed for every project. */
function setup(found: DiscoveredDevice[], active: Set<string>): { svc: DeviceService; gpus: Device[] } {
  const svc = new DeviceService({ repos: db.repos, runActive: (id) => active.has(id) });
  svc.sync(node.id, found);
  for (const d of db.repos.devices.list(node.id)) {
    db.repos.devices.update(d.id, { expose: true, all_projects: true });
  }
  return { svc, gpus: db.repos.devices.list(node.id) };
}

const project = () => db.repos.projects.create({ slug: 'ml', name: 'ML' });
const run = (projectId: string) =>
  db.repos.runs.create({ project_id: projectId, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' }).id;

describe('GPU requests (VM-271)', () => {
  it('the run asks for the largest task requirement, else the config', () => {
    const cfg = { count: 1 };
    expect(runGpuRequest([undefined, { requirements: null }], cfg)).toEqual(cfg);
    expect(runGpuRequest([{ requirements: {} }], null)).toBeNull();
    expect(
      runGpuRequest(
        [
          { requirements: { gpu: { count: 1, min_vram_mb: 8000 } } },
          { requirements: { gpu: { count: 1, vram_mb: 16000 } } },
          { requirements: { gpu: { count: 1 } } },
        ],
        { count: 4 },
      ),
    ).toEqual({ count: 1, vram_mb: 16000 });
    expect(describeGpuRequest({ count: 2, vendor: 'amd', min_vram_mb: 8192 })).toBe('2 amd GPUs with ≥ 8192 MB VRAM');
    expect(describeGpuRequest({ count: 1 })).toBe('1 GPU');
  });

  it('picks exposed, allowed, usable GPUs of the vendor and VRAM; says why a node cannot give them', () => {
    const p = project();
    const { gpus } = setup([gpu(1), gpu(0, { vram_mb: 8188 }), gpu(2, { vendor: 'amd', model: 'RX 7600' })], new Set());
    const pick = (req: Parameters<typeof pickGpus>[1], all: Device[] = db.repos.devices.list(node.id)) =>
      pickGpus(all, req, p.id, null);
    // Index order.
    expect('picked' in pick({ count: 2 }) && pick({ count: 2 })).toMatchObject({
      picked: [{ gpu: { index: 0 } }, { gpu: { index: 1 } }],
    });
    expect(pick({ count: 1, vendor: 'nvidia', min_vram_mb: 10_000 })).toMatchObject({
      picked: [{ gpu: { index: 1 } }],
    });
    expect(pick({ count: 2, vendor: 'nvidia', min_vram_mb: 10_000 })).toEqual({
      short: 'needs 2 nvidia GPUs with ≥ 10000 MB VRAM: 1 of 2 GPUs too little VRAM',
    });
    expect(pick({ count: 2, vendor: 'amd' })).toEqual({ short: 'needs 2 amd GPUs: 2 of 3 GPUs not amd' });
    expect(pick({ count: 4 })).toEqual({ short: 'needs 4 GPUs: the node has only 3 GPUs' });
    expect(pick({ count: 1 }, [])).toEqual({ short: 'needs 1 GPU: the node has no GPU' });
    // Unusable on this node (no nvidia runtime): the reason is named.
    const amd = gpus.find((d) => d.gpu?.vendor === 'amd')!;
    db.repos.devices.update(amd.id, { gpu: info({ vendor: 'amd', index: 2, unavailable: 'no /sys/class/kfd' }) });
    expect(pick({ count: 1, vendor: 'amd' })).toEqual({
      short: 'needs 1 amd GPU: 1 of 1 GPU unusable here (no /sys/class/kfd)',
    });
    // Not allowed for the project / not exposed / unplugged.
    db.repos.devices.update(amd.id, { all_projects: false });
    expect(pick({ count: 3 })).toEqual({ short: 'needs 3 GPUs: 1 of 3 GPUs not allowed for this project' });
    db.repos.devices.update(amd.id, { all_projects: true, expose: false });
    expect(pick({ count: 3 })).toEqual({ short: 'needs 3 GPUs: 1 of 3 GPUs not exposed' });
    db.repos.devices.update(amd.id, { expose: true, connected: false, dev_path: null });
    expect(pick({ count: 3 })).toEqual({ short: 'needs 3 GPUs: 1 of 3 GPUs not plugged in' });
  });

  it('exclusive GPUs lock for one run; shared ones take up to max_shared_runs; ended runs free them', () => {
    const p = project();
    const [R1, R2, R3] = [run(p.id), run(p.id), run(p.id)];
    const active = new Set([R1!, R2!, R3!]);
    const { svc, gpus } = setup([gpu(0)], active);
    const g = gpus[0]!;
    expect(svc.acquireGpus(R1!, node.id, { count: 1 }, p.id)).toEqual([
      { path: '/dev/dri/renderD128', kind: 'gpu', label: 'gpu0', protect: 'none', gpu: { vendor: 'nvidia', index: 0 } },
    ]);
    expect(db.repos.devices.get(g.id)!.lock_run_id).toBe(R1);
    expect(() => svc.acquireGpus(R2!, node.id, { count: 1 }, p.id)).toThrow(
      new RegExp(`no GPU for the run on gpu-box: needs 1 GPU: none free \\(gpu0 in use by run ${R1}\\)`),
    );
    // The same run again (resume) keeps it; no request = nothing.
    expect(svc.acquireGpus(R1!, node.id, { count: 1 }, p.id)).toHaveLength(1);
    expect(svc.acquireGpus(R2!, node.id, null, p.id)).toEqual([]);
    svc.release(R1!);
    expect(db.repos.devices.get(g.id)!.lock_run_id).toBeNull();

    // Shared by two: a third waits until one ends; a stale entry (ended without release) does not count.
    db.repos.devices.update(g.id, { share: 'shared', max_shared_runs: 2 });
    svc.acquireGpus(R1!, node.id, { count: 1 }, p.id);
    svc.acquireGpus(R2!, node.id, { count: 1 }, p.id);
    expect(db.repos.devices.get(g.id)!.shared_run_ids).toEqual([R1, R2]);
    expect(db.repos.devices.get(g.id)!.lock_run_id).toBeNull();
    expect(() => svc.acquireGpus(R3!, node.id, { count: 1 }, p.id)).toThrow(/gpu0 shared by 2\/2 runs/);
    active.delete(R1!);
    svc.acquireGpus(R3!, node.id, { count: 1 }, p.id);
    expect(db.repos.devices.get(g.id)!.shared_run_ids).toEqual([R2, R3]);
    svc.release(R2!);
    expect(db.repos.devices.get(g.id)!.shared_run_ids).toEqual([R3]);
  });

  it('the owner sets share and max_shared_runs on GPUs only', async () => {
    const { gpus } = setup([gpu(0)], new Set());
    db.repos.devices.create({ node_id: node.id, kind: 'serial', match: { vendor: '1', product: '2', serial: 'x' } });
    const res = await call('PATCH', `/nodes/gpu-box/devices/${gpus[0]!.id}`, { share: 'shared', max_shared_runs: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ share: 'shared', max_shared_runs: 3, shared_run_ids: [] });
    const ev = db.repos.events.list().filter((e) => e.type === 'device.updated');
    expect(ev.at(-1)!.summary).toContain('shared by up to 3 runs');
    expect((await call('PATCH', `/nodes/gpu-box/devices/serial`, { share: 'shared' })).status).toBe(400);
    // `exclusive` (vibem device set --exclusive|--shared) says the same on a GPU.
    expect((await call('PATCH', `/nodes/gpu-box/devices/gpu`, { exclusive: true })).body).toMatchObject({
      share: 'exclusive',
      exclusive: true,
    });
    expect((await call('PATCH', `/nodes/gpu-box/devices/gpu`, { exclusive: false })).body).toMatchObject({
      share: 'shared',
      exclusive: false,
    });
    expect((await call('PATCH', `/nodes/gpu-box/devices/gpu`, { max_shared_runs: 0 })).status).toBe(400);
    expect(
      (await call('PATCH', `/nodes/gpu-box/devices/gpu`, { share: 'exclusive', max_shared_runs: null })).body,
    ).toMatchObject({ share: 'exclusive', max_shared_runs: null });
  });
});

describe('GPU runs on the host runtime (VM-272)', () => {
  it('are refused with 409 runtime_gpu: the host runtime has no GPU passthrough', async () => {
    const p = project();
    db.repos.projects.update(p.id, {
      config_overrides: {
        runtime: { dev: 'host' },
        network: { dev: { policy: 'full' } },
        resources: { limits: { gpu: { count: 1 } } },
      },
    } as never);
    db.repos.repos.create({ project_id: p.id, name: 'workspace', role: 'workspace', remote: '/tmp/none' } as never);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/ml/runs',
      headers: { authorization: `Bearer ${owner}` },
      payload: { mode: 'dev' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: {
        message: expect.stringMatching(/runtime host, which cannot pass GPUs into a run.*resources\.limits\.gpu/),
        details: { reason: 'runtime_gpu', runtime: 'host' },
      },
    });
  });
});
