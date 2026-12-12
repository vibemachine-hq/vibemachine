// The clone stall snapshot (VM-1569): what a stalled clone container or host process tree was doing, captured by the
// node before the stop. Docker through a fake engine (top, exec, inspect, networks); the host source on real processes.
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  CLONE_SNAPSHOT_MAX_CHARS,
  captureCloneSnapshot,
  dockerSnapshotSource,
  hostSnapshotSource,
  parseProcNetTcp,
  type SnapshotEngine,
} from './clone-snapshot.js';

// 172.18.0.5:41234 → 172.18.0.2:3100 ESTABLISHED (send-q 0x10), a listener, and IPv6 loopback + an IPv4-mapped peer.
const TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 050012AC:A0B2 020012AC:0C1C 01 00000010:00000000 00:00000000 00000000  1000        0 4242 1 0 20 4 30 10 -1',
  '   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4243 1 0 20 4 30 10 -1',
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 00000000000000000000000001000000:1F90 0000000000000000FFFF0000020012AC:0C1C 01 00000000:00000020 00:00000000 00000000  1000        0 4244 1 0 20 4 30 10 -1',
].join('\n');

const NOW = Date.parse('2026-12-11T23:30:00Z');

/** A fake Docker engine: `top` rows, the exec output and the container's networks; `fail` makes a call reject. */
function fakeEngine(
  procs: string[][],
  opts: { fail?: 'top' | 'exec' | 'inspect'; hang?: 'exec'; clash?: boolean } = {},
): SnapshotEngine & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    json<T>(method: string, path: string): Promise<T> {
      calls.push(`${method} ${path}`);
      if (path.includes('/top')) {
        if (opts.fail === 'top') return Promise.reject(new Error('top: 500'));
        return Promise.resolve({
          Titles: ['PID', 'PPID', 'STAT', 'WCHAN', 'ELAPSED', 'COMMAND'],
          Processes: procs,
        } as T);
      }
      if (path.startsWith('/containers/')) {
        if (opts.fail === 'inspect') return Promise.reject(new Error('no such container'));
        return Promise.resolve({
          NetworkSettings: {
            Networks: { 'vibem-proj-p1': { IPAddress: '172.18.0.5', MacAddress: '02:42:ac:12:00:05' } },
          },
        } as T);
      }
      return Promise.resolve({
        Created: '2026-12-11T23:27:00Z',
        Containers: {
          aaa: { Name: 'vibem-run-r1-clone', IPv4Address: '172.18.0.5/16', MacAddress: '02:42:ac:12:00:05' },
          bbb: {
            Name: 'vibem-run-r2',
            IPv4Address: opts.clash ? '172.18.0.5/16' : '172.18.0.6/16',
            MacAddress: '02:42:ac:12:00:06',
          },
          ccc: { Name: 'vibem-node', IPv4Address: '172.18.0.2/16', MacAddress: '02:42:ac:12:00:02' },
        },
      } as T);
    },
    exec(_id: string, cmd: readonly string[]): Promise<string> {
      calls.push(`exec ${cmd.join(' ')}`);
      if (opts.fail === 'exec') return Promise.reject(new Error('container is not running'));
      if (opts.hang === 'exec') return new Promise(() => undefined);
      return Promise.resolve(TCP);
    },
  };
}

describe('parseProcNetTcp (VM-1569)', () => {
  it('decodes IPv4, IPv6 and IPv4-mapped addresses, states and queues; skips headers', () => {
    const s = parseProcNetTcp(TCP);
    expect(s).toEqual([
      {
        local: '172.18.0.5:41138',
        remote: '172.18.0.2:3100',
        state: 'ESTABLISHED',
        txQueue: 16,
        rxQueue: 0,
        inode: '4242',
      },
      { local: '127.0.0.1:8080', remote: '0.0.0.0:0', state: 'LISTEN', txQueue: 0, rxQueue: 0, inode: '4243' },
      { local: '[::1]:8080', remote: '172.18.0.2:3100', state: 'ESTABLISHED', txQueue: 0, rxQueue: 32, inode: '4244' },
    ]);
  });
});

