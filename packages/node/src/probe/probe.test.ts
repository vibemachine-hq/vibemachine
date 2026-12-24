// The provisioning probe (task 503): inventory from a fake machine, registration (state 0600, token removed), and
// commands only inside a session announced on the current connection.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MasterToProbeMessage, ProbeExecResult, ProbeToMasterMessage } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROBE_EXIT_UNREGISTERED, ProbeClient, runAsProbe, type ProbeRunFn, type ProbeWebSocket } from './client.js';
import { collectInventory, parseDf, parseLsblk, parseLspci, type ProbeHost } from './inventory.js';

const fakeHost = (over: Partial<ProbeHost> = {}): ProbeHost => {
  const files: Record<string, string> = {
    '/etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\n',
    '/proc/meminfo': 'MemTotal:        8000000 kB\nSwapTotal:       2097152 kB\n',
  };
  const tools: Record<string, string> = {
    df:
      'Filesystem Type 1-blocks Used Available Capacity Mounted on\n' +
      '/dev/nvme0n1p2 ext4 491000000000 200000000000 270000000000 43% /\n' +
      '/dev/sda1 ext4 1000000000000 1000000000 990000000000 1% /mnt/data disk\n',
    lsblk: JSON.stringify({
      blockdevices: [
        { name: 'loop0', type: 'loop', size: 1, mountpoint: null },
        {
          name: 'nvme0n1',
          type: 'disk',
          size: 500107862016,
          mountpoint: null,
          model: 'Samsung SSD 980 ',
          children: [{ name: 'nvme0n1p2', type: 'part', size: 499000000000, mountpoints: ['/'] }],
        },
      ],
    }),
    lspci:
      '00:02.0 "VGA compatible controller" "Intel Corporation" "UHD Graphics 620" -r07 "Lenovo" "x"\n' +
      '01:00.0 "3D controller" "NVIDIA Corporation" "GA107M [GeForce RTX 3050 Mobile]" "x" "y"\n' +
      '00:1f.3 "Audio device" "Intel Corporation" "Sunrise Point" "x" "y"\n',
    docker: 'Docker version 27.3.1, build ce12230\n',
  };
  return {
    readFile: (p) => Promise.resolve(files[p] ?? null),
    exists: (p) => Promise.resolve(p === '/dev/kvm'),
    run: (cmd, args) => {
      if (cmd === 'systemctl')
        return Promise.resolve({ code: 0, stdout: args[1] === 'ssh.service' ? 'active\n' : 'inactive\n' });
      const out = tools[cmd];
      return Promise.resolve(out === undefined ? { code: null, stdout: '' } : { code: 0, stdout: out });
    },
    hostname: () => 'gpu-box',
    arch: () => 'x64',
    kernel: () => '6.1.0-26-amd64',
    cpus: () => [{ model: 'Intel(R) Core(TM) i7 ' }, { model: 'x' }],
    networkInterfaces: () => ({
      lo: [{ address: '127.0.0.1', internal: true } as never],
      eth0: [{ address: '10.0.1.50', internal: false } as never],
    }),
    now: () => Date.parse('2026-11-28T12:00:00Z'),
    ...over,
  };
};

