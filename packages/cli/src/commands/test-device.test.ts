// `vibem test-device take` (VM-3120): waits with the reason, connects by the device's type, writes the credential to a
// private file and never prints it.
import { describe, expect, it } from 'vitest';
import { fakeIO } from '../../test/io.js';
import type { CliIO } from '../io.js';
// Loaded with the file: on a busy machine the first command would else pay for it within its time limit.
import './test-device.js';
import { main } from '../index.js';

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nmadeup\n-----END OPENSSH PRIVATE KEY-----'; // secret-scan: allow (fake)
const DEVICE = {
  id: '01MB26PXCMBWNDSSK944C8KY01',
  name: 'Lab Board',
  connection: { type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' },
  node: null,
  labels: [],
  facts: null,
  notes: 'Do not flash it.',
  allowed_projects: [],
  all_projects: true,
  online: true,
  holder: null,
  owner_use: null,
};

/** A master whose device is held by another run for the first `busy` takes. */
function session(busy: number, secret: string, access: object = {}, exec?: CliIO['exec']) {
  let takes = 0;
  const posted: unknown[] = [];
  const io = fakeIO({
    env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't', VIBEM_RUN_ID: 'R1' },
    fetch: ((url: string, init: { body?: string }) => {
      if (url.endsWith('/facts')) posted.push(JSON.parse(init.body!));
      const take = url.endsWith('/take');
      const held = take && takes++ < busy;
      const body = held
        ? { error: { code: 'conflict', message: 'it is in use by run R0', details: { reason: 'device_locked' } } }
        : take
          ? DEVICE
          : {
              name: DEVICE.name,
              connection: DEVICE.connection,
              adb_serial: null,
              dev_path: null,
              notes: '',
              secret,
              ...access,
            };
      return Promise.resolve({
        status: held ? 409 : 200,
        ok: !held,
        statusText: '',
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    }) as never,
  });
  return Object.assign(io, { posted }, exec ? { exec } : {});
}

const FILE = '/tmp/vibem-devices-R1/lab-board';

describe('vibem test-device take', () => {
  it('waits, says why once, and hands a key over as a private file', async () => {
    const io = session(3, KEY, {}, () => Promise.resolve({ code: 0, out: 'vibem.os=Linux\nvibem.arch=aarch64' }));
    expect(await main(['test-device', 'take', 'Lab Board', '--wait'], io)).toBe(0);
    expect(io.stderr.filter((l) => l.includes('in use by run R0'))).toHaveLength(1);
    expect(io.files.get(FILE)).toEqual({ content: `${KEY}\n`, mode: 0o600 });
    const out = io.stdout.join('\n');
    expect(out).toContain(`ssh -i ${FILE} -o StrictHostKeyChecking=accept-new -p 22 root@192.0.2.20`);
    expect(out).toContain('Do not flash it.');
    expect(out).not.toContain('madeup');
    expect(io.posted).toMatchObject([{ os: 'linux', arch: 'arm64' }]);
  });

  it('without --wait it says who has it and fails; a password goes through sshpass', async () => {
    const held = session(1, KEY);
    expect(await main(['test-device', 'take', 'Lab Board'], held)).toBe(1);
    expect(held.stderr.join('\n')).toContain('in use by run R0');
    const io = session(0, 'made-up-password', {}, () => Promise.resolve({ code: 0, out: '' })); // secret-scan: allow (fake)
    expect(await main(['test-device', 'take', 'Lab Board', '--json'], io)).toBe(0);
    expect(io.files.get(FILE)!.content).toBe('made-up-password');
    expect(io.stdout.join('')).toContain(`sshpass -f ${FILE} ssh`);
    expect(io.stdout.join('')).not.toContain('made-up-password');
  });

  /** An adb whose device answers `state` until its server was started with the key of `home`. */
  const fakeAdb = (accepts: string) => {
    const calls: string[] = [];
    let home = '';
    const exec: CliIO['exec'] = (cmd, args, { env }) => {
      calls.push([cmd, ...args].join(' ').slice(0, 60));
      if (args[0] === 'start-server') home = env!.HOME!;
      const ok = home.includes(accepts);
      if (args[2] === 'get-state') {
        return Promise.resolve(ok ? { code: 0, out: 'device' } : { code: 1, out: 'error: device unauthorized.' });
      }
      return Promise.resolve({ code: 0, out: args[2] === 'shell' ? 'vibem.os=android\nvibem.api_level=34' : '' });
    };
    return { calls, exec };
  };
  const PHONE = { name: 'Phone', connection: { type: 'adb_wifi', host: '192.0.2.30', port: 5555 } };

  it('Android: a server that knows the key, connected, the serial printed', async () => {
    const { calls, exec } = fakeAdb('phone');
    const io = session(0, KEY, { ...PHONE, adb_serial: '192.0.2.30:5555' }, exec);
    expect(await main(['test-device', 'take', 'Phone'], io)).toBe(0);
    expect(calls.slice(0, 4)).toEqual([
      'adb kill-server',
      'adb start-server',
      'adb connect 192.0.2.30:5555',
      'adb -s 192.0.2.30:5555 get-state',
    ]);
    expect(io.files.get('/tmp/vibem-devices-R1/phone.adb_key')).toEqual({ content: `${KEY}\n`, mode: 0o600 });
    expect(io.stdout.join('\n')).toContain('adb -s 192.0.2.30:5555 shell');
    expect(io.stdout.join('\n')).not.toContain('madeup');
    expect(io.posted).toMatchObject([{ os: 'android', api_level: 34 }]);
  });

  it('Android that does not accept the key: says what to do; without adb it names the tool', async () => {
    const access = { ...PHONE, connection: { type: 'adb_usb', device_id: 'D1' }, adb_serial: 'PHONE1' };
    let t = 0;
    const io = Object.assign(session(0, KEY, access, fakeAdb('never').exec), { now: () => (t += 10_000) });
    expect(await main(['test-device', 'take', 'Phone'], io)).toBe(1);
    expect(io.stderr.join('\n')).toContain('tap "Always allow" on its screen');
    const bare = session(0, KEY, access, () => Promise.resolve({ code: null, out: '' }));
    expect(await main(['test-device', 'take', 'Phone'], bare)).toBe(1);
    expect(bare.stderr.join('\n')).toContain('vibem tool add android-tools');
  });
});

describe('vibem test-device add', () => {
  it.each([
    [['--ssh', 'root@192.0.2.20:2222'], { type: 'ssh', host: '192.0.2.20', port: 2222, username: 'root' }],
    [['--ssh', 'board.local'], { type: 'ssh', host: 'board.local', port: 22, username: '' }],
    [['--adb', '192.0.2.30'], { type: 'adb_wifi', host: '192.0.2.30', port: 5555 }],
    [['--adb', '[2001:db8::7]:4000'], { type: 'adb_wifi', host: '2001:db8::7', port: 4000 }],
    [['--adb', '2001:db8::7'], { type: 'adb_wifi', host: '2001:db8::7', port: 5555 }],
    [['--node-device', 'D1'], { type: 'node', device_id: 'D1' }],
  ])('%j', async (args, connection) => {
    let body: unknown;
    const io = fakeIO({
      env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't' },
      fetch: ((_url: string, init: { body: string }) => {
        body = JSON.parse(init.body);
        return Promise.resolve({
          status: 201,
          ok: true,
          statusText: '',
          text: () => Promise.resolve(JSON.stringify(DEVICE)),
        });
      }) as never,
    });
    expect(await main(['test-device', 'add', 'X', ...args, '--label', 'tv,arm64'], io)).toBe(0);
    expect(body).toEqual({ name: 'X', connection, labels: ['tv', 'arm64'] });
  });
});

describe('vibem test-device found', () => {
  it('lists what nodes found with the command that adds each', async () => {
    const node = { id: 'N1', name: 'pi' };
    const items = [
      { name: 'Pixel 7', connection: { type: 'adb_usb', device_id: 'D1' }, serial: 'S1', node },
      { name: 'Tablet', connection: { type: 'adb_wifi', host: '192.0.2.30', port: 37123 }, serial: null, node },
      { name: 'nas', connection: { type: 'ssh', host: '192.0.2.40', port: 22, username: '' }, serial: null, node },
    ];
    const io = fakeIO({
      env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't' },
      fetch: (() =>
        Promise.resolve({
          ...{ status: 200, ok: true, statusText: '' },
          text: () => Promise.resolve(JSON.stringify({ items })),
        })) as never,
    });
    expect(await main(['test-device', 'found'], io)).toBe(0);
    const out = io.stdout.join('\n');
    expect(out).toContain('serial S1');
    expect(out).toContain('vibem test-device add "Pixel 7" --adb-usb D1');
    expect(out).toContain('vibem test-device add "Tablet" --adb 192.0.2.30:37123');
    expect(out).toContain('vibem test-device add "nas" --ssh 192.0.2.40:22');
  });
});

