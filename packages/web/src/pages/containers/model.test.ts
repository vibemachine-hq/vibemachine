// Containers tab model (task 182): grouping, current images, ports, orphan labels, prune sizes.
import { describe, expect, it } from 'vitest';
import {
  silentNodes,
  bytes,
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
