// Containers tab and node Docker section (task 182): grouped containers with actions, orphan flag, images, volumes,
// unmanaged read-only group.
import { boardData, boardKey } from '../board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NodeInventoryView, Project, ProjectContainers } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ContainersPanel, splitMiddle } from './ContainersPanel.js';
import { containersKey } from './NodeDockerLine.js';

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const at = '2026-11-26T10:00:00.000Z';
const on = { node_id: 'N1', node_name: 'pi' };
const ctr = {
  image: 'vibemachine-run:dev',
  created_at: at,
  ports: [],
  managed: true,
  project_id: P,
  orphan: null,
  run_id: null,
  ...on,
};
const data = {
  containers: [
    {
      ...ctr,
      id: 'c1',
      name: 'vibem-run-01jrun',
      state: 'running',
      status: 'Up 3 minutes',
      kind: 'run',
      run_id: '01JRUN000000000000000ABCDE',
      labels: { 'vibem.created_by': 'system' },
    },
    {
      ...ctr,
      id: 'c2',
      name: 'shop-db-1',
      image: 'postgres:16',
      state: 'running',
      status: 'Up 2 hours',
      kind: 'test_stack',
      ports: [{ private: 5432, public: 5432, ip: '0.0.0.0', type: 'tcp' }],
      labels: { 'vibem.created_by': 'agent' },
      orphan: {
        reason: 'run_ended',
        since: at,
        stop_at: new Date(Date.now() + 8 * 60_000).toISOString(),
        stopped_at: null,
        stop_error: null,
      },
    },
  ],
  images: [
    {
      id: 'sha256:abcdef1234567890',
      tags: ['vibem-proj-shop:3'],
      size_bytes: 1.4 * 1024 ** 3,
      created_at: at,
      containers: 1,
      labels: {},
      managed: true,
      project_id: P,
      kind: 'image_build',
      ...on,
    },
  ],
  volumes: [
    {
      name: 'vibem-ts-shop-db',
      driver: 'local',
      created_at: at,
      labels: {},
      managed: true,
      project_id: P,
      kind: 'test_stack',
      ...on,
    },
  ],
} as unknown as ProjectContainers;

const node = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  status: 'ready',
  last_heartbeat: { at: new Date().toISOString() },
  problems: [],
  ...extra,
});
const READY = [node('N1', 'pi')];

