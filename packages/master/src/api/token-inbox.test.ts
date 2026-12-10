// The join token's lines for the owner's inbox (task VM-437) with the one-line node install of a release (VM-1333).
import { describe, expect, it } from 'vitest';
import { joinTokenEntries } from './token-inbox.js';

const created = {
  token: { id: 't1', name: 'x', scope: 'join', expires_at: null } as never,
  secret: 'vbn_join_0123',
  ca_fingerprint: 'sha256:ab',
};

describe('joinTokenEntries', () => {
  it('a master on a published release adds the one-line install of that release', () => {
    const entries = joinTokenEntries({ ...created, release_tag: 'v0.5.0' }, 'https://192.0.2.10:3100');
    expect(entries.map((e) => e.label)).toEqual([
      'Join token',
      'On the node',
      'Or with Docker (one line, the master’s release)',
      'Or with Docker (from a checkout of the repo)',
    ]);
    expect(entries[2]!.value).toBe(
      'curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh -s -- --role node ' +
        '--version v0.5.0 --master https://192.0.2.10:3100 --token vbn_join_0123 --ca-sha256 sha256:ab',
    );
  });

  it('a local build has no release line', () => {
    expect(joinTokenEntries({ ...created, release_tag: null }, 'https://192.0.2.10:3100')).toHaveLength(3);
  });
});
