// Removing the node from its machine (task VM-275): the plan, the wipe and the removal of its own container, with a
// fake Docker engine and file system; the teardown order of main's removeNode.
import { describe, expect, it } from 'vitest';
import { removeNode } from './main.js';
import { SelfRemover, VOLUME_HELPER_SCRIPT, publicPlan, type SelfRemovePlan } from './self-remove.js';

type Call = { method: string; path: string; body?: Record<string, unknown> };

function fakeDocker(inspect: Record<string, unknown> | Error, calls: Call[] = []) {
  return {
    calls,
    json: <T>(method: string, path: string, body?: unknown): Promise<T> => {
      calls.push({ method, path, ...(body ? { body: body as Record<string, unknown> } : {}) });
      if (method === 'GET' && path.endsWith('/json')) {
        return inspect instanceof Error ? Promise.reject(inspect) : Promise.resolve(inspect as T);
      }
      if (method === 'POST' && path.startsWith('/containers/create')) return Promise.resolve({ Id: 'HELPER1' } as T);
      return Promise.resolve({} as T);
    },
  };
}

const container = {
  Id: 'abc123def4567890',
  Name: '/vibem-node',
  Image: 'sha256:node-image',
  Config: { Image: 'vibemachine:dev', Labels: {} },
  Mounts: [
    {
      Type: 'volume',
      Name: 'vibem-node-data',
      Source: '/var/lib/docker/volumes/vibem-node-data/_data',
      Destination: '/data',
    },
    { Type: 'volume', Name: 'shared-cache', Source: '/x', Destination: '/cache' },
    { Type: 'bind', Source: '/run/docker.sock', Destination: '/var/run/docker.sock' },
    { Type: 'bind', Source: '/var/lib/vibemachine/node', Destination: '/var/lib/vibemachine/node' },
  ],
};

const base = {
  dataDir: '/var/lib/vibemachine/node',
  extraPaths: ['/data/.config/vibemachine/node.json', '/data/spool'],
};

describe('SelfRemover.plan (task VM-275)', () => {
  it('a container: its name, only vibem- volumes, the socket source; notes for what stays', async () => {
    const r = new SelfRemover({ ...base, selfContainer: 'abc123def456', docker: fakeDocker(container) });
    const plan = await r.plan(true);
    expect(plan).toMatchObject({
      container: 'vibem-node',
      volumes: ['vibem-node-data'],
      data_dir: '/var/lib/vibemachine/node',
      containerId: 'abc123def4567890',
      image: 'sha256:node-image',
      socketSource: '/run/docker.sock',
    });
    expect(plan.notes).toEqual([
      'volume shared-cache stays (only vibem- volumes are removed)',
      'Docker images stay on the machine (docker image prune -a there frees them)',
    ]);
    expect(publicPlan(plan)).toEqual({
      container: 'vibem-node',
      volumes: ['vibem-node-data'],
      data_dir: '/var/lib/vibemachine/node',
      notes: plan.notes,
    });
    // Without a wipe no volume goes.
    expect((await r.plan(false)).volumes).toEqual([]);
  });

  it('a compose node says its project stays; no socket mount keeps the volumes', async () => {
    const compose = {
      ...container,
      Config: { Labels: { 'com.docker.compose.project': 'vibem-node' } },
      Mounts: container.Mounts.filter((m) => m.Destination !== '/var/run/docker.sock'),
    };
    const plan = await new SelfRemover({ ...base, selfContainer: 'x', docker: fakeDocker(compose) }).plan(true);
    expect(plan.volumes).toEqual([]);
    expect(plan.notes).toContain(
      'volumes vibem-node-data stay: no Docker socket mount to remove them after the container',
    );
    expect(plan.notes).toContain(
      'its compose project vibem-node stays defined (docker compose -p vibem-node down there tidies it)',
    );
  });

  it('a native install and an unknown container stop and exit with a note', async () => {
    const native = await new SelfRemover({ ...base, selfContainer: null }).plan(true);
    expect(native).toMatchObject({ container: null, volumes: [], containerId: null });
    expect(native.notes[0]).toMatch(/^not in a container: the node stops and exits; disable its service/);
    const lost = await new SelfRemover({
      ...base,
      selfContainer: 'gone',
      docker: fakeDocker(new Error('no such container')),
    }).plan(true);
    expect(lost.container).toBeNull();
    expect(lost.notes[0]).toBe(
      'its own container was not found (no such container): the node stops and exits; remove the container on the machine',
    );
  });
});

