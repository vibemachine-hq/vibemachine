// Node page "Node image" card (task VM-278): the build action, disabled with the reason; the latest build with its job.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IMAGE_BUILD_PROTOCOL, type Job, type Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { imageBuildBlocker, NodeImageCard, nodeImageJobsKey } from './NodeImageCard.js';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const docker = { version: '28.5.1', storage_driver: 'overlayfs', root_dir: null, cgroup_version: '2' };

function node(over: { status?: string; at?: string | null; proto?: number | null; docker?: object | null } = {}) {
  const system =
    over.proto === null
      ? undefined
      : {
          vibem: { version: '0.5.0', protocol: over.proto ?? IMAGE_BUILD_PROTOCOL, data_dir: null },
          docker: over.docker === undefined ? docker : over.docker,
        };
  return {
    id: '01N1',
    name: 'pi-5',
    arch: 'arm64',
    status: over.status ?? 'ready',
    last_heartbeat: over.at === null ? null : { at: over.at ?? new Date(NOW - 5000).toISOString(), system },
  } as unknown as Node;
}

describe('imageBuildBlocker (task VM-278)', () => {
  it('null for a connected protocol-30 node with Docker', () => {
    expect(imageBuildBlocker(node(), NOW)).toBeNull();
  });
  it('offline, old or unknown protocol, no Docker, Docker without BuildKit', () => {
    expect(imageBuildBlocker(node({ at: null }), NOW)).toMatch(/unreachable/);
    expect(imageBuildBlocker(node({ status: 'unreachable' }), NOW)).toMatch(/unreachable/);
    expect(imageBuildBlocker(node({ at: new Date(NOW - 600_000).toISOString() }), NOW)).toMatch(/unreachable/);
    expect(imageBuildBlocker(node({ proto: 29 }), NOW)).toBe(
      `The node agent speaks protocol 29; building needs ${IMAGE_BUILD_PROTOCOL} or newer — update the node first.`,
    );
    expect(imageBuildBlocker(node({ proto: null }), NOW)).toMatch(/not reported its agent version/);
    expect(imageBuildBlocker(node({ docker: null }), NOW)).toMatch(/Docker is not reachable/);
    expect(imageBuildBlocker(node({ docker: { ...docker, version: '18.06.3-ce' } }), NOW)).toBe(
      'Docker 18.06.3-ce has no BuildKit: the build needs Docker 18.09 or newer.',
    );
    expect(imageBuildBlocker(node({ docker: { ...docker, version: '18.09.1' } }), NOW)).toBeNull();
  });
});

function render(n: Node, latest: Job | null) {
  const client = new QueryClient();
  client.setQueryData(nodeImageJobsKey(n.id), latest);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NodeImageCard node={n} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const job = (over: Partial<Job>) =>
  ({
    id: '01JOB0000000000000000BUILD',
    kind: 'node.image_build',
    status: 'succeeded',
    progress: { percent: 100, message: 'done' },
    error: null,
    result: null,
    created_at: '2026-12-01T11:00:00.000Z',
    started_at: '2026-12-01T11:00:01.000Z',
    ended_at: '2026-12-01T11:20:00.000Z',
    ...over,
  }) as unknown as Job;

describe('NodeImageCard (task VM-278)', () => {
  it('no build yet: the enabled action', () => {
    const html = render(node({ at: new Date().toISOString() }), null);
    expect(html).toContain('No build on this node yet.');
    expect(html).toContain('Build node image on <!-- -->pi-5');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Build node image/);
    // The run image next to it (VM-314).
    expect(html).toContain('Build run image on <!-- -->pi-5');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Build run image/);
  });

  it('disabled with the reason for an outdated node', () => {
    const html = render(node({ at: new Date().toISOString(), proto: 29 }), null);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Build node image/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Build run image/);
    expect(html).toContain('speaks protocol 29');
  });

  it('the latest build: image, manifest, link to the job; a running build disables the action', () => {
    const done = render(
      node({ at: new Date().toISOString() }),
      job({
        result: {
          image: 'registry.example.com/ns/vibemachine:0.5.0-arm64',
          pushed: true,
          manifest: { status: 'skipped', image: 'registry.example.com/ns/vibemachine:0.5.0', reason: 'amd64 missing' },
        },
      }),
    );
    expect(done).toContain('href="/activity/jobs?job=01JOB0000000000000000BUILD"');
    expect(done).toContain('registry.example.com/ns/vibemachine:0.5.0-arm64');
    expect(done).toContain('manifest <!-- -->skipped');
    expect(done).toContain('amd64 missing');

    const running = render(
      node({ at: new Date().toISOString() }),
      job({ status: 'running', ended_at: null, progress: { percent: 40, message: '#9 [build 2/2] RUN pnpm build' } }),
    );
    expect(running).toContain('A build is running on this node.');
    expect(running).toContain('#9 [build 2/2] RUN pnpm build');
    expect(running).toMatch(/<button[^>]*disabled=""[^>]*><span[^>]*>Build node image/);

    const failed = render(
      node({ at: new Date().toISOString() }),
      job({ status: 'failed', error: 'docker_unavailable' }),
    );
    expect(failed).toContain('docker_unavailable');
  });
});