function render(el: React.ReactElement, key: readonly unknown[], value: unknown, nodes: unknown[] = READY) {
  const c = new QueryClient();
  c.setQueryData(key, value);
  // The project view asks the node list too (VM-412).
  c.setQueryData(['nodes', 'list'], nodes);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/">{el}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('containers panel (task 182)', () => {
  it('project: summary, groups by kind, orphan pill, actions, images with current pill, volumes', () => {
    const html = render(<ContainersPanel project={project} />, containersKey({ project }), data);
    expect(html).toContain('2 running · 2 containers · 1 image (1.4 GB) · 1 volume');
    expect(html).toContain('1 orphaned');
    expect(html).toContain('Runs · 1');
    expect(html).toContain('Test stacks · 1');
    expect(html).toContain('orphaned · auto-stop in 8 min');
    // Ports: `/tcp` on hover only.
    expect(html).toContain('title="5432→5432/tcp">5432→5432<');
    // Two worded buttons and a menu per row, no red button and no main button that deletes (VM-2808).
    expect(html).toMatch(/aria-label="Logs of shop-db-1"[^>]*>Logs</);
    expect(html).toMatch(/aria-label="Terminal in shop-db-1"[^>]*>Terminal</);
    expect(html).toContain('aria-label="More actions for vibem-run-01jrun"');
    expect(html).not.toContain('border-red');
    expect(html).not.toContain('bg-ac');
    // Column titles all in one style.
    expect(html.slice(0, html.indexOf('</thead>'))).not.toContain('uppercase');
    expect(html).toContain('/projects/shop/runs/01JRUN000000000000000ABCDE');
    expect(html).toContain('vibem-proj-shop:3');
    expect(html).toContain('>current<');
    expect(html).toContain('vibem-ts-shop-db');
    expect(html).toContain('>Clean up…</button>');
  });

  it('a run container is named by its task, a compose one by its service; the full name on hover (VM-2808)', () => {
    const c = new QueryClient();
    const run = '01JRUN000000000000000ABCDE';
    c.setQueryData(containersKey({ project }), {
      ...data,
      containers: [
        data.containers[0],
        {
          ...data.containers[1],
          name: 'shop-e2e-db-2',
          labels: { 'com.docker.compose.service': 'db', 'com.docker.compose.project': 'shop-e2e' },
        },
      ],
    });
    c.setQueryData(['nodes', 'list'], READY);
    c.setQueryData(['runs', 'container-tasks', P, run], [{ id: run, task_ids: ['T1', 'T2'] }]);
    c.setQueryData(
      boardKey(P),
      boardData([
        { id: 'T1', key: 'SH-1', title: 'Old task' },
        { id: 'T2', key: 'SH-2', title: 'Fix the cart' },
      ] as never),
    );
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/">
          <ContainersPanel project={project} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('title="SH-2 Fix the cart · vibem-run-01jrun · created by system"');
    expect(html).toContain('>SH-2 Fix the cart<');
    expect(html).toContain('title="db 2 · shop-e2e-db-2"');
    expect(html).toContain('>shop-e2e<');
  });

  it('node: unmanaged containers are a read-only group; the menu has only Details (VM-2849)', () => {
    const view = {
      node_id: 'N1',
      node_name: 'pi',
      received_at: at,
      inventory: {
        collected_at: at,
        containers: [
          { ...data.containers[0] },
          {
            id: 'u1',
            name: 'other-app',
            image: 'node:22',
            state: 'running',
            status: 'Up 5 days',
            created_at: at,
            ports: [],
            labels: {},
            managed: false,
            project_id: null,
            kind: null,
            run_id: null,
          },
        ],
        images: [],
        volumes: [],
        networks: [],
        truncated: false,
        error: null,
      },
    } as unknown as NodeInventoryView;
    const html = render(<ContainersPanel nodeId="N1" />, containersKey({ nodeId: 'N1' }), {
      containers: view.inventory!.containers.map((x) => ({ ...x, ...on })),
      images: [],
      volumes: [],
      receivedAt: at,
      error: null,
    });
    expect(html).toContain('Unmanaged (read-only) · 1');
    expect(html).toContain('aria-label="Logs of other-app"');
    expect(html).toContain('More actions for other-app');
    expect(html).toContain('reported');
  });

  it('capped lists read as lower bounds (task 365)', () => {
    const volumes = Array.from({ length: 500 }, (_, i) => ({ ...data.volumes[0]!, name: `v${i}` }));
    const exited = { ...data.containers[0]!, id: 'c9', name: 'vibem-run-old', state: 'exited', status: 'Exited (0)' };
    const html = render(<ContainersPanel nodeId="N1" />, containersKey({ nodeId: 'N1' }), {
      containers: [exited],
      images: [],
      volumes,
      receivedAt: at,
      truncated: true,
      error: null,
    });
    expect(html).toContain('500+ volumes');
    expect(html).toContain('exited');
  });

  it('node: Docker unreadable shows the error and what to do, no zero counts, no empty state (VM-607)', () => {
    const html = render(<ContainersPanel nodeId="N1" />, containersKey({ nodeId: 'N1' }), {
      containers: [],
      images: [],
      volumes: [],
      receivedAt: at,
      error: 'connect ENOENT /var/run/docker.sock',
    });
    expect(html).toContain('The node cannot read Docker: connect ENOENT /var/run/docker.sock');
    expect(html).toContain('Start Docker on the machine');
    expect(html).toContain('Check again');
    expect(html).not.toContain('0 running');
    expect(html).not.toContain('No containers, images or volumes');
    expect(html).not.toContain('reported no containers');
    expect(html).not.toContain('Clean up…');
    // An error with what was read still shows the lists and the error above them.
    const partial = render(<ContainersPanel nodeId="N1" />, containersKey({ nodeId: 'N1' }), {
      containers: [{ ...data.containers[0], ...on }],
      images: [],
      volumes: [],
      receivedAt: at,
      error: 'volumes: timeout',
    });
    expect(partial).toContain('The node cannot read Docker: volumes: timeout');
    expect(partial).toContain('1 running · 1 container');
  });

  it('empty project', () => {
    const html = render(<ContainersPanel project={project} />, containersKey({ project }), {
      containers: [],
      images: [],
      volumes: [],
    });
    expect(html).toContain('No containers, images or volumes');
    // The body says what will appear, not the title again (VM-412).
    expect(html).toContain('Runs, test stacks and browser sessions of this project create them on its nodes');
  });

  it('project with no node / only silent nodes / some silent nodes (VM-412)', () => {
    const empty = { containers: [], images: [], volumes: [] };
    const key = containersKey({ project });
    const none = render(<ContainersPanel project={project} />, key, empty, []);
    expect(none).toContain('No node yet');
    expect(none).toContain('Add node');
    expect(none).not.toContain('0 running');

    const old = new Date(Date.now() - 7 * 60_000).toISOString();
    const pi5 = node('N2', 'pi5-master', { status: 'unreachable', last_heartbeat: { at: old } });
    const docker = { code: 'docker_unavailable', severity: 'error', title: '', message: '', since: null, fix: null };
    const live = node('N3', 'audit-live', { problems: [docker] });
    const unknown = render(<ContainersPanel project={project} />, key, empty, [pi5, live]);
    expect(unknown).toContain('Containers unknown');
    expect(unknown).toContain('is unreachable (last seen 7 min ago) — its containers are unknown.');
    expect(unknown).toContain('cannot read Docker — its containers are unknown.');
    expect(unknown).not.toContain('No containers, images or volumes');
    expect(unknown).not.toContain('0 running');

    const some = render(<ContainersPanel project={project} />, key, data, [...READY, pi5]);
    expect(some).toContain('2 running · 2 containers');
    expect(some).toContain('pi5-master</a> is unreachable');
  });
});

describe('splitMiddle (task 396)', () => {
  it('keeps short names whole and the distinguishing tail of long ones', () => {
    expect(splitMiddle('vibem-web-1')).toEqual(['vibem-web-1', '']);
    const a = splitMiddle('syncmusic-it-c526a1b2-very-long-container-name-01');
    const b = splitMiddle('syncmusic-it-c526a1b2-very-long-container-name-02');
    expect(a.join('')).toBe('syncmusic-it-c526a1b2-very-long-container-name-01');
    expect(a[1]).toBe('tainer-name-01');
    expect(a[1]).not.toBe(b[1]);
  });
});