describe('SelfRemover.wipe and removeContainer (task VM-275)', () => {
  it('deletes the data dir contents (not the mount point), the config and the spool; reports failures', async () => {
    const removed: string[] = [];
    const logs: string[] = [];
    const r = new SelfRemover({
      ...base,
      selfContainer: null,
      log: (m) => logs.push(m),
      fs: {
        readdir: () => Promise.resolve(['accounts', 'workspaces', 'tools']),
        rm: (p) => (p.endsWith('/tools') ? Promise.reject(new Error('EACCES')) : (removed.push(p), Promise.resolve())),
      },
    });
    expect(await r.wipe()).toEqual(['/var/lib/vibemachine/node/tools: EACCES']);
    expect(removed).toEqual([
      '/var/lib/vibemachine/node/accounts',
      '/var/lib/vibemachine/node/workspaces',
      '/data/.config/vibemachine/node.json',
      '/data/spool',
    ]);
    expect(logs).toEqual(['wipe: /var/lib/vibemachine/node/tools: EACCES']);
  });

  it('starts the volume helper, clears the restart policy, then force-deletes its own container', async () => {
    const docker = fakeDocker(container);
    const r = new SelfRemover({ ...base, selfContainer: 'abc123def456', docker });
    const plan = await r.plan(true);
    docker.calls.length = 0;
    await r.removeContainer(plan);
    expect(docker.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE /containers/vibem-node-wipe-abc123def456?force=1',
      'POST /containers/create?name=vibem-node-wipe-abc123def456',
      'POST /containers/HELPER1/start',
      'POST /containers/abc123def4567890/update',
      'DELETE /containers/abc123def4567890?force=1',
    ]);
    const helper = docker.calls[1]!.body!;
    expect(helper).toMatchObject({
      Image: 'sha256:node-image',
      Entrypoint: ['node', '-e', VOLUME_HELPER_SCRIPT],
      Env: ['VIBEM_SELF=abc123def4567890', 'VIBEM_VOLUMES=["vibem-node-data"]'],
      HostConfig: {
        AutoRemove: true,
        Binds: ['/run/docker.sock:/var/run/docker.sock'],
        NetworkMode: 'none',
        Memory: 64 * 1024 * 1024,
        CapDrop: ['ALL'],
        RestartPolicy: { Name: 'no' },
      },
    });
    expect(docker.calls[3]!.body).toEqual({ RestartPolicy: { Name: 'no' } });
    // The helper script is valid JavaScript.
    expect(() => new Function('require', 'process', VOLUME_HELPER_SCRIPT)).not.toThrow();
  });

  it('no volumes: no helper; a native node: nothing to remove', async () => {
    const docker = fakeDocker(container);
    const r = new SelfRemover({ ...base, selfContainer: 'abc123def456', docker });
    const plan = await r.plan(false);
    docker.calls.length = 0;
    await r.removeContainer(plan);
    expect(docker.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /containers/abc123def4567890/update',
      'DELETE /containers/abc123def4567890?force=1',
    ]);
    const native = new SelfRemover({ ...base, selfContainer: null, docker });
    docker.calls.length = 0;
    await native.removeContainer(await native.plan(true));
    expect(docker.calls).toEqual([]);
  });
});

describe('removeNode (task VM-275)', () => {
  it('kills the runs, reaps their containers, drains, wipes, then removes the container — in that order', async () => {
    const steps: string[] = [];
    const runs = {
      activeRuns: () => ['R1', 'R2'],
      stop: (id: string, _reason: string, kill?: boolean) => (
        steps.push(`stop ${id} kill=${kill}`),
        Promise.resolve(true)
      ),
      reapOrphans: () => (steps.push('reap'), Promise.resolve([])),
      drain: () => (steps.push('drain'), Promise.resolve()),
    };
    const remover = {
      wipe: () => (steps.push('wipe'), Promise.resolve([])),
      removeContainer: () => (steps.push('remove container'), Promise.resolve()),
    };
    const plan = { data_dir: '/d' } as SelfRemovePlan;
    await removeNode(runs, remover, plan, true, () => undefined);
    expect(steps).toEqual(['stop R1 kill=true', 'stop R2 kill=true', 'reap', 'drain', 'wipe', 'remove container']);
    steps.length = 0;
    await removeNode({ ...runs, activeRuns: () => [] }, remover, plan, false, () => undefined);
    expect(steps).toEqual(['reap', 'drain', 'remove container']);
  });
});
