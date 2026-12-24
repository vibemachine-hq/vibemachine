// Containers tab model (task 182): grouping, current images, ports, orphan labels, prune sizes.
import { describe, expect, it } from 'vitest';
import {
  silentNodes,
  bytes,
  containerTitle,
  shortImage,
  stateLine,
  currentImageIds,
  groupContainers,
  orphanLabel,
  portsLabel,
  pruneFrees,
  summary,
  type CContainer,
  type CImage,
} from './model.js';

const c = (over: Partial<CContainer>): CContainer =>
  ({
    id: 'c',
    name: 'c',
    image: 'img',
    state: 'running',
    status: 'Up 1 minute',
    created_at: '2026-11-26T10:00:00.000Z',
    ports: [],
    labels: {},
    managed: true,
    project_id: 'P',
    kind: 'run',
    run_id: null,
    orphan: null,
    node_id: 'N1',
    node_name: 'pi',
    ...over,
  }) as CContainer;

const img = (over: Partial<CImage>): CImage =>
  ({
    id: 'sha256:aaa',
    tags: [],
    size_bytes: 100,
    created_at: '2026-11-26T10:00:00.000Z',
    containers: 0,
    labels: {},
    managed: true,
    project_id: 'P',
    kind: 'image_build',
    node_id: 'N1',
    node_name: 'pi',
    ...over,
  }) as CImage;

