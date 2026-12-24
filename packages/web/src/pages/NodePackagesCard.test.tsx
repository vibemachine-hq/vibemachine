// Update packages (task VM-489): the result line and the card of the Tools tab with the latest job.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Job, PackagesUpdateResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NodePackagesCard, packagesJobKey, packagesResultFailed, packagesResultLine } from './NodePackagesCard.js';

const NODE = { id: '01JN0DE0000000000000000001', name: 'pi5', status: 'ready' as const };
const result: PackagesUpdateResult = {
  node_id: NODE.id,
  node_name: 'pi5',
  tools: {
    ran: true,
    updated: [{ name: 'claude', from: '2.1.0', to: '2.2.0' }],
    failed: [{ name: 'codex', latest: '0.10.0', error: 'smoke test failed' }],
    up_to_date: ['playwright'],
    skipped: [],
    error: null,
  },
  nix: { ran: true, revision: null, installed: ['jq'], removed: [], failed: [], nothing: false, error: null },
  os: { pending: 3, security: 1, packages: [], reboot_required: false },
};

function render(job: Job | null) {
  const qc = new QueryClient();
  qc.setQueryData(packagesJobKey(NODE.id), job);
  return renderToString(
    <QueryClientProvider client={qc}>
      <NodePackagesCard node={NODE} />
    </QueryClientProvider>,
  );
}

describe('Update packages card (VM-489)', () => {
  it('summarises a result in one line', () => {
    expect(packagesResultLine(result)).toBe(
      '1 tool updated · 1 tool failed · 1 Nix package installed · 3 OS updates pending',
    );
    expect(packagesResultFailed(result)).toBe(true);
    const clean = {
      ...result,
      tools: { ...result.tools, updated: [], failed: [] },
      nix: { ...result.nix, installed: [], nothing: true },
      os: { ...result.os, pending: 0 },
    };
    expect(packagesResultLine(clean)).toBe('tools up to date · no Nix packages wanted');
    expect(packagesResultFailed(clean)).toBe(false);
  });

  it('shows the button, a running job and the last result', () => {
    expect(render(null)).toContain('Update packages…');
    expect(render(null)).toContain('in one go');
    const base = { id: '01JJ0B00000000000000000001', kind: 'packages_update', node_id: NODE.id } as unknown as Job;
    const running = render({ ...base, status: 'running', progress: { percent: 42, message: 'tools: codex' } } as Job);
    expect(running).toContain('Updating… 42%');
    expect(running).toMatch(/<button[^>]*disabled[^>]*>Update packages…/);
    const done = render({ ...base, status: 'succeeded', ended_at: new Date().toISOString(), result } as unknown as Job);
    expect(done).toContain('done with failures');
    expect(done).toContain('claude 2.1.0 → 2.2.0');
    expect(done).toContain('codex 0.10.0: smoke test failed');
    expect(done).toContain('nix jq');
    expect(done).toContain('3 OS updates pending (1 security)');
    const failed = render({ ...base, status: 'failed', error: 'node went away' } as unknown as Job);
    expect(failed).toContain('The last update failed: node went away');
  });
});
