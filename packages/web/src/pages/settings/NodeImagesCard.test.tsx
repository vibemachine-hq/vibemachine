// Settings › Registry › Node images (task VM-279): every state per architecture, build candidates, not configured.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IMAGE_BUILD_PROTOCOL, type Node, type NodeImagesStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { NODES_KEYS } from '../NodesPage.js';
import { buildCandidate, NODE_IMAGES_KEY, NodeImagesCard, shortDigest, sizeText } from './NodeImagesCard.js';

const node = (id: string, name: string, arch: string, protocol = IMAGE_BUILD_PROTOCOL) =>
  ({
    id,
    name,
    arch,
    status: 'ready',
    last_heartbeat: {
      at: new Date().toISOString(),
      system: { vibem: { version: '0.5.0', protocol, data_dir: null }, docker: { version: '28.5.1' } },
    },
  }) as unknown as Node;

const base = { digest: null, size_bytes: null, error: null, built_on: null, built_at: null, job: null, nodes: [] };
const REPO = 'gitea.example.com/vibemachine-hq/vibemachine';

const status = (arches: NodeImagesStatus['arches']): NodeImagesStatus => ({
  configured: true,
  reason: null,
  message: null,
  version: '0.5.0',
  repository: REPO,
  manifest: { image: `${REPO}:0.5.0`, state: 'missing', error: null },
  arches,
});