describe('containers model (task 182)', () => {
  it('groups by kind in DESIGN order, unknown kinds as Other and unmanaged last; running first', () => {
    const groups = groupContainers([
      c({ id: '1', kind: 'test_stack', state: 'exited' }),
      c({ id: '2', kind: 'run', state: 'exited', created_at: '2026-11-26T12:00:00.000Z' }),
      c({ id: '3', kind: 'run', state: 'running' }),
      c({ id: '4', kind: 'weird' }),
      c({ id: '5', managed: false, kind: null }),
    ]);
    expect(groups.map((g) => g.key)).toEqual(['run', 'test_stack', 'other', 'unmanaged']);
    expect(groups[0]!.items.map((x) => x.id)).toEqual(['3', '2']);
  });

  it('marks the newest managed image of each project per node as current', () => {
    const ids = currentImageIds([
      img({ id: 'old', created_at: '2026-11-25T10:00:00.000Z' }),
      img({ id: 'new', created_at: '2026-11-26T10:00:00.000Z' }),
      img({ id: 'other-node', node_id: 'N2', created_at: '2026-11-20T10:00:00.000Z' }),
      img({ id: 'base', managed: false, project_id: null }),
    ]);
    expect([...ids].sort()).toEqual(['N1|new', 'N2|other-node']);
  });

  it('labels ports, sizes and orphans', () => {
    expect(
      portsLabel([
        { private: 5432, public: null, ip: null, type: 'tcp' },
        { private: 3000, public: 3000, ip: '0.0.0.0', type: 'tcp' },
        { private: 3000, public: 3000, ip: '::', type: 'tcp' },
      ]),
    ).toEqual(['3000→3000/tcp', '5432/tcp']);
    expect(bytes(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(bytes(350 * 1024 ** 2)).toBe('350 MB');
    expect(bytes(1015 * 1024 ** 2)).toBe('1.0 GB');
    const now = Date.parse('2026-11-26T10:00:00.000Z');
    const orphan = {
      reason: 'run_ended' as const,
      since: '2026-11-26T09:55:00.000Z',
      stop_at: '2026-11-26T10:05:00.000Z',
      stopped_at: null,
      stop_error: null,
    };
    expect(orphanLabel(c({ orphan }), now)).toBe('orphaned · auto-stop in 5 min');
    expect(orphanLabel(c({ orphan, state: 'exited' }), now)).toBe('orphaned');
    expect(orphanLabel(c({ orphan: { ...orphan, stop_error: 'boom' } }), now)).toBe('orphaned · stop failed');
    expect(orphanLabel(c({}), now)).toBeNull();
  });

  it('sums the summary and the bytes a prune frees', () => {
    const d = {
      containers: [c({ state: 'running' }), c({ id: '2', state: 'exited', orphan: null })],
      images: [img({ id: 'a', size_bytes: 1000 }), img({ id: 'b', size_bytes: 500 })],
      volumes: [],
    };
    expect(summary(d)).toMatchObject({ running: 1, containers: 2, images: 2, imageBytes: 1500, volumes: 0 });
    expect(
      pruneFrees(
        [
          { kind: 'image', target: 'b', name: 'b', reason: 'dangling' },
          { kind: 'container', target: '2', name: '2', reason: 'run exited' },
        ],
        d,
      ),
    ).toBe(500);
  });

  it('silent nodes: unreachable or stale ones and nodes that cannot read Docker, by name (VM-412)', () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    const hb = (agoMs: number) => ({ at: new Date(now - agoMs).toISOString() }) as never;
    const docker = {
      code: 'docker_unavailable',
      severity: 'error',
      title: '',
      message: '',
      since: null,
      fix: null,
    } as const;
    const nodes = [
      { id: 'a', name: 'zeta', status: 'ready' as const, last_heartbeat: hb(10_000), problems: [] },
      { id: 'b', name: 'pi5', status: 'unreachable' as const, last_heartbeat: hb(420_000) },
      { id: 'c', name: 'live', status: 'ready' as const, last_heartbeat: hb(5_000), problems: [docker] },
      { id: 'd', name: 'stale', status: 'ready' as const, last_heartbeat: hb(300_000) },
      { id: 'e', name: 'never', status: 'ready' as const, last_heartbeat: null },
    ];
    expect(silentNodes(nodes, now).map((n) => `${n.name} ${n.reason}`)).toEqual([
      'live cannot read Docker',
      'never is unreachable',
      'pi5 is unreachable',
      'stale is unreachable',
    ]);
    expect(silentNodes(nodes, now).find((n) => n.name === 'pi5')?.lastSeen).toBe(new Date(now - 420_000).toISOString());
  });
});

describe('container rows (VM-2808)', () => {
  const RUN = '01MAGBCH10NRDKRWP71M9J3MBX';
  const title = (over: Partial<CContainer>, task?: { key: string; title: string }) => {
    const t = containerTitle(c(over), task);
    return t.detail ? `${t.main} | ${t.detail}` : t.main;
  };

  it('names: task, short run id, compose service, MCP server, else what the group title does not say', () => {
    expect(title({ run_id: RUN }, { key: 'VM-1', title: 'Fix it' })).toBe('VM-1 Fix it | 1m9j3mbx');
    expect(title({ run_id: RUN })).toBe('run 1m9j3mbx');
    expect(title({ name: `vibem-run-${RUN.toLowerCase()}` })).toBe('run 1m9j3mbx');
    expect(title({ name: 'vibem-controller-shop', kind: 'controller' })).toBe('shop');
    expect(title({ name: 'shop-web-1', kind: 'test_stack' })).toBe('shop-web-1');
    const labels = { 'com.docker.compose.service': 'web', 'com.docker.compose.project': 'shop' };
    expect(title({ name: 'shop-web-1', kind: 'test_stack', labels })).toBe('web | shop');
    // A run's test stack is named by its service, not by the run.
    expect(title({ name: 'shop-web-2', kind: 'test_stack', run_id: RUN, labels })).toBe('web 2 | shop');
    expect(title({ name: 'x', kind: 'mcp_sidecar', labels: { 'vibem.mcp': 'context7' } })).toBe('context7');
  });

  it('images: the last part and the tag', () => {
    const short = (i: string) => Object.values(shortImage(i)).join('');
    expect(short('ghcr.io/vibemachine-hq/vibemachine-run:0.5.4')).toBe('vibemachine-run:0.5.4');
    expect(short(`registry.example.com:5000/team/pg:16@sha256:${'a'.repeat(64)}`)).toBe('pg:16');
    expect(short('registry.example.com:5000/team/pg')).toBe('pg');
    expect(short(`node@sha256:${'ab'.repeat(32)}`)).toBe('node@abababababab');
    expect(short(`sha256:${'ab'.repeat(32)}`)).toBe('abababababab');
  });

  it('state: how long it is up; the health only when it is not healthy', () => {
    const line = (state: string, status: string) => {
      const s = stateLine({ state, status });
      return `${s.tone} ${s.text}`;
    };
    expect(line('running', 'Up 42 minutes (healthy)')).toBe('green 42 min');
    expect(line('running', 'Up About an hour')).toBe('green 1 h');
    expect(line('running', 'Up Less than a second')).toBe('green 1 s');
    expect(line('running', 'Up 3 days (unhealthy)')).toBe('red 3 d · unhealthy');
    expect(line('running', 'Up 5 seconds (health: starting)')).toBe('yellow 5 s · starting');
    expect(line('running', '')).toBe('green running');
    expect(line('exited', 'Exited (1) 12 minutes ago')).toBe('gray exited (1) · 12 min');
    expect(line('exited', 'Exited (0) 2 weeks ago')).toBe('gray exited · 2 wk');
    expect(line('paused', 'Up 5 minutes (Paused)')).toBe('yellow paused · 5 min');
    expect(line('created', 'Created')).toBe('yellow created');
  });
});