describe('probe inventory (task 503)', () => {
  it('reports OS, CPU/RAM, disks, GPUs, KVM, SSH, runtimes and network; missing tools stay empty', async () => {
    const inv = await collectInventory(fakeHost());
    expect(inv).toMatchObject({
      hostname: 'gpu-box',
      arch: 'amd64',
      os: { id: 'debian', id_like: [], name: 'Debian GNU/Linux 12 (bookworm)', version: '12' },
      cpu: { count: 2, model: 'Intel(R) Core(TM) i7' },
      memory_mb: 7813,
      swap_mb: 2048,
      kvm: true,
      ssh: true,
      desktop: false,
      runtimes: { docker: 'Docker version 27.3.1, build ce12230', podman: null, nix: null },
      network: [{ name: 'eth0', addresses: ['10.0.1.50'] }],
      nvidia_driver: null,
      notes: [],
    });
    expect(inv.filesystems).toEqual([
      { mount: '/', fs: 'ext4', size_gb: 457.3, free_gb: 251.5 },
      { mount: '/mnt/data disk', fs: 'ext4', size_gb: 931.3, free_gb: 922 },
    ]);
    expect(inv.block_devices).toEqual([
      { name: 'nvme0n1', type: 'disk', size_gb: 465.8, mount: null, model: 'Samsung SSD 980' },
      { name: 'nvme0n1p2', type: 'part', size_gb: 464.7, mount: '/', model: null },
    ]);
    expect(inv.gpus).toEqual([
      { vendor: 'Intel Corporation', model: 'UHD Graphics 620' },
      { vendor: 'NVIDIA Corporation', model: 'GA107M [GeForce RTX 3050 Mobile]' },
    ]);
    const bare = await collectInventory(
      fakeHost({ readFile: () => Promise.resolve(null), run: () => Promise.resolve({ code: null, stdout: '' }) }),
    );
    expect(bare).toMatchObject({ filesystems: [], block_devices: [], gpus: [], memory_mb: 0 });
    expect(bare.notes).toEqual([
      '/etc/os-release is missing or empty',
      'df failed or is not available: no filesystem list',
      'lsblk is not available: no block device list',
    ]);
    expect(parseDf('header only\n')).toEqual([]);
    expect(parseLsblk('not json')).toEqual([]);
    expect(parseLspci('')).toEqual([]);
  });

  it('one broken mount (df exits 1) does not hide the other filesystems; a cut-off line is left out (VM-2435)', async () => {
    const stdout =
      'Filesystem Type 1-blocks Used Available Capacity Mounted on\n' +
      '/dev/nvme0n1p2 ext4 491000000000 200000000000 270000000000 43% /\n';
    const root = { mount: '/', fs: 'ext4', size_gb: 457.3, free_gb: 251.5 };
    const withDf = (code: number | null, out: string) =>
      collectInventory(
        fakeHost({ run: (cmd) => Promise.resolve(cmd === 'df' ? { code, stdout: out } : { code: 0, stdout: '' }) }),
      );
    expect((await withDf(0, stdout)).notes).toEqual([]);
    const broken = await withDf(1, stdout);
    expect(broken.filesystems).toEqual([root]);
    expect(broken.notes).toEqual(['df failed on a mount: the filesystem list may be incomplete']);
    const stopped = await withDf(null, `${stdout}/dev/sda1 ext4 1000 10 990 1% /mn`);
    expect(stopped.filesystems).toEqual([root]);
  });
});

