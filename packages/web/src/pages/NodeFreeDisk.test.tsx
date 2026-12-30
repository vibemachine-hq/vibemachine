// Free disk space (task VM-2822): the dialog's states — measuring, the list, nothing to delete, refused, done.
import type { NodeDiskGcResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import { byStep, freeDiskBlocked, FreeDiskView, size, stillUsed, type FreeDiskViewProps } from './NodeFreeDisk.js';

const GB = 1024;
const items: NodeDiskGcResult['items'] = [
  { step: 'old_run_image', target: 'sha256:a', label: 'vibem-shop:old', freed_mb: 3 * GB },
  { step: 'inactive_cache', target: '/c/1', label: 'sync-music', freed_mb: 2 * GB },
  { step: 'old_run_image', target: 'sha256:b', label: 'vibem-shop:older', freed_mb: GB },
];
const plan = (over: Partial<NodeDiskGcResult> = {}): NodeDiskGcResult => ({
  node_id: '01JN0DE0000000000000000001',
  node_name: 'pi5',
  dry_run: true,
  before_mb: 20 * GB,
  after_mb: 14 * GB,
  target_mb: 16 * GB,
  over_target: false,
  items,
  ...over,
});
const usage = {
  measured_at: '2026-12-23T04:00:00.000Z',
  images_mb: 10 * GB,
  caches_mb: 5 * GB,
  workspaces_mb: 4 * GB,
  total_mb: 20 * GB,
};
const noop = () => undefined;
const view = (over: Partial<FreeDiskViewProps> = {}) =>
  renderToString(
    <FreeDiskView
      node={{ name: 'pi5' }}
      usage={usage}
      plan={plan()}
      expert
      onTarget={noop}
      onRetry={noop}
      onDelete={noop}
      onClose={noop}
      {...over}
    />,
  ).replaceAll('<!-- -->', '');

describe('Free disk space dialog (VM-2822)', () => {
  it('lists the items by step with sizes and the total before anything is deleted', () => {
    const html = view();
    expect(html).toContain('Deleting the items below leaves about 14 GB.');
    expect(html).toContain('Delete 3 items, about 6.0 GB');
    for (const i of items) expect(html).toContain(i.label);
    expect(html).toContain('4.0 GB'); // the two old images together
    expect(html).not.toContain('Freed');
    expect(byStep(items).map((s) => [s.step, s.items.length])).toEqual([
      ['old_run_image', 2],
      ['inactive_cache', 1],
    ]);
  });

  it('measuring: no list and nothing to press but Cancel', () => {
    const html = view({ plan: undefined });
    expect(html).toContain('Nothing is deleted.');
    expect(html).not.toContain('Delete ');
  });

  it('empty: says that nothing needs to go and offers everything that can', () => {
    const html = view({ plan: plan({ before_mb: 8 * GB, after_mb: 8 * GB, items: [] }) });
    expect(html).toContain('Nothing needs to go: VibeMachine uses 8.0 GB on this node, within its target of 16 GB.');
    expect(html).toContain('Show everything that can go');
    expect(html).not.toContain('Delete ');
  });

  it('refused: the reason and Retry, no delete button', () => {
    const html = view({
      plan: undefined,
      planError: new ApiError(403, 'forbidden', 'not allowed: nodes.manage'),
    });
    expect(html).toContain('Could not list what can go: ');
    expect(html).toContain('Not allowed: nodes.manage.');
    expect(html).toContain('Retry');
    expect(html).not.toContain('Delete ');
  });

  it('a target out of reach: what still uses the space', () => {
    const out = plan({ target_mb: GB, over_target: true });
    expect(view({ plan: out })).toContain('The target of 1.0 GB cannot be reached: 14 GB would stay in use.');
    expect(stillUsed(usage, out)).toEqual([
      { label: 'Images in use, or the newest of their kind', mb: 6 * GB },
      { label: 'Workspaces of projects that are not archived', mb: 4 * GB },
      { label: 'Caches and files of active projects, shared caches', mb: 3 * GB },
      { label: 'Files in containers', mb: GB },
    ]);
  });

  it('done: how much was freed, and each failed item with its error', () => {
    const failed = items.map((i, n) => (n === 0 ? { ...i, freed_mb: 0, error: 'image is in use' } : i));
    const html = view({ result: plan({ dry_run: false, after_mb: 17 * GB, over_target: true, items: failed }) });
    expect(html).toContain('Freed 3.0 GB: 2 items deleted, 1 failed.');
    expect(html).toContain('image is in use');
    expect(html).toContain('17 GB is still in use');
    expect(html).not.toContain('Delete 3');
  });

  it('a failed deletion keeps the list; while deleting the button is off', () => {
    expect(view({ deleteError: new Error('the node disconnected') })).toContain('The node disconnected.');
    expect(view({ deleting: true })).toMatch(/<button[^>]*disabled[^>]*>Deleting…/);
  });

  it('simple mode has no target size', () => {
    expect(view()).toContain('Free down to (GB)');
    expect(view({ expert: false })).not.toContain('Free down to (GB)');
  });

  it('unused Nix packages can go although a dry run does not list them', () => {
    const only = plan({ items: [], after_mb: 20 * GB, over_target: true });
    expect(view({ plan: only, usage: { ...usage, nix_mb: 9 * GB } })).toContain('Delete unused Nix packages');
    expect(view({ plan: only })).not.toContain('Delete unused');
  });

  it('says why a node without connection cannot be cleaned up; sizes', () => {
    expect(freeDiskBlocked({ name: 'pi5' }, 'unreachable')).toContain('pi5 is not connected');
    expect(freeDiskBlocked({ name: 'pi5' }, 'cordoned')).toBeNull();
    expect([0, 0.4, 350, 1536, 24 * GB].map(size)).toEqual(['0 MB', '< 1 MB', '350 MB', '1.5 GB', '24 GB']);
  });
});
