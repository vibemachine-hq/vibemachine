// The Details sheet of a container (VM-2849): filled, empty, refused, failed; secrets hidden; expert mode only.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { renderInMode } from '../../ui/renderModes.js';
import { DetailsDialog, DetailsView, inspectKey } from './ContainerDetails.js';
import { ContainersPanel } from './ContainersPanel.js';
import { maskInspect } from './inspect.js';
import type { CContainer } from './model.js';
import { containersKey } from './NodeDockerLine.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const container = {
  id: 'c1',
  name: 'shop-db-1',
  node_id: 'N1',
  node_name: 'pi',
  image: 'postgres:16',
  state: 'running',
  status: 'Up 2 hours',
  created_at: '2026-12-01T10:00:00Z',
  ports: [],
  labels: {},
  managed: true,
  kind: 'test_stack',
  run_id: null,
  orphan: null,
} as unknown as CContainer;

const dialog = (state?: { data?: unknown; error?: Error }) =>
  renderInMode(<DetailsDialog container={container} onClose={() => undefined} />, 'expert', {
    seed: (qc) => {
      if (state?.data) qc.setQueryData(inspectKey(container), state.data);
      if (!state?.error) return;
      qc.setDefaultOptions({ queries: { retry: false, retryOnMount: false } });
      const q = qc.getQueryCache().build(qc, { queryKey: inspectKey(container) });
      q.setState({ status: 'error', error: state.error, fetchStatus: 'idle' });
    },
  });

describe('container details', () => {
  it('filled: image, limits, environment with hidden secrets, Docker’s data in a closed fold', () => {
    const html = dialog({
      data: maskInspect({ Config: { Image: 'postgres:16', Env: ['POSTGRES_PASSWORD=madeup', 'LANG=C'] } }),
    });
    expect(html).toContain('postgres:16');
    for (const title of ['Start', 'Limits', 'Mounts', 'Networks', 'Environment', 'Labels'])
      expect(html).toContain(`aria-label="${title}"`);
    expect(html).toContain('(hidden)');
    expect(html).not.toContain('madeup');
    expect(html).toMatch(/<details(?![^>]* open)[^>]*>/);
  });

  it('empty, loading, refused and failed', () => {
    expect(renderInMode(<DetailsView data={{}} />, 'expert').match(/None\./g)).toHaveLength(4);
    expect(dialog()).toContain('Loading…');
    const refused = dialog({ error: new ApiError(403, 'forbidden', 'no') });
    expect(refused).toContain(NOT_ALLOWED);
    expect(refused).not.toContain('>Refresh<');
    expect(dialog({ error: new Error('the node is away') })).toContain('he node is away');
  });

  it('the menu that holds Details: on every container in expert mode, only on managed ones in simple mode', () => {
    const other = { ...container, id: 'u1', name: 'other-app', managed: false, kind: null };
    const panel = (mode: 'simple' | 'expert') =>
      renderInMode(<ContainersPanel nodeId="N1" />, mode, {
        seed: (qc) =>
          qc.setQueryData(containersKey({ nodeId: 'N1' }), { containers: [container, other], images: [], volumes: [] }),
      });
    expect(panel('expert')).toContain('More actions for other-app');
    expect(panel('simple')).not.toContain('More actions for other-app');
    expect(panel('simple')).toContain('More actions for shop-db-1');
  });
});