class FakeSocket implements ProbeWebSocket {
  readyState = 0;
  onopen: ProbeWebSocket['onopen'] = null;
  onmessage: ProbeWebSocket['onmessage'] = null;
  onclose: ProbeWebSocket['onclose'] = null;
  onerror: ProbeWebSocket['onerror'] = null;
  sent: ProbeToMasterMessage[] = [];
  constructor(readonly headers: Record<string, string>) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as ProbeToMasterMessage);
  }
  ping(): void {}
  on(): void {}
  close(): void {
    this.readyState = 3;
  }
  terminate(): void {
    this.drop();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(msg: MasterToProbeMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
  /** What `ws` does when the master refuses the upgrade: an error naming the status, then close 1006. */
  refuse(status: number): void {
    this.onerror?.({ message: `Unexpected server response: ${status}` });
    this.drop();
  }
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('probe client (task 503)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-probe-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ok: ProbeExecResult = {
    ok: true,
    exit_code: 0,
    signal: null,
    timed_out: false,
    stdout: 'hi\n',
    stderr: '',
    truncated: false,
    error: null,
  };

  const setup = (status = 201, token: string | null = 'vbm_prov_x', probeId = '01M8P0000000000000000000AA') => {
    const sockets: FakeSocket[] = [];
    const ran: string[] = [];
    const registered: unknown[] = [];
    const logs: string[] = [];
    writeFileSync(
      join(dir, 'probe.env'),
      'VIBEM_MASTER=https://pi:3100\nVIBEM_PROVISION_TOKEN=vbm_prov_x\nVIBEM_CA_FILE=/c\n',
    );
    const run: ProbeRunFn = (command, _t, onOutput) => {
      ran.push('argv' in command ? command.argv.join(' ') : command.script);
      onOutput('stdout', 'hi\n');
      return Promise.resolve(ok);
    };
    const client = new ProbeClient({
      master: 'https://pi:3100',
      token: token ?? undefined,
      log: (m) => logs.push(m),
      statePath: join(dir, 'probe.state'),
      envPath: join(dir, 'probe.env'),
      hello: () => ({ proto: 1, version: '0.4.0', hostname: 'gpu-box', arch: 'amd64', os: 'Debian' }),
      host: fakeHost(),
      connect: (_url, headers) => {
        const s = new FakeSocket(headers);
        sockets.push(s);
        return s;
      },
      register: (_m, body) => {
        registered.push(body);
        return Promise.resolve(
          status === 201
            ? { status, body: { probe: { id: probeId, name: 'gpu box' }, secret: `vbm_probe_${probeId.slice(-2)}` } }
            : { status, body: { error: { message: 'invalid, used or expired provisioning token' } } },
        );
      },
      run,
      initialBackoffMs: 5,
    });
    return { client, sockets, ran, registered, logs };
  };

  it('registers once: state 0600, the token leaves the env file, the next start reuses the state', async () => {
    const { client, registered } = setup();
    expect(await client.ensureRegistered()).toBe(true);
    expect(registered).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'probe.state'), 'utf8'))).toEqual({
      probe_id: '01M8P0000000000000000000AA',
      secret: 'vbm_probe_AA',
    });
    expect(statSync(join(dir, 'probe.state')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'probe.env'), 'utf8')).toBe('VIBEM_MASTER=https://pi:3100\nVIBEM_CA_FILE=/c\n');
    // A restart: the token is gone from the env file, the state is used.
    const again = setup(201, null);
    expect(await again.client.ensureRegistered()).toBe(true);
    expect(again.registered).toEqual([]);
  });

  it('an old state and a new token (a new bootstrap line): registers anew; a used token falls back to the state (task VM-176)', async () => {
    const old = setup(201, 'vbm_prov_old', '01M8P0000000000000000000OL');
    await old.client.ensureRegistered();
    const fresh = setup(201, 'vbm_prov_new', '01M8P0000000000000000000NW');
    expect(await fresh.client.ensureRegistered()).toBe(true);
    expect(fresh.registered).toEqual([expect.objectContaining({ token: 'vbm_prov_new' })]);
    expect(JSON.parse(readFileSync(join(dir, 'probe.state'), 'utf8')).probe_id).toBe('01M8P0000000000000000000NW');
    // A token that was used already (restart before it left the env file): the saved registration.
    const used = setup(401, 'vbm_prov_new');
    expect(await used.client.ensureRegistered()).toBe(true);
    expect(used.logs.join('\n')).toContain('using the saved registration (probe 01M8P0000000000000000000NW)');
    expect(readFileSync(join(dir, 'probe.env'), 'utf8')).not.toContain('VIBEM_PROVISION_TOKEN');
  });

  it('a failing connection keeps retrying and logs why; it never ends by itself (task VM-176)', async () => {
    const { client, sockets, logs } = setup();
    await client.ensureRegistered();
    client.start();
    let ended = false;
    void client.exited.then(() => (ended = true));
    sockets[0]!.onerror?.({ message: 'connect ECONNREFUSED 10.0.1.5:3100' });
    sockets[0]!.drop();
    await new Promise((r) => setTimeout(r, 30));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    sockets.at(-1)!.drop(4409);
    await new Promise((r) => setTimeout(r, 30));
    expect(logs).toContain('connection closed (code 1006; connect ECONNREFUSED 10.0.1.5:3100)');
    expect(logs).toContain('connection closed (code 4409)');
    // The same close again within a minute: not logged again.
    const n = logs.length;
    const last = sockets.at(-1)!;
    last.drop(4409);
    await new Promise((r) => setTimeout(r, 30));
    expect(logs.length).toBe(n);
    expect(ended).toBe(false);
    client.stop();
  });

  it('the master rejects the saved secret: registers again with a token, else exits 78 with a clear message (task VM-176)', async () => {
    // With a token (the bootstrap line still in the env): a new registration, then a connection with the new secret.
    const a = setup(201, 'vbm_prov_x', '01M8P0000000000000000000AB');
    await a.client.ensureRegistered();
    a.client.start();
    a.sockets[0]!.refuse(401);
    await new Promise((r) => setTimeout(r, 40));
    expect(a.registered).toHaveLength(2);
    expect(a.sockets.at(-1)!.headers).toEqual({ authorization: 'Bearer vbm_probe_AB' });
    a.client.stop();
    // Without a token: exit 78 and a message that says what to do.
    const b = setup(201, null);
    expect(await b.client.ensureRegistered()).toBe(true);
    b.client.start();
    b.sockets[0]!.refuse(401);
    expect(await b.client.exited).toBe(PROBE_EXIT_UNREGISTERED);
    expect(b.logs.join('\n')).toMatch(/the master does not know this probe .*run a new bootstrap line/);
    await new Promise((r) => setTimeout(r, 30));
    expect(b.sockets).toHaveLength(1);
  });

  it('a dead token without state does not register (the unit stops on exit 78)', async () => {
    const { client } = setup(401);
    expect(await client.ensureRegistered()).toBe(false);
    expect(PROBE_EXIT_UNREGISTERED).toBe(78);
  });

  it('hello + inventory on welcome; commands only for sessions opened on this connection', async () => {
    const { client, sockets, ran } = setup();
    await client.ensureRegistered();
    client.start();
    const ws = sockets[0]!;
    expect(ws.headers).toEqual({ authorization: 'Bearer vbm_probe_AA' });
    ws.open();
    expect(ws.sent[0]).toMatchObject({ type: 'hello', hello: { hostname: 'gpu-box' } });
    ws.deliver({ type: 'welcome', probe_id: '01M8P0000000000000000000AA', name: 'gpu box' });
    await tick();
    expect(ws.sent[1]).toMatchObject({ type: 'inventory', inventory: { hostname: 'gpu-box', kvm: true } });
    // Outside a session: refused, nothing ran.
    ws.deliver({ type: 'exec', request_id: 'r1', session_id: 's1', command: { argv: ['id'] }, timeout_s: 10 });
    await tick();
    expect(ran).toEqual([]);
    expect(ws.sent.at(-1)).toMatchObject({
      type: 'exec.result',
      request_id: 'r1',
      result: { ok: false, error: expect.stringMatching(/refused/) },
    });
    ws.deliver({ type: 'session.open', session_id: 's1' });
    ws.deliver({ type: 'exec', request_id: 'r2', session_id: 's1', command: { script: 'echo hi' }, timeout_s: 10 });
    await tick();
    expect(ran).toEqual(['echo hi']);
    expect(ws.sent.slice(-2)).toEqual([
      { type: 'exec.output', request_id: 'r2', stream: 'stdout', data: 'hi\n' },
      { type: 'exec.result', request_id: 'r2', result: ok },
    ]);
    // Another session id is still refused; a closed session too.
    ws.deliver({ type: 'exec', request_id: 'r3', session_id: 's2', command: { argv: ['id'] }, timeout_s: 10 });
    ws.deliver({ type: 'session.close', session_id: 's1' });
    ws.deliver({ type: 'exec', request_id: 'r4', session_id: 's1', command: { argv: ['id'] }, timeout_s: 10 });
    await tick();
    expect(ran).toEqual(['echo hi']);
    // A new connection forgets the sessions: the master must announce them again.
    ws.deliver({ type: 'session.open', session_id: 's1' });
    ws.drop();
    await new Promise((r) => setTimeout(r, 30));
    const ws2 = sockets[1]!;
    ws2.open();
    ws2.deliver({ type: 'exec', request_id: 'r5', session_id: 's1', command: { argv: ['id'] }, timeout_s: 10 });
    await tick();
    expect(ran).toEqual(['echo hi']);
    expect(ws2.sent.at(-1)).toMatchObject({ type: 'exec.result', result: { error: expect.stringMatching(/refused/) } });
    client.stop();
  });
});

describe('runAsProbe (task 503)', () => {
  it('runs argv and scripts, reports exit codes and stops a command at its timeout', async () => {
    const chunks: string[] = [];
    const r = await runAsProbe({ script: 'echo out; echo err >&2; exit 3' }, 10, (_s, d) => chunks.push(d));
    expect(r).toMatchObject({ ok: false, exit_code: 3, stdout: 'out\n', stderr: 'err\n', timed_out: false });
    expect(chunks.join('')).toContain('out');
    expect(await runAsProbe({ argv: ['true'] }, 10, () => undefined)).toMatchObject({ ok: true, exit_code: 0 });
    const slow = await runAsProbe({ script: 'sleep 30' }, 1, () => undefined);
    expect(slow).toMatchObject({ ok: false, timed_out: true });
    expect((await runAsProbe({ argv: ['/nonexistent-tool'] }, 5, () => undefined)).error).toMatch(/ENOENT/);
  });
});
