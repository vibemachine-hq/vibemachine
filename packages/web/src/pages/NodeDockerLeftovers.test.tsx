// Docker leftovers in the Free disk space dialog (VM-3077): separate choices with sizes, nothing picked at first.
import type { NodeDockerLeftoversResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { DockerLeftoversView, type DockerLeftoversViewProps } from './NodeDockerLeftovers.js';

const GB = 1024;
const item = { target: 'sha256:abc', label: 'abcabcabcabc', size_mb: 2 * GB, created_at: null };
const list: NodeDockerLeftoversResult = {
  node_id: '01JN0DE0000000000000000001',
  node_name: 'deck',
  dry_run: true,
  min_age_hours: 24,
  before_mb: 119 * GB,
  after_mb: 119 * GB,
  groups: [
    { kind: 'containers', count: 13, size_mb: 6 * GB, recent: 0, blocked: null, items: [item] },
    { kind: 'images', count: 126, size_mb: 41 * GB, recent: 2, blocked: null, items: [item] },
    { kind: 'build_cache', count: 999, size_mb: 28 * GB, recent: 0, blocked: null, items: [] },
    { kind: 'volumes', count: 0, size_mb: 0, recent: 0, blocked: null, items: [] },
  ],
  removed: [],
};
const noop = () => undefined;
const view = (over: Partial<DockerLeftoversViewProps> = {}) =>
  renderToString(
    <DockerLeftoversView list={list} chosen={new Set()} onToggle={noop} onDelete={noop} onRetry={noop} {...over} />,
  ).replaceAll('<!-- -->', '');

describe('Docker leftovers', () => {
  it('lists each kind with count and size; nothing is picked, nothing can be deleted yet', () => {
    const html = view();
    expect(html.match(/type="checkbox"/g)).toHaveLength(4);
    expect(html).not.toContain('checked=""');
    for (const text of ['Docker uses 119 GB', '41 GB', '28 GB', '6.0 GB', '2 from the last 24 hours stay.'])
      expect(html).toContain(text);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Delete picked leftovers/);
  });

  it('the button names what the picked kinds free', () => {
    expect(view({ chosen: new Set(['images', 'containers']) })).toContain('Delete 139 leftovers, at least 47 GB');
  });

  it('says why images stay while a build runs', () => {
    const groups = [{ ...list.groups[1]!, count: 0, items: [], blocked: 'a build is running (container busy_bee)' }];
    expect(view({ list: { ...list, groups } })).toContain('Not now: a build is running (container busy_bee).');
  });

  it('after a deletion: before and now, and what failed', () => {
    const html = view({
      list: {
        ...list,
        dry_run: false,
        after_mb: 72 * GB,
        removed: [
          { kind: 'images', count: 125, freed_mb: 41 * GB, failed: 1, error: 'image is in use' },
          { kind: 'build_cache', count: 999, freed_mb: 28 * GB, failed: 0 },
        ],
      },
    });
    expect(html).toContain('Docker used 119 GB, now 72 GB.');
    expect(html).toContain('Images without a name: 1 not deleted. image is in use');
  });

  it('a failed list has Retry; an older node only says so', () => {
    expect(view({ list: undefined, listError: new Error('no answer') })).toContain('Retry');
    expect(view({ list: undefined, listError: new ApiError(409, 'conflict', 'update the node') })).not.toContain(
      'Retry',
    );
  });
});
