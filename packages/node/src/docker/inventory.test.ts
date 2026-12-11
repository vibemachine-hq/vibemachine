import { describe, expect, it } from 'vitest';
import { NodeInventory } from '@vibem/shared';
import { collectInventory, type InventoryEngine } from './inventory.js';

const responses: Record<string, unknown> = {
  '/containers/json?all=1': [
    {
      Id: 'c1',
      Names: ['/vibem-run-01jabc'],
      Image: 'vibem-proj-demo:abc',
      ImageID: 'sha256:img1',
      State: 'running',
      Status: 'Up 3 minutes',
      Created: 1_764_000_000,
      Ports: [
        { PrivatePort: 3000, PublicPort: 3101, IP: '127.0.0.1', Type: 'tcp' },
        { PrivatePort: 9229, Type: 'tcp' },
      ],
      Labels: {
        'vibem.managed': 'true',
        'vibem.kind': 'run',
        'vibem.project': '01JPROJECT0000000000000000',
        'vibem.run': '01JABC',
      },
    },
    { Id: 'c2abcdef1234567', Names: null, Image: 'postgres:16', ImageID: 'sha256:img2', State: 'exited', Labels: null },
  ],
  '/images/json': [
    {
      Id: 'sha256:img1',
      RepoTags: ['vibem-proj-demo:abc', 'vibem-proj-demo:latest'],
      RepoDigests: ['reg.example/vibem-proj-demo@sha256:' + 'a'.repeat(64)],
      Created: 1_764_000_000,
      Size: 512 * 1024 * 1024,
      Labels: { 'vibem.managed': 'true', 'vibem.kind': 'image_build', 'vibem.project': '01JPROJECT0000000000000000' },
    },
    { Id: 'sha256:img3', RepoTags: ['<none>:<none>'], Created: 1_700_000_000, Size: 10, Labels: null },
  ],
  '/volumes': {
    Volumes: [
      { Name: 'vibem-dev-data', Driver: 'local', CreatedAt: '2026-11-25T10:00:00+00:00', Labels: null },
      {
        Name: 'vibem-cache-demo',
        Driver: 'local',
        CreatedAt: 'garbage',
        Labels: { 'vibem.managed': 'true', 'vibem.project': '01JPROJECT0000000000000000' },
      },
    ],
  },
  '/networks': [{ Id: 'n1', Name: 'bridge', Driver: 'bridge', Labels: {} }],
};

const fakeEngine = (fail = false): InventoryEngine => ({
  json: <T>(method: string, path: string) => {
    expect(method).toBe('GET');
    if (fail) return Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
    return Promise.resolve(responses[path] as T);
  },
});

describe('collectInventory (task 180)', () => {
  it('maps containers, images, volumes and networks with ownership from the vibem.* labels', async () => {
    const inv = await collectInventory(fakeEngine(), () => new Date('2026-11-25T12:00:00Z'));
    expect(NodeInventory.parse(inv)).toEqual(inv);
    expect(inv.collected_at).toBe('2026-11-25T12:00:00.000Z');
    expect(inv.error).toBeNull();
    const [run, other] = inv.containers;
    expect(run).toMatchObject({
      name: 'vibem-run-01jabc',
      state: 'running',
      managed: true,
      kind: 'run',
      project_id: '01JPROJECT0000000000000000',
      run_id: '01JABC',
      ports: [
        { private: 3000, public: 3101, ip: '127.0.0.1', type: 'tcp' },
        { private: 9229, public: null, ip: null, type: 'tcp' },
      ],
    });
    expect(other).toMatchObject({ name: 'c2abcdef1234', managed: false, kind: null, project_id: null, run_id: null });
    expect(inv.images[0]).toMatchObject({
      managed: true,
      kind: 'image_build',
      containers: 1,
      size_bytes: 512 * 1024 * 1024,
    });
    expect(inv.images[0]?.digests).toEqual(['reg.example/vibem-proj-demo@sha256:' + 'a'.repeat(64)]);
    expect(inv.images[1]).toMatchObject({ tags: [], digests: [], managed: false, containers: 0 });
    expect(inv.volumes.map((v) => [v.name, v.managed, v.created_at])).toEqual([
      ['vibem-dev-data', false, '2026-11-25T10:00:00.000Z'],
      ['vibem-cache-demo', true, null],
    ]);
    expect(inv.networks).toEqual([
      { id: 'n1', name: 'bridge', driver: 'bridge', labels: {}, managed: false, project_id: null, kind: null },
    ]);
  });

  it('reports an unreachable engine as an error with empty lists', async () => {
    const inv = await collectInventory(fakeEngine(true));
    expect(NodeInventory.parse(inv)).toEqual(inv);
    expect(inv).toMatchObject({ containers: [], images: [], volumes: [], networks: [], truncated: false });
    expect(inv.error).toMatch(/docker\.sock/);
  });
});
