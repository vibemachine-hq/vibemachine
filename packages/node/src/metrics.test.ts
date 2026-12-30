import { describe, expect, it } from 'vitest';
import {
  MetricsCollector,
  parseMemoryPressure,
  planOfLogin,
  fileCacheBytes,
  unreclaimableBytes,
  type CpuTimes,
  type MetricsProbe,
} from './metrics.js';

const MiB = 1024 * 1024;

const GB = 1024 ** 3;

/** A fake OS: files and directories by path, commands by `cmd args`. */
function fakeProbe(opts: {
  files?: Record<string, string>;
  commands?: Record<string, string>;
  cpu?: CpuTimes[][];
  docker?: boolean;
}): MetricsProbe & { execCalls: string[] } {
  const files = opts.files ?? {};
  const cpu = [...(opts.cpu ?? [[{ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }]])];
  const execCalls: string[] = [];
  return {
    execCalls,
    cpuTimes: () => (cpu.length > 1 ? cpu.shift()! : cpu[0]!),
    loadavg: () => [1.5, 1.234, 0.5],
    memory: () => ({ total: 8 * GB, free: 2 * GB }),
    disk: () => Promise.resolve({ total: 100 * GB, free: 60 * GB }),
    readFile: (path) => (path in files ? Promise.resolve(files[path]!) : Promise.reject(new Error(`ENOENT ${path}`))),
    readdir: (path) => {
      const prefix = `${path.replace(/\/$/, '')}/`;
      const names = new Set(
        Object.keys(files)
          .filter((f) => f.startsWith(prefix))
          .map((f) => f.slice(prefix.length).split('/')[0]!),
      );
      return names.size ? Promise.resolve([...names]) : Promise.reject(new Error(`ENOENT ${path}`));
    },
    exec: (cmd, args) => {
      const key = [cmd, ...args].join(' ');
      execCalls.push(key);
      return key in (opts.commands ?? {})
        ? Promise.resolve(opts.commands![key]!)
        : Promise.reject(new Error(`ENOENT ${cmd}`));
    },
    dockerPing: () => Promise.resolve(opts.docker ?? false),
  };
}

const t = (busy: number, idle: number): CpuTimes => ({ user: busy, nice: 0, sys: 0, idle, irq: 0 });

