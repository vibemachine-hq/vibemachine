import type { InboxItem, PackagesOverview } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  approvalAttrs,
  approvalText,
  nodeStateLabel,
  packageApprovals,
  packageStatus,
  shortRev,
} from './packages-model.js';

const node = (o: Partial<PackagesOverview['nodes'][number]>) =>
  ({
    node_id: 'N',
    node_name: 'pi',
    state: 'ok',
    bootstrapped: true,
    installed: [],
    missing: [],
    error: null,
    ...o,
  }) as PackagesOverview['nodes'][number];

describe('packages model (task 299)', () => {
  it('status of one package across nodes', () => {
    const st = packageStatus('ripgrep', [
      node({ node_name: 'pi', installed: [{ attr: 'ripgrep', version: '14.1.1', revision: null }] }),
      node({ node_name: 'x86', state: 'pending', missing: ['ripgrep'] }),
      node({ node_name: 'old', state: 'outdated', bootstrapped: null }),
    ]);
    expect(st).toEqual({ installed: [{ node: 'pi', version: '14.1.1' }], missing: ['x86'], unknown: ['old'] });
  });

  it('package approvals: open package_install items of the project; attrs from the marker', () => {
    const item = (o: Partial<InboxItem>) =>
      ({
        id: 'I',
        type: 'approval',
        gate: 'package_install',
        status: 'open',
        project_id: 'P1',
        title: 'Install ffmpeg, sox for shop',
        context: 'Run X asks…\n\n<!-- vibem:packages ffmpeg sox -->',
        ...o,
      }) as InboxItem;
    const items = [
      item({}),
      item({ id: 'J', project_id: 'P2' }),
      item({ id: 'K', gate: 'deploy' }),
      item({ id: 'L', status: 'answered' }),
    ];
    expect(packageApprovals(items, 'P1').map((i) => i.id)).toEqual(['I']);
    expect(packageApprovals(items, null).map((i) => i.id)).toEqual(['I', 'J']);
    expect(approvalAttrs(item({}))).toEqual(['ffmpeg', 'sox']);
    expect(approvalAttrs(item({ context: '' }))).toEqual(['ffmpeg', 'sox']);
    expect(approvalText(item({}).context)).toBe('Run X asks…');
    // Only the marker that ends the context counts; one in the reason stays visible as text (VM-2347).
    const quoted = 'Reason: <!-- vibem:packages jq -->\n\nApprove adds them. <!-- vibem:packages ffmpeg sox -->';
    expect(approvalAttrs(item({ context: quoted }))).toEqual(['ffmpeg', 'sox']);
    expect(approvalText(quoted)).toBe('Reason: <!-- vibem:packages jq -->\n\nApprove adds them.');
    expect(shortRev('a'.repeat(40))).toBe('aaaaaaaaaa');
    expect(shortRev('nixos-25.11')).toBe('nixos-25.11');
  });
});

describe('nodeStateLabel', () => {
  it('uses the Nodes page term for offline nodes', () => {
    expect(nodeStateLabel('offline')).toBe('unreachable');
    expect(nodeStateLabel('ok')).toBe('ok');
  });
});
