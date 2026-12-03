// `vibem node update-packages` output (task VM-489): each step's lines and the OS updates still pending.
import type { PackagesUpdateResult } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { osUpdateLines, packagesUpdateLines } from './nodes.js';

const result: PackagesUpdateResult = {
  node_id: '01JN0DE0000000000000000001',
  node_name: 'pi5',
  tools: {
    ran: true,
    updated: [{ name: 'claude', from: '2.1.0', to: '2.2.0' }],
    failed: [{ name: 'codex', latest: '0.10.0', error: 'smoke test failed' }],
    up_to_date: ['playwright'],
    skipped: [],
    error: null,
  },
  nix: {
    ran: true,
    revision: 'abcdef0123456789abcdef0123456789abcdef01',
    installed: ['jq'],
    removed: ['fd'],
    failed: [{ attr: 'bad', error: 'no such attribute' }],
    nothing: false,
    error: null,
  },
  os: { pending: 2, security: 1, packages: ['openssl 3.0.1 → 3.0.2', 'curl → 8.5.0'], reboot_required: true },
};

describe('vibem node update-packages (VM-489)', () => {
  it('prints what each step did', () => {
    expect(packagesUpdateLines(result)).toEqual([
      'pi5:',
      '  ✓ claude 2.1.0 → 2.2.0',
      '  ✗ codex 0.10.0: smoke test failed',
      '  up to date: playwright',
      '  nix @ abcdef012345: installed jq; removed fd',
      '  ✗ nix bad: no such attribute',
    ]);
    expect(
      packagesUpdateLines({
        ...result,
        tools: { ...result.tools, ran: false },
        nix: { ...result.nix, nothing: true },
      }),
    ).toEqual(['pi5:', '  nix: no packages wanted']);
  });

  it('lists pending OS updates with the approved-plan path', () => {
    const os = osUpdateLines(result);
    expect(os[0]).toBe('  OS: 2 update(s) pending (1 security), reboot required');
    expect(os).toContain('    openssl 3.0.1 → 3.0.2');
    expect(os.at(-1)).toContain('vibem node update pi5 --reason');
    expect(osUpdateLines({ ...result, os: { ...result.os, pending: 0 } })).toEqual(['  OS: no updates pending']);
    expect(osUpdateLines({ ...result, os: { ...result.os, pending: null } })[0]).toContain('has not reported');
  });
});