describe('MetricsCollector (task 31)', () => {
  it('Raspberry Pi: every heartbeat field, vcgencmd throttling, CLIs and accounts', async () => {
    const probe = fakeProbe({
      files: {
        '/sys/class/thermal/thermal_zone0/temp': '54321\n',
        '/sys/class/thermal/thermal_zone0/type': 'cpu-thermal\n',
        '/home/n/.claude/.credentials.json': '{}',
        '/home/n/.config/vibemachine/accounts/claude/work/.credentials.json': '{}',
        '/home/n/.config/vibemachine/accounts/claude/empty/README': '',
        '/home/n/.config/vibemachine/accounts/codex/main/auth.json': '{}',
        // Node data dir logins (task 41): accounts/<account>/<provider>/<credential file>.
        '/data/accounts/codex-pi/codex/auth.json': '{}',
        '/data/accounts/01M86FZHSRF01VPGYT0000000A/claude/.credentials.json': '{}',
        '/data/accounts/half/codex/config.toml': '',
        // The node container's cgroup (task VM-551): 230 MB charged, 256 MB limit; what the kernel cannot reclaim
        // (VM-600) = 140 anon + 4 shmem + 18 kernel - 3 reclaimable slab + 1 sock = 160 MB, file cache left out.
        '/sys/fs/cgroup/memory.current': `${230 * 1024 * 1024}\n`,
        '/sys/fs/cgroup/memory.peak': `${230 * 1024 * 1024}\n`,
        '/sys/fs/cgroup/memory.max': `${256 * 1024 * 1024}\n`,
        '/sys/fs/cgroup/memory.stat': [
          `anon ${140 * MiB}`,
          `file ${70 * MiB}`,
          `kernel ${18 * MiB}`,
          `shmem ${4 * MiB}`,
          `sock ${1 * MiB}`,
          `active_file ${30 * MiB}`,
          `inactive_file ${36 * MiB}`,
          `slab_reclaimable ${3 * MiB}`,
          `slab_unreclaimable ${5 * MiB}`,
          '',
        ].join('\n'),
      },
      commands: {
        'vcgencmd get_throttled': 'throttled=0x50000\n',
        'claude --version': '2.1.325 (Claude Code)\n',
        'codex --version': 'codex-cli 0.163.0\n',
        'git --version': 'git version 2.39.5\n',
      },
      cpu: [
        [t(0, 0), t(0, 0)],
        [t(30, 70), t(10, 90)],
      ],
      docker: true,
    });
    const c = new MetricsCollector({
      probe: {
        ...probe,
        rss: () => 90 * 1024 * 1024,
        heap: () => ({ used: 60 * 1024 * 1024, limit: 163 * 1024 * 1024 }),
        heapLive: () => 41 * 1024 * 1024,
      },
      home: '/home/n',
      dataAccountsDir: '/data/accounts',
      now: () => Date.parse('2026-11-25T10:00:00Z'),
    });
    const hb = await c.collect();
    expect(hb).toEqual({
      at: '2026-11-25T10:00:00.000Z',
      cpu: 20,
      cpus: 2,
      load: [1.5, 1.23, 0.5],
      ram: { total_mb: 8192, free_mb: 2048 },
      disk: { total_mb: 102400, free_mb: 61440 },
      temperature: 54.3,
      throttling: '0x50000',
      running_runs: [],
      docker_ok: true,
      clis: { claude: '2.1.325 (Claude Code)', codex: 'codex-cli 0.163.0', git: 'git version 2.39.5' },
      // The node user's own ~/.claude is not an account (never mounted, SPEC §17.30).
      accounts: ['claude/01M86FZHSRF01VPGYT0000000A', 'codex/codex-pi', 'claude/work', 'codex/main'],
      agent_memory: {
        rss_mb: 90,
        used_mb: 160,
        // The file cache beside it (VM-687): `file` of memory.stat.
        file_mb: 70,
        peak_mb: 230,
        limit_mb: 256,
        // The V8 heap against its own limit (VM-592).
        heap_used_mb: 60,
        heap_limit_mb: 163,
        // Left after the last major GC (VM-726).
        heap_live_mb: 41,
      },
    });
  });

  it('used memory leaves out file cache, active as well as inactive (VM-600)', () => {
    // A master+node container with SQLite pages and logs in its page cache: 600 MB charged, 450 MB of it file cache.
    const stat = [
      `anon ${120 * MiB}`,
      `file ${450 * MiB}`,
      `kernel ${25 * MiB}`,
      `kernel_stack ${2 * MiB}`,
      `pagetables ${3 * MiB}`,
      `shmem 0`,
      `sock 0`,
      `active_file ${380 * MiB}`,
      `inactive_file ${70 * MiB}`,
      `slab_reclaimable ${15 * MiB}`,
      `slab_unreclaimable ${5 * MiB}`,
      '',
    ].join('\n');
    expect(unreclaimableBytes(600 * MiB, stat)).toBe(130 * MiB);
    // Before VM-600 this was memory.current - inactive_file = 530 MB: 69 % of a 768 MB limit, a false warning near 80 %.
    // Older kernels without `kernel`: its parts.
    const parts = stat.replace(/^kernel \d+\n/m, '');
    expect(unreclaimableBytes(600 * MiB, parts)).toBe(130 * MiB);
    // Without `anon` (no full memory.stat): memory.current minus both file LRUs.
    expect(unreclaimableBytes(600 * MiB, `active_file ${380 * MiB}\ninactive_file ${70 * MiB}\n`)).toBe(150 * MiB);
    expect(unreclaimableBytes(null, '')).toBeNull();
    // Never above what the cgroup is charged.
    expect(unreclaimableBytes(100 * MiB, stat)).toBe(100 * MiB);
  });

  it('file cache: memory.stat file, else both file LRUs, null without either (VM-687)', () => {
    expect(fileCacheBytes(`anon ${120 * MiB}\nfile ${450 * MiB}\nactive_file ${380 * MiB}\n`)).toBe(450 * MiB);
    expect(fileCacheBytes(`active_file ${380 * MiB}\ninactive_file ${70 * MiB}\n`)).toBe(450 * MiB);
    expect(fileCacheBytes('')).toBeNull();
  });

  it('reports the container size the entrypoint sized the heap for, when it did (VM-686)', async () => {
    const sized = await new MetricsCollector({ probe: { ...fakeProbe({}), heapSizedForMb: () => 512 } }).collect();
    expect(sized.agent_memory?.heap_sized_for_mb).toBe(512);
    const byHand = await new MetricsCollector({
      probe: { ...fakeProbe({}), heapSizedForMb: () => undefined },
    }).collect();
    expect(byHand.agent_memory).not.toHaveProperty('heap_sized_for_mb');
  });

  it('the in-process node of master+node marks its memory as shared with the master (VM-600)', async () => {
    const shared = await new MetricsCollector({ probe: fakeProbe({}), withMaster: true }).collect();
    expect(shared.agent_memory?.with_master).toBe(true);
    const own = await new MetricsCollector({ probe: fakeProbe({}) }).collect();
    expect(own.agent_memory).not.toHaveProperty('with_master');
  });

  it("the agent's memory without cgroup v2 files, or unlimited: only RSS is known (VM-551)", async () => {
    const none = await new MetricsCollector({ probe: { ...fakeProbe({}), rss: () => 50 * 1024 * 1024 } }).collect();
    expect(none.agent_memory).toMatchObject({
      rss_mb: 50,
      used_mb: null,
      file_mb: null,
      peak_mb: null,
      limit_mb: null,
    });
    // The heap is this process's own (VM-592).
    expect(none.agent_memory!.heap_limit_mb).toBeGreaterThan(none.agent_memory!.heap_used_mb!);
    const unlimited = await new MetricsCollector({
      probe: {
        ...fakeProbe({ files: { '/sys/fs/cgroup/memory.max': 'max\n', '/sys/fs/cgroup/memory.current': '1048576\n' } }),
        rss: () => 0,
      },
    }).collect();
    expect(unlimited.agent_memory).toMatchObject({ rss_mb: 0, used_mb: 1, peak_mb: null, limit_mb: null });
  });

  it('without vcgencmd access the rpi_volt under-voltage alarm gives the throttling bit', async () => {
    const files = {
      '/sys/class/hwmon/hwmon4/name': 'rpi_volt\n',
      '/sys/class/hwmon/hwmon4/in0_lcrit_alarm': '1\n',
    };
    expect((await new MetricsCollector({ probe: fakeProbe({ files }) }).collect()).throttling).toBe('0x1');
    files['/sys/class/hwmon/hwmon4/in0_lcrit_alarm'] = '0\n';
    expect((await new MetricsCollector({ probe: fakeProbe({ files }) }).collect()).throttling).toBe('0x0');
  });

  it('x86 host: hottest CPU-like thermal zone, no throttling, docker down, nothing logged in', async () => {
    const probe = fakeProbe({
      files: {
        '/sys/class/thermal/thermal_zone0/temp': '27800',
        '/sys/class/thermal/thermal_zone0/type': 'acpitz',
        '/sys/class/thermal/thermal_zone1/temp': '61000',
        '/sys/class/thermal/thermal_zone1/type': 'x86_pkg_temp',
        '/sys/class/thermal/thermal_zone2/temp': '48000',
        '/sys/class/thermal/thermal_zone2/type': 'iwlwifi_1',
      },
      commands: { 'docker --version': 'Docker version 28.0.1, build x\n' },
    });
    const hb = await new MetricsCollector({ probe, home: '/root' }).collect();
    expect(hb.temperature).toBe(61);
    expect(hb.throttling).toBeNull();
    expect(hb.docker_ok).toBe(false);
    expect(hb.runtimes).toBeUndefined();
    // Run runtimes the node offers (task 467).
    const withHost = new MetricsCollector({ probe, home: '/root', runtimes: () => ['docker', 'host'] });
    expect((await withHost.collect()).runtimes).toEqual(['docker', 'host']);
    expect(hb.clis).toEqual({ docker: 'Docker version 28.0.1, build x' });
    expect(hb.accounts).toEqual([]);
  });

  it('falls back to a CPU hwmon sensor, then to zone 0, then null', async () => {
    const hwmon = fakeProbe({
      files: {
        '/sys/class/hwmon/hwmon0/name': 'nvme',
        '/sys/class/hwmon/hwmon0/temp1_input': '40000',
        '/sys/class/hwmon/hwmon1/name': 'coretemp',
        '/sys/class/hwmon/hwmon1/temp1_input': '55500',
      },
    });
    expect((await new MetricsCollector({ probe: hwmon }).collect()).temperature).toBe(55.5);
    const zone0 = fakeProbe({
      files: {
        '/sys/class/thermal/thermal_zone0/temp': '33000',
        '/sys/class/thermal/thermal_zone0/type': 'acpitz',
      },
    });
    expect((await new MetricsCollector({ probe: zone0 }).collect()).temperature).toBe(33);
    expect((await new MetricsCollector({ probe: fakeProbe({}) }).collect()).temperature).toBeNull();
  });

  it('caches CLI versions and accounts; CPU is the busy share since the previous heartbeat', async () => {
    let now = 0;
    const probe = fakeProbe({
      commands: { 'git --version': 'git version 2\n' },
      cpu: [[t(0, 0)], [t(50, 50)], [t(50, 150)]],
    });
    const c = new MetricsCollector({ probe, now: () => now, slowEveryMs: 60_000, runningRuns: () => ['r1'] });
    const first = await c.collect();
    expect(first.cpu).toBe(50);
    expect(first.running_runs).toEqual(['r1']);
    const versionCalls = () => probe.execCalls.filter((x) => x.endsWith('--version')).length;
    expect(versionCalls()).toBe(4);
    now = 30_000;
    expect((await c.collect()).cpu).toBe(0);
    expect(versionCalls()).toBe(4);
    now = 61_000;
    await c.collect();
    expect(versionCalls()).toBe(8);
  });

  it('invalidateAccounts rescans accounts at the next heartbeat, also when it happens mid-heartbeat (task 281)', async () => {
    const files: Record<string, string> = {};
    const probe = fakeProbe({ files });
    const c = new MetricsCollector({ probe, now: () => 0, slowEveryMs: 60_000, dataAccountsDir: '/data/accounts' });
    expect((await c.collect()).accounts).toEqual([]);
    files['/data/accounts/codex-pi/codex/auth.json'] = '{}';
    expect((await c.collect()).accounts).toEqual([]); // cached
    c.invalidateAccounts();
    expect((await c.collect()).accounts).toEqual(['codex/codex-pi']);
    // A login that ends while a heartbeat is being collected: the heartbeat must not carry the old list.
    delete files['/data/accounts/codex-pi/codex/auth.json'];
    c.invalidateAccounts();
    const pending = c.collect();
    files['/data/accounts/codex-pi/codex/auth.json'] = '{}';
    c.invalidateAccounts();
    expect((await pending).accounts).toEqual(['codex/codex-pi']);
  });

  it('the real probe reads this host', async () => {
    const hb = await new MetricsCollector().collect();
    expect(hb.ram?.total_mb).toBeGreaterThan(0);
    expect(hb.disk?.total_mb).toBeGreaterThan(0);
    expect(hb.cpu).toBeGreaterThanOrEqual(0);
    expect(typeof hb.docker_ok).toBe('boolean');
    expect(hb.clis).toBeTypeOf('object');
  });

  it('reports disk usage from a background measurement at most every diskEveryMs (task 132)', async () => {
    let t = Date.parse('2026-11-25T10:00:00Z');
    let calls = 0;
    const c = new MetricsCollector({
      probe: fakeProbe({ files: {} }),
      now: () => t,
      diskEveryMs: 60_000,
      diskUsage: () => {
        calls++;
        return Promise.resolve({
          measured_at: new Date(t).toISOString(),
          images_mb: 1,
          caches_mb: 2,
          workspaces_mb: 3,
          total_mb: 6,
          runs: { R1: 3 },
        });
      },
    });
    // The first heartbeat starts the measurement without waiting for it.
    expect((await c.collect()).disk_usage).toBeUndefined();
    await c.diskSettled();
    const hb = await c.collect();
    expect(hb.disk_usage).toEqual({
      measured_at: '2026-11-25T10:00:00.000Z',
      images_mb: 1,
      caches_mb: 2,
      workspaces_mb: 3,
      total_mb: 6,
    });
    expect(hb.run_disk_mb).toEqual({ R1: 3 });
    expect(calls).toBe(1);
    t += 61_000;
    await c.collect();
    expect(calls).toBe(2);
  });

  it('keeps the last report when a measurement fails and logs it once until one succeeds (VM-2433)', async () => {
    let t = Date.parse('2026-11-25T10:00:00Z');
    let fail = false;
    const logs: string[] = [];
    const c = new MetricsCollector({
      probe: fakeProbe({ files: {} }),
      now: () => t,
      diskEveryMs: 60_000,
      log: (m) => logs.push(m),
      diskUsage: () =>
        fail
          ? Promise.reject(new Error('measuring /d/cache took longer than 1800 s'))
          : Promise.resolve({
              measured_at: 'first',
              images_mb: 1,
              caches_mb: 2,
              workspaces_mb: 3,
              total_mb: 6,
              runs: { R1: 3 },
            }),
    });
    const beat = async () => {
      t += 61_000;
      await c.collect();
      await c.diskSettled();
      return c.collect();
    };
    await beat();
    fail = true;
    await beat();
    const hb = await beat();
    expect(hb.disk_usage?.total_mb).toBe(6);
    expect(hb.run_disk_mb).toEqual({ R1: 3 });
    expect(logs).toEqual([
      'disk usage not measured (the one of first stays): measuring /d/cache took longer than 1800 s',
    ]);
    fail = false;
    await beat();
    fail = true;
    await beat();
    expect(logs).toHaveLength(2);
  });
});