describe('clone stall snapshot of a container (VM-1569)', () => {
  it("git's remote helper with an established connection, the network's endpoints, age and users", async () => {
    const engine = fakeEngine([
      ['1', '0', 'Ss', 'do_wait', '02:10', '/sbin/tini -g -- /entrypoint.sh true'],
      ['7', '1', 'S', 'do_wait', '02:10', 'node /usr/local/lib/vibem/vibem-clone.mjs /vibem/meta/clone-plan.json'],
      ['9', '7', 'S', 'do_wait', '02:09', 'git clone --progress --no-checkout origin http://git.example.invalid/a.git'],
      ['10', '9', 'S', 'wait_woken', '02:09', 'git-remote-https origin https://git.example.invalid/a.git'],
    ]);
    const text = await captureCloneSnapshot(
      dockerSnapshotSource(engine, 'cid', () => 2),
      { now: () => NOW },
    );
    expect(text).toContain("git's remote helper is running (git-remote-https)");
    expect(text).toContain('2 established TCP connection(s)');
    expect(text).toContain('10 9 S wait_woken 02:09  git-remote-https origin');
    expect(text).toContain('172.18.0.5:41138 → 172.18.0.2:3100 ESTABLISHED send-q 16 recv-q 0');
    // Connections before listeners.
    expect(text.indexOf('ESTABLISHED')).toBeLessThan(text.indexOf('LISTEN'));
    expect(text).toContain(
      'network vibem-proj-p1: ip 172.18.0.5, mac 02:42:ac:12:00:05, created 2026-12-11T23:27:00Z (3 min ago), 3 endpoint(s), held by 2 session(s) of this node',
    );
    expect(text).toContain('  vibem-run-r2 172.18.0.6/16 02:42:ac:12:00:06');
    expect(text).not.toContain('clash');
    expect(engine.calls).toContain('exec sh -c cat /proc/net/tcp /proc/net/tcp6 2>/dev/null');
    expect(engine.calls.some((c) => c.includes('/top?ps_args='))).toBe(true);
  });

  it('an attach that never delivered stdin: sh waiting in read, no git; an address clash is flagged', async () => {
    const engine = fakeEngine([['1', '0', 'Ss', 'pipe_read', '05:00', '/bin/sh /entrypoint.sh true']], { clash: true });
    const text = await captureCloneSnapshot(dockerSnapshotSource(engine, 'cid'), { now: () => NOW });
    expect(text).toContain(
      '- no git process: the entrypoint shell has not started the clone and waits in read (the session secrets on stdin never arrived?)',
    );
    expect(text).toContain('! address clash: 172.18.0.5 on 2 endpoints');
  });

  it('a failing or hanging part is reported in the text, the rest is kept, within the budget', async () => {
    const procs = [['1', '0', 'S', '-', '00:10', 'sh']];
    const failed = await captureCloneSnapshot(dockerSnapshotSource(fakeEngine(procs, { fail: 'top' }), 'cid'));
    expect(failed).toContain('processes: unavailable (top: 500)');
    expect(failed).toContain('tcp sockets (3):');
    const noInspect = await captureCloneSnapshot(dockerSnapshotSource(fakeEngine(procs, { fail: 'inspect' }), 'cid'));
    expect(noInspect).toContain('networks: unavailable (no such container)');
    const t0 = Date.now();
    const hung = await captureCloneSnapshot(dockerSnapshotSource(fakeEngine(procs, { hang: 'exec' }), 'cid'), {
      timeoutMs: 50,
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(hung).toContain('tcp sockets: unavailable (no answer in time)');
    expect(hung).toContain('processes (1):');
  });

  it('redacts secrets and stays bounded', async () => {
    const many = Array.from({ length: 200 }, (_, i) => [
      String(i + 2),
      '1',
      'S',
      '-',
      '00:01',
      `git fetch https://x:s3cr3t-value-here@git.example.invalid/r${i}.git VIBEM_GIT_READ_TOKEN=${'a'.repeat(30)} ${'p'.repeat(400)}`,
    ]);
    const text = await captureCloneSnapshot(dockerSnapshotSource(fakeEngine(many), 'cid'), {
      secrets: ['s3cr3t-value-here'],
    });
    expect(text).not.toContain('s3cr3t-value-here');
    expect(text).not.toContain('a'.repeat(30));
    expect(text).toContain('… 180 more');
    expect(text.length).toBeLessThanOrEqual(CLONE_SNAPSHOT_MAX_CHARS);
    expect(text.split('\n').every((l) => l.length <= 200)).toBe(true);
  });
});

describe('clone stall snapshot of a host process tree (VM-1569)', () => {
  it('a shell waiting for stdin that never comes: its tree, no git, no sockets', async () => {
    // An entrypoint whose stdin (the session secrets) never arrives: `read` blocks.
    const child = spawn('sh', ['-c', 'IFS= read -r vibem_secrets; sleep 30'], { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const text = await captureCloneSnapshot(hostSnapshotSource(child.pid!));
      expect(text).toContain('processes (1):');
      expect(text).toMatch(new RegExp(`  ${child.pid} \\d+ S .*sh -c IFS= read -r vibem_secrets`));
      expect(text).toContain('- no git process: the entrypoint shell has not started the clone');
      expect(text).toContain('tcp sockets (0):');
    } finally {
      child.kill('SIGKILL');
    }
  });
});