describe('task add --test-device (VM-3129)', () => {
  const add = async (...devices: string[]) => {
    let sent: { requirements?: unknown } | undefined;
    const io = fakeIO({
      env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't', VIBEM_PROJECT: 'shop' },
      fetch: ((_url: string, init: { body?: string }) => {
        if (init.body) sent = JSON.parse(init.body) as typeof sent;
        const task = {
          id: 'T1',
          key: 'SHO-1',
          title: 'x',
          status: 'ready',
          priority: 2,
          type: 'feature',
          milestone_id: 'M',
        };
        return Promise.resolve({
          status: 200,
          ok: true,
          statusText: '',
          text: () => Promise.resolve(JSON.stringify(task)),
        });
      }) as never,
    });
    const code = await main(['task', 'add', 'x', ...devices.flatMap((d) => ['--test-device', d])], io);
    return { code, sent: sent?.requirements };
  };

  it('sends names and properties apart, and refuses a text it cannot read', async () => {
    expect(await add('Lab Board', 'os=android, api>=30, label=tv')).toEqual({
      code: 0,
      sent: { devices: ['Lab Board'], test_devices: [{ os: 'android', min_api_level: 30, labels: ['tv'] }] },
    });
    expect(await add('api=30')).toEqual({ code: 2, sent: undefined });
  });
});