describe('memory PSI (VM-1317)', () => {
  const PSI =
    'some avg10=12.50 avg60=4.20 avg300=1.00 total=123456\nfull avg10=3.10 avg60=0.90 avg300=0.20 total=6543\n';

  it('parses some and full avg10/avg60; a kernel without a full line gives null; junk gives nothing', () => {
    expect(parseMemoryPressure(PSI)).toEqual({ some_avg10: 12.5, some_avg60: 4.2, full_avg10: 3.1, full_avg60: 0.9 });
    expect(parseMemoryPressure('some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')).toEqual({
      some_avg10: 0,
      some_avg60: 0,
      full_avg10: null,
      full_avg60: null,
    });
    expect(parseMemoryPressure(undefined)).toBeUndefined();
    expect(parseMemoryPressure('')).toBeUndefined();
    expect(parseMemoryPressure('full avg10=1.00 avg60=1.00 avg300=1.00 total=1')).toBeUndefined();
  });

  it('the full and the quick heartbeat carry it; absent without PSI', async () => {
    const withPsi = new MetricsCollector({ probe: { ...fakeProbe({}), memoryPressure: () => PSI } });
    const hb = await withPsi.collect();
    expect(hb.memory_pressure).toEqual({ some_avg10: 12.5, some_avg60: 4.2, full_avg10: 3.1, full_avg60: 0.9 });
    expect(withPsi.quick().memory_pressure?.full_avg10).toBe(3.1);
    const noPsi = new MetricsCollector({ probe: { ...fakeProbe({}), memoryPressure: () => undefined } });
    expect((await noPsi.collect()).memory_pressure).toBeUndefined();
    expect('memory_pressure' in noPsi.quick()).toBe(false);
    const throwing = new MetricsCollector({
      probe: {
        ...fakeProbe({}),
        memoryPressure: () => {
          throw new Error('EOPNOTSUPP');
        },
      },
    });
    expect((await throwing.collect()).memory_pressure).toBeUndefined();
  });
});