function render(data: NodeImagesStatus, nodes: Node[], target: 'node' | 'run' = 'node') {
  const client = new QueryClient();
  client.setQueryData([...NODE_IMAGES_KEY, target], data);
  client.setQueryData(NODES_KEYS.list, nodes);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <NodeImagesCard target={target} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const job = (over: Record<string, unknown>) => ({
  id: '01JOB',
  status: 'failed',
  node_id: 'N1',
  node_name: 'deck',
  created_at: '2026-12-01T10:00:00.000Z',
  ended_at: '2026-12-01T10:20:00.000Z',
  error: null,
  ...over,
});

describe('NodeImagesCard (task VM-279)', () => {
  it('older build (VM-533): an alias of another commit, never current; a build of the master commit is offered', () => {
    const html = render(
      {
        ...status([
          {
            ...base,
            arch: 'amd64',
            image: `${REPO}:0.5.0-amd64`,
            state: 'older',
            commit: 'b21eccb8',
            digest: `sha256:aaaa${'0'.repeat(56)}bbbb`,
            nodes: [{ id: 'N2', name: 'deck' }],
          },
        ]),
        version: '0.5.0-3ecb144f',
        build: '0.5.0+3ecb144f',
        manifest: { image: `${REPO}:0.5.0`, state: 'older', error: null },
      },
      [node('N2', 'deck', 'x86_64')],
    );
    expect(html).toContain('older build (b21eccb8)');
    expect(html).not.toContain('>current<');
    expect(html).toContain('Build on <!-- -->deck');
    expect(html).toContain('the master runs 0.5.0+3ecb144f');
  });

  it('current, missing with a build candidate, building, failed, unknown', () => {
    const html = render(
      status([
        { ...base, arch: 'amd64', image: `${REPO}:0.5.0-amd64`, state: 'missing', nodes: [{ id: 'N2', name: 'deck' }] },
        {
          ...base,
          arch: 'arm64',
          image: `${REPO}:0.5.0-arm64`,
          state: 'current',
          digest: `sha256:3f9a${'0'.repeat(56)}d07e`,
          size_bytes: 412_000_000,
          built_on: 'pi-master',
          built_at: '2026-11-29T21:04:10.000Z',
        },
        {
          ...base,
          arch: 'riscv64',
          image: `${REPO}:0.5.0-riscv64`,
          state: 'building',
          job: job({ id: '01JOBB', status: 'running', node_name: 'board', ended_at: null }),
          nodes: [{ id: 'N3', name: 'board' }],
        },
        {
          ...base,
          arch: 'ppc64le',
          image: `${REPO}:0.5.0-ppc64le`,
          state: 'failed',
          job: job({ id: '01JOBF', error: 'build_failed: RUN pnpm build exited 1' }),
        },
        { ...base, arch: 's390x', image: null, state: 'unknown', error: 'gitea.example.com is not reachable' },
      ]),
      [node('N2', 'deck', 'x86_64'), node('N3', 'board', 'riscv64')],
    );
    expect(html).toContain('vibemachine:0.5.0');
    for (const s of ['current', 'missing', 'building', 'failed', 'unknown']) expect(html).toContain(`>${s}<`);
    expect(html).toContain('sha256:3f9a…d07e');
    expect(html).toContain('412 MB');
    expect(html).toContain('pi-master');
    expect(html).toContain('Build on <!-- -->deck');
    expect(html).toContain('href="/activity/jobs?job=01JOBB"');
    expect(html).toContain('href="/activity/jobs?job=01JOBF"');
    expect(html).toContain('build_failed: RUN pnpm build exited 1');
    expect(html).toContain('No ppc64le node has joined.');
    expect(html).toContain('gitea.example.com is not reachable');
    expect(html).toContain('pushed by the build of the last missing architecture');
  });

  it('not configured: the reason and no table', () => {
    const html = render(
      {
        ...status([]),
        configured: false,
        reason: 'not_configured',
        message: 'no container registry is configured (kind none): every node keeps its own images',
        repository: null,
      },
      [],
    );
    // One short line; the reason itself is at the registry settings above (VM-732).
    expect(html).toContain('Needs a usable registry (see Container registry above). Node images are stored');
    expect(html).toContain('title="no container registry is configured (kind none): every node keeps its own images"');
    expect(html).not.toContain('<table');
  });

  it('target run (VM-314): "Run images" with the run tag; missing arch builds the run image; no build line', () => {
    const RUN = 'gitea.example.com/vibemachine-hq/vibemachine-run';
    const html = render(
      {
        ...status([
          {
            ...base,
            arch: 'amd64',
            image: `${RUN}:prod-abc-amd64`,
            state: 'missing',
            nodes: [{ id: 'N2', name: 'deck' }],
          },
          { ...base, arch: 'riscv64', image: `${RUN}:prod-abc-riscv64`, state: 'missing' },
        ]),
        kind: 'builtin',
        version: 'prod-abc',
        repository: RUN,
      },
      [node('N2', 'deck', 'x86_64')],
      'run',
    );
    expect(html).toContain('>Run images<');
    expect(html).toContain('vibemachine-run:prod-abc');
    expect(html).toContain('Nodes pull it when a run starts');
    expect(html).toContain('Build on <!-- -->deck');
    // The owner's build line is for node images only.
    expect(html).not.toContain('Build on a machine');
    expect(html).toContain('No riscv64 node has joined.');
  });

  it('target run without a run image (VM-616): a note from the 200 answer, no tag, no table', () => {
    const html = render(
      {
        configured: false,
        reason: 'no_run_image',
        message: 'this master has no run image (VIBEM_RUN_IMAGE is not set)',
        version: '',
        repository: null,
        manifest: { image: null, state: 'unknown', error: null },
        arches: [],
      },
      [],
      'run',
    );
    expect(html).toContain(
      'This master has no run image (VIBEM_RUN_IMAGE is not set). Nodes then run their own run image.',
    );
    expect(html).not.toContain('vibemachine-run:');
    expect(html).not.toContain('No usable registry');
  });

  it('buildCandidate: the first node that can build, else why none can', () => {
    const a = { ...base, arch: 'amd64', image: null, state: 'missing' as const };
    expect(buildCandidate({ ...a, nodes: [] }, [])).toEqual({ node: null, reason: 'No amd64 node has joined.' });
    const old = node('N1', 'deck', 'x86_64', 29);
    const ok = node('N2', 'nuc', 'amd64');
    const refs = [
      { id: 'N1', name: 'deck' },
      { id: 'N2', name: 'nuc' },
    ];
    expect(buildCandidate({ ...a, nodes: refs }, [old, ok]).node?.name).toBe('nuc');
    expect(buildCandidate({ ...a, nodes: refs.slice(0, 1) }, [old]).reason).toMatch(
      /^deck: The node agent speaks protocol 29/,
    );
  });

  it('shortDigest and sizeText', () => {
    expect(shortDigest(`sha256:${'a'.repeat(60)}beef`)).toBe('sha256:aaaa…beef');
    expect(shortDigest(null)).toBe('–');
    expect(sizeText(1_400_000_000)).toBe('1.4 GB');
    expect(sizeText(431_000_000)).toBe('431 MB');
    expect(sizeText(null)).toBe('–');
  });
});
