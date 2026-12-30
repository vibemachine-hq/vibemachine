// `vibem netdev take` (VM-3120): waits with the reason, writes the credential to a private file and never prints it.
import { describe, expect, it } from 'vitest';
import { fakeIO } from '../../test/io.js';
import { main } from '../index.js';

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nmadeup\n-----END OPENSSH PRIVATE KEY-----'; // secret-scan: allow (fake)
const DEVICE = {
  id: '01MB26PXCMBWNDSSK944C8KY01',
  name: 'Lab Board',
  host: '192.0.2.20',
  port: 22,
  username: 'root',
  notes: 'Do not flash it.',
  allowed_projects: [],
  all_projects: true,
  online: true,
  holder: null,
  owner_use: null,
};

/** A master whose device is held by another run for the first `busy` takes. */
function session(busy: number, secret: string) {
  let takes = 0;
  const io = fakeIO({
    env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't', VIBEM_RUN_ID: 'R1' },
    fetch: ((url: string) => {
      const take = url.endsWith('/take');
      const held = take && takes++ < busy;
      const body = held
        ? { error: { code: 'conflict', message: 'it is in use by run R0', details: { reason: 'device_locked' } } }
        : take
          ? DEVICE
          : { host: DEVICE.host, port: 22, username: 'root', secret };
      return Promise.resolve({
        status: held ? 409 : 200,
        ok: !held,
        statusText: '',
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    }) as never,
  });
  return io;
}

const FILE = '/tmp/vibem-devices-R1/lab-board';

describe('vibem netdev take', () => {
  it('waits, says why once, and hands a key over as a private file', async () => {
    const io = session(3, KEY);
    expect(await main(['netdev', 'take', 'Lab Board', '--wait'], io)).toBe(0);
    expect(io.stderr.filter((l) => l.includes('in use by run R0'))).toHaveLength(1);
    expect(io.files.get(FILE)).toEqual({ content: `${KEY}\n`, mode: 0o600 });
    const out = io.stdout.join('\n');
    expect(out).toContain(`ssh -i ${FILE} -p 22 root@192.0.2.20`);
    expect(out).toContain('Do not flash it.');
    expect(out).not.toContain('madeup');
  });

  it('without --wait it says who has it and fails; a password goes through sshpass', async () => {
    const held = session(1, KEY);
    expect(await main(['netdev', 'take', 'Lab Board'], held)).toBe(1);
    expect(held.stderr.join('\n')).toContain('in use by run R0');
    const io = session(0, 'made-up-password'); // secret-scan: allow (fake)
    expect(await main(['netdev', 'take', 'Lab Board', '--json'], io)).toBe(0);
    expect(io.files.get(FILE)!.content).toBe('made-up-password');
    expect(io.stdout.join('')).toContain(`sshpass -f ${FILE} ssh`);
    expect(io.stdout.join('')).not.toContain('made-up-password');
  });
});