describe('planOfLogin (VM-970)', () => {
  it('Claude: subscriptionType, Max told apart by rateLimitTier', () => {
    const claude = (o: object) => JSON.stringify({ claudeAiOauth: { accessToken: 'x', ...o } });
    expect(planOfLogin('claude', claude({ subscriptionType: 'pro' }))).toBe('pro');
    expect(planOfLogin('claude', claude({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' }))).toBe(
      'max_20x',
    );
    expect(planOfLogin('claude', claude({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }))).toBe(
      'max_5x',
    );
    expect(planOfLogin('claude', claude({ subscriptionType: 'max' }))).toBe('max');
    expect(planOfLogin('claude', claude({}))).toBeNull();
    expect(planOfLogin('claude', 'not json')).toBeNull();
  });

  it("Codex: the id token's chatgpt_plan_type claim", () => {
    const claims = Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } }),
    ).toString('base64url');
    expect(planOfLogin('codex', JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }))).toBe('pro');
    expect(planOfLogin('codex', JSON.stringify({ OPENAI_API_KEY: 'sk-x' }))).toBeNull();
    expect(planOfLogin('codex', JSON.stringify({ tokens: { id_token: 'garbage' } }))).toBeNull();
  });

  it('looks at the network in the background, once a minute, and keeps the last answer (VM-3128)', async () => {
    let now = 0;
    let rounds = 0;
    const phone = { service: 'adb' as const, host: '192.0.2.30', port: 5555, instance: 'adb-A', name: 'A' };
    const network = () => (rounds++ ? Promise.reject(new Error('no network')) : Promise.resolve([phone]));
    const m = new MetricsCollector({ probe: fakeProbe({}), network, now: () => now });
    expect((await m.collect()).network).toBeUndefined();
    await m.networkSettled();
    now = 59_000;
    expect((await m.collect()).network).toEqual([phone]);
    expect(rounds).toBe(1);
    now = 60_000;
    await m.collect();
    await m.networkSettled();
    expect(rounds).toBe(2);
    expect((await m.collect()).network).toEqual([phone]);
  });
});
