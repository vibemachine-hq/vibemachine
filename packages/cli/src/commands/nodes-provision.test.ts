// `vibem node provision` (task VM-201): the bootstrap line uses the address the master picked, not the CLI's loopback
// API URL; the master's note is printed; older masters without bootstrap_url fall back to the CLI's origin.
import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

const created = {
  id: '01M8PROV0000000000000000AA',
  name: 'nas',
  token: 'vbp_secret',
  expires_at: '2026-12-01T12:00:00.000Z',
  ca_fingerprint: 'sha256:ab',
  bootstrap_path: '/bootstrap/vbp_secret',
  cert_hosts: ['localhost', '127.0.0.1', '10.0.1.140'],
};

async function provision(body: object) {
  const fetch = () =>
    Promise.resolve({
      status: 201,
      ok: true,
      statusText: 'Created',
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  const io = fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:3100', VIBEM_TOKEN: 't' }, fetch: fetch as never });
  const code = await main(['node', 'provision', '--name', 'nas'], io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem node provision', () => {
  it('prints the master-picked LAN URL and its note from a loopback CLI', async () => {
    const r = await provision({
      ...created,
      bootstrap_url: 'http://10.0.1.140:3200/bootstrap/vbp_secret',
      bootstrap_warning: 'You reached the master over loopback; this line uses VIBEM_RUN_MASTER_URL (10.0.1.140)',
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toContain(
      'on the new machine (Linux with systemd, arm64/amd64): curl -fsSL http://10.0.1.140:3200/bootstrap/vbp_secret | sudo sh',
    );
    expect(r.out).toContain(
      'note: You reached the master over loopback; this line uses VIBEM_RUN_MASTER_URL (10.0.1.140)',
    );
    expect(r.out.join('\n')).not.toContain('127.0.0.1');
  });

  it('an older master (no bootstrap_url): the CLI origin, no note', async () => {
    const r = await provision(created);
    expect(r.out).toContain(
      'on the new machine (Linux with systemd, arm64/amd64): curl -fsSL http://127.0.0.1:3100/bootstrap/vbp_secret | sudo sh',
    );
    expect(r.out.join('\n')).not.toContain('note:');
  });
});
