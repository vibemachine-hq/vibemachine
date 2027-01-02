#!/usr/bin/env node
// Seeds a throwaway master database with demo data for UI checks (browser screenshots, task 73 e2e): projects (one
// with a long Cyrillic name), tasks, open inbox items of every kind, active and finished runs with usage, a node with
// a fresh heartbeat, accounts and activity. Uses the built master (`pnpm build` first). Never point it at a real
// instance's database.
//
//   node scripts/seed-ui.mjs <data-dir>        (creates <data-dir>/vibemachine.db, then start the master on it)
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeAdapter } from '../packages/agent-adapters/dist/claude.js';
import { CodexAdapter } from '../packages/agent-adapters/dist/codex.js';
import { createMasterDatabase } from '../packages/master/dist/db/index.js';
import { ArtifactService, LocalArtifactStore } from '../packages/master/dist/artifacts/index.js';
import { FileTranscriptStore } from '../packages/master/dist/transcripts/store.js';
import { loadMasterKey } from '../packages/master/dist/secrets/key.js';
import { SecretVault } from '../packages/master/dist/secrets/vault.js';
import { VERSION } from '../packages/shared/dist/constants.js';
import { deflateSync } from 'node:zlib';
import { addWorkerEvent, appendInput, appendTurn } from './seed-worker-events.mjs';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/seed-ui.mjs <data-dir>');
  process.exit(2);
}
mkdirSync(resolve(dir), { recursive: true });
const db = createMasterDatabase({ path: join(resolve(dir), 'vibemachine.db') });
const r = db.repos;
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();

const shop = r.projects.create({ slug: 'shop', name: 'Shop' });
const music = r.projects.create({ slug: 'sync-music', name: 'Sync Music' });
const long = r.projects.create({
  slug: 'kvartyrna-bukhhalteriia',
  name: 'Квартирна бухгалтерія — облік комунальних платежів і лічильників',
});

// Lanes off for the long-named project (VM-1259 flow; the default workflow.max_dev_runs 8 allows lanes, VM-1723).
r.projects.update(long.id, { config_overrides: { workflow: { max_dev_runs: 1 } } });

// Pinned sidebar projects (task 539): Sync Music is pinned, so the sidebar shows the Pinned group.
// The seeded master shows everything (VM-1779: a new install starts simple; the e2e flow switches it there and back).
r.preferences.put({ pinned_projects: [music.id], ui_mode: 'expert' });

// Workshop (task 331): asleep for a while, two runbooks (ask-first with inputs, auto), a monthly schedule, a summary.
const tv = r.projects.create({ slug: 'tcl-tv-cleanup', name: 'TCL TV cleanup', kind: 'workshop' });
r.projects.update(tv.id, { dormant_since: iso(60 * 24 * 3) });
const debloat = r.runbooks.create({
  project_id: tv.id,
  name: 'Re-apply debloat',
  prompt:
    'Connect to the TV at {{ip}} with adb.\nUninstall {{packages}} and everything in debloat.txt.\nReboot and check.',
  inputs: [
    { name: 'ip', description: 'address of the TV' },
    { name: 'packages', default: 'com.tcl.ads com.tcl.recommend', description: 'apps to remove' },
  ],
  requires: { tools: ['adb'], devices: ['tcl-tv'] },
  expected_result: 'No ad apps left after the reboot; Netflix and YouTube start.',
  created_by: 'owner',
});
r.runbooks.create({
  project_id: tv.id,
  name: 'Firmware check',
  prompt: 'Read the firmware version over adb and compare it with the one in notes.md.',
  policy: 'auto',
  created_by: `controller:${tv.id}`,
});
// Task VM-31: asks to run whenever the TV comes online.
r.runbooks.create({
  project_id: tv.id,
  name: 'Check ads after reconnect',
  prompt: 'List the installed packages over adb and say which ad apps came back.',
  trigger: { kind: 'device_online', device: 'TCL TV' },
  created_by: 'owner',
});
r.schedules.create({
  project_id: tv.id,
  name: 'Monthly debloat',
  cron: '0 9 1 * *',
  action: { kind: 'runbook', runbook_id: debloat.id, inputs: { ip: '10.0.1.61' } },
  enabled: true,
  next_run_at: iso(-60 * 24 * 4),
  created_by: 'owner',
});
// An attached upstream tool (task 442, the Chat tab's right column VM-712): a read-only reference repo.
r.repos.create({
  project_id: tv.id,
  name: 'uad',
  role: 'reference',
  remote: 'https://github.com/0x192/universal-android-debloater.git',
  path: 'tools/uad',
});
r.memory.create({
  project_id: tv.id,
  kind: 'run_summary',
  title: 'chat: the ads are back after the update',
  body:
    "Asked: the ads came back after last night's update. Found 4 removed packages re-enabled by firmware " +
    'V8-T658T02 and removed them again; saved the steps as the runbook Re-apply debloat. Open: YouTube shows a ' +
    'first-run screen once. Files: debloat.txt, notes.md.',
  tags: ['chat', 'workshop'],
  source: 'system',
});

// The node agent runs the master's version: an older one adds 'node agent X (master Y)' to the updates digest (VM-486).
const node = r.nodes.create({ name: 'pi5-master', arch: 'arm64', vibem_version: VERSION });
// Devices discovered on it (task 518): an exposed USB stick and an unplugged serial adapter.
r.devices.create({
  node_id: node.id,
  kind: 'block',
  match: { vendor: '0781', product: '5567', serial: '4C530001' },
  name: 'SanDisk Cruzer Blade (30 GB)',
  label: 'backup stick',
  dev_path: '/dev/sda',
  connected: true,
  expose: true,
  protect: 'readonly',
});
// A PCI GPU whose container runtime is missing (task VM-189).
r.devices.create({
  node_id: node.id,
  kind: 'gpu',
  match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
  name: 'NVIDIA 0x2786 (nvidia)',
  dev_path: '/dev/dri/renderD128',
  connected: true,
  gpu: {
    vendor: 'nvidia',
    model: 'NVIDIA GeForce RTX 4060 Ti',
    vram_mb: 16380,
    driver: 'nvidia 550.54.14',
    index: 0,
    unavailable: 'Docker has no nvidia runtime: install nvidia-container-toolkit',
  },
});
r.devices.create({
  node_id: node.id,
  kind: 'serial',
  match: { vendor: '0403', product: '6001', path: '1-2' },
  name: 'FTDI FT232R USB UART',
  dev_path: null,
  connected: false,
});
// Test devices (VM-3120): over SSH, Android over Wi-Fi with its facts, and one the owner uses.
const noFacts = { model: null, os: null, os_version: null, api_level: null, arch: null, screen: null };
for (const [d, state] of [
  [
    {
      name: 'Lab Board',
      connection: { type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' },
      labels: ['arm64'],
      notes: 'Do not flash the firmware.',
    },
    { online: true },
  ],
  [
    {
      name: 'Living room TV',
      connection: { type: 'adb_wifi', host: '192.0.2.30', port: 5555 },
      labels: ['tv', 'android'],
    },
    {
      online: true,
      facts: {
        ...{ ...noFacts, model: 'Acme Vision 55', os: 'android', os_version: '12', api_level: 31, arch: 'arm64' },
        ...{ screen: '3840x2160', battery_percent: null, free_mb: 5300 },
      },
      facts_at: iso(60),
      owner_use: { since: iso(10), until: null, note: 'film evening' },
    },
  ],
  [
    { name: 'Old phone', connection: { type: 'adb_wifi', host: '192.0.2.31', port: 5555 }, labels: [] },
    { online: false },
  ],
]) {
  const row = r.testDevices.create({ credential: null, notes: '', allowed_projects: [], all_projects: true, ...d });
  r.testDevices.setState(row.id, state);
}
// The node agent's own log as the master kept it (task VM-470): every level, a long line, non-Latin text.
r.nodeLogs.append(
  node.id,
  'seed-boot',
  [
    ['info', 'data dir /var/lib/vibemachine/node'],
    ['info', 'vibem CLI bundle /var/lib/vibemachine/node/cli/vibem-0.4.0.tgz'],
    ['info', 'state connecting'],
    ['warn', 'disconnected (1006): retry in 2 s'],
    ['info', 'state connected'],
    [
      'error',
      'image pull failed: vibemachine-run:0.4.0: no space left on device (write /var/lib/docker/tmp/GetImageBlob482913: [REDACTED])',
    ],
    ['info', `inventory: 14 containers, 9 images, 6 volumes, 3 networks; ${'layer sha256:4f2a… '.repeat(12)}`],
    ['warn', 'disk 91 % full on / — the disk GC runs at 90 %'],
    ['info', 'деплой у «бухгалтерія»: ціль prod-pi готова'],
    ['info', 'run 01JRUN0000000000000000000 started (claude, 2048 MB)'],
  ].map(([level, text], i) => ({ seq: i + 1, at: new Date(now - (10 - i) * 60_000).toISOString(), level, text })),
  new Date(now - 30_000).toISOString(),
);
// Resource history (task VM-310): 30 days of 15-minute buckets and 24 h of 1-minute buckets, a daily CPU wave, memory
// creeping up, disk filling slowly; the node was offline for 20 minutes two hours ago (a gap in the lines).
db.transaction(() => {
  const wave = (ms) => 0.5 + 0.5 * Math.sin((ms / 86_400_000) * 2 * Math.PI);
  const jitter = (ms) => (Math.sin(ms / 7_919_000) + Math.sin(ms / 1_303_000)) / 2;
  const values = (ms, ago) => ({
    cpu: Math.max(2, Math.min(98, 12 + 55 * wave(ms) + 15 * jitter(ms))),
    load1: 0.3 + 3 * wave(ms),
    mem_used_mb: 3200 + 1800 * wave(ms) + 300 * jitter(ms) - ago / 3_600_000,
    mem_total_mb: 8064,
    disk_used_mb: 180_000 - (ago / 86_400_000) * 1500,
    disk_total_mb: 480_000,
    temperature: 48 + 18 * wave(ms),
    // The agent's own memory (task VM-687): heap creeping up in an hourly sawtooth (GC), working set and file cache
    // beside it in a 768 MB container.
    agent_rss_mb: 300 + 40 * wave(ms),
    agent_heap_used_mb: 180 + 60 * ((ms / 3_600_000) % 1) + 20 * jitter(ms),
    agent_heap_limit_mb: 576,
    // What the last major GC left (task VM-726): flat with a slow creep, under the sawtooth.
    agent_heap_live_mb: 140 + 10 * jitter(ms) - ago / 8_640_000,
    agent_used_mb: 280 + 50 * wave(ms),
    agent_file_mb: 360 + 30 * jitter(ms),
    agent_limit_mb: 768,
  });
  for (const [by, step, keep] of [
    ['15m', 15 * 60_000, 30 * 86_400_000],
    ['1m', 60_000, 86_400_000],
  ]) {
    for (let at = Math.floor((now - keep) / step) * step; at <= now; at += step) {
      const ago = now - at;
      if (ago > 100 * 60_000 && ago < 120 * 60_000) continue;
      for (let i = 0; i < 2; i++)
        r.nodeSamples.add(node.id, by, new Date(at).toISOString(), values(at + i * 20_000, ago));
    }
  }
  // The master's own memory (task VM-723): a master without an in-process node in a 1 GB container — heap in an
  // hourly sawtooth over a slowly creeping live heap, working set and file cache beside it; restarted 20 minutes ago
  // after being down for 5 minutes (a gap in the lines).
  const master = (ms, ago) => ({
    rss_mb: 420 + 60 * wave(ms),
    heap_used_mb: 220 + 90 * ((ms / 3_600_000) % 1) + 25 * jitter(ms),
    heap_limit_mb: 768,
    heap_live_mb: 170 + 15 * jitter(ms) - ago / 60_000_000,
    used_mb: 460 + 80 * wave(ms),
    file_mb: 240 + 40 * jitter(ms),
    limit_mb: 1024,
    with_node: false,
  });
  for (const [by, step, keep] of [
    ['15m', 15 * 60_000, 30 * 86_400_000],
    ['1m', 60_000, 86_400_000],
  ]) {
    for (let at = Math.floor((now - keep) / step) * step; at <= now; at += step) {
      const ago = now - at;
      if (ago > 20 * 60_000 && ago < 25 * 60_000) continue;
      for (let i = 0; i < 4; i++) r.masterSamples.add(by, new Date(at).toISOString(), master(at + i * 15_000, ago));
    }
  }
  // Database statistics (tasks VM-1135/1136/1137): a file growing about 2 MB a day from 40 MB, the WAL in a sawtooth
  // up to a few MB, write p95 mostly under 3 ms with a slow spell 6 hours ago; table sizes every 15 minutes (events
  // growing). The test master's own samples join the newest bucket.
  const dbBase = now - 30 * 86_400_000;
  const dbSample = (ms, ago, withTables) => {
    const file = Math.round(40 * 1024 ** 2 + ((ms - dbBase) / 86_400_000) * 2 * 1024 ** 2);
    const wal = Math.round((0.5 + 3 * ((ms / 900_000) % 1)) * 1024 ** 2);
    const slow = ago > 6 * 3_600_000 && ago < 6.5 * 3_600_000;
    return {
      file_bytes: file,
      wal_bytes: wal,
      page_count: Math.round(file / 4096),
      freelist_pages: 120,
      timing: {
        write_count: 40,
        write_p50_ms: 0.4 + 0.1 * jitter(ms),
        write_p95_ms: slow ? 35 + 10 * jitter(ms) : 1.8 + jitter(ms),
        write_max_ms: slow ? 180 : 6 + 2 * jitter(ms),
        read_count: 1200,
        read_p95_ms: 0.15 + 0.05 * jitter(ms),
        lock_failures: slow ? 1 : 0,
      },
      ...(withTables
        ? {
            tables: {
              events: [30_000 + Math.round((ms - dbBase) / 60_000), Math.round(file * 0.55)],
              tasks: [1000, 4 * 1024 ** 2],
            },
          }
        : {}),
    };
  };
  for (const [by, step, keep] of [
    ['15m', 15 * 60_000, 30 * 86_400_000],
    ['1m', 60_000, 86_400_000],
  ]) {
    for (let at = Math.floor((now - keep) / step) * step; at <= now; at += step) {
      r.dbSamples.add(by, new Date(at).toISOString(), dbSample(at, now - at, by === '15m'));
    }
  }
});
r.nodes.update(node.id, {
  last_heartbeat: {
    at: new Date(now - 5000).toISOString(),
    cpu: 43,
    cpus: 4,
    ram: { total_mb: 8064, free_mb: 3500 },
    disk: { total_mb: 480_000, free_mb: 300_000 },
    temperature: 64.2,
    throttling: '0x0',
    running_runs: [],
    clis: { claude: '2.1.332', codex: '0.172.0', git: '2.47.3', docker: '28.5.1' },
    accounts: ['claude/claude-main'],
    clock_skew_ms: 12,
    // Live GPU use (task VM-191).
    gpu_usage: [
      {
        pci: '0000:01:00.0',
        vendor: 'nvidia',
        index: 0,
        utilization_pct: 64,
        vram_used_mb: 6144,
        vram_total_mb: 16380,
      },
    ],
    // System facts (task VM-133).
    system: {
      collected_at: new Date(now - 20_000).toISOString(),
      hostname: 'pi5-master',
      os: { name: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.47+rpt-rpi-2712', arch: 'arm64' },
      uptime_s: 1_210_000,
      cpu: { model: 'Cortex-A76', cores: 4 },
      swap: { total_mb: 2047, free_mb: 1500 },
      mounts: [
        { path: '/', fs: 'ext4', total_mb: 480_000, free_mb: 300_000 },
        { path: '/boot/firmware', fs: 'vfat', total_mb: 510, free_mb: 430 },
        {
          path: '/mnt/very/long/mount/point/for/the/backup/disk/of/the/owner',
          fs: 'btrfs',
          total_mb: 3_800_000,
          free_mb: 2_100_000,
        },
      ],
      docker: {
        version: '28.5.1',
        storage_driver: 'overlayfs',
        root_dir: '/var/lib/docker',
        cgroup_version: '2',
        cgroup_driver: 'systemd',
        rootless: false,
        runtimes: ['io.containerd.runc.v2', 'runc'],
      },
      host: { systemd: 'systemd 257 (257.7-1)', host_runtime: 'root (runs as 1001:1001)', in_container: true },
      network: {
        addresses: [
          { iface: 'eth0', address: '10.0.1.20' },
          { iface: 'wlan0', address: 'fe80::1c2a:3bff:fe4d:5e6f' },
        ],
        master_url: 'https://10.0.1.20:3200',
      },
      vibem: { version: VERSION, protocol: 27, data_dir: '/var/lib/vibemachine' },
      // Container platforms, native + QEMU-emulated (task VM-509).
      platforms: {
        checked_at: new Date(now - 60_000).toISOString(),
        native: 'linux/arm64',
        emulated: ['linux/amd64'],
        source: 'host-inspect',
        note: null,
      },
      // Pending OS updates of the host (task VM-37).
      updates: {
        checked_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
        manager: 'apt',
        source: 'container',
        count: 3,
        security: 1,
        packages: [
          { name: 'bash', from: '5.2.15-2+b7', to: '5.2.15-2+b8' },
          { name: 'docker-ce', from: '5:28.5.1-1~debian.12~bookworm', to: '5:28.5.2-1~debian.12~bookworm' },
          { name: 'tzdata', from: '2025b-0+deb12u1', to: '2025b-0+deb12u2' },
        ],
        reboot_required: true,
      },
    },
  },
});
// Provisioning (task 512): two machines that ran the bootstrap line, each with a plan waiting for the owner — `gpu box`
// stays as seeded (screens), `lab pc` is approved by the e2e flow.
const inventoryOf = (hostname, arch, gpu) => ({
  collected_at: iso(3),
  hostname,
  arch,
  kernel: arch === 'amd64' ? '6.1.0-18-amd64' : '6.6.31+rpt-rpi-2712',
  os: { id: 'debian', id_like: [], name: 'Debian GNU/Linux', version: '12' },
  cpu: { count: 8, model: arch === 'amd64' ? 'AMD Ryzen 7 5700G with Radeon Graphics' : 'Cortex-A76' },
  memory_mb: 32_768,
  swap_mb: 0,
  filesystems: [
    { mount: '/', fs: 'ext4', size_gb: 915.8, free_gb: 801.2 },
    { mount: '/boot/efi', fs: 'vfat', size_gb: 0.5, free_gb: 0.49 },
  ],
  block_devices: [{ name: 'nvme0n1', type: 'disk', size_gb: 931.5, mount: null, model: 'Samsung SSD 980 1TB' }],
  gpus: gpu ? [{ vendor: 'NVIDIA', model: 'GeForce RTX 4070' }] : [],
  nvidia_driver: null,
  kvm: true,
  desktop: !gpu,
  ssh: true,
  runtimes: { docker: null, podman: null, nix: null },
  network: [{ name: 'enp5s0', addresses: ['10.0.1.50/24', 'fe80::1e1b:dff:fe00:1/64'] }],
  notes: [],
});
const planStep = (id, title, why, changes, danger = [], rollback = null) => ({
  id,
  title,
  why,
  changes,
  danger,
  rollback,
  status: 'pending',
  approved_at: null,
  started_at: null,
  finished_at: null,
  note: null,
  commands: 0,
});
for (const [name, hostname, gpu] of [
  ['gpu box', 'gpu-box', true],
  ['lab pc', 'lab-pc', false],
]) {
  const probe = r.probes.create({
    name,
    hostname,
    arch: 'amd64',
    os: 'Debian GNU/Linux 12 (bookworm)',
    version: '0.4.0',
    hash: `seed-${hostname}`,
    provision_token_id: `seed-${hostname}`,
  });
  r.probes.update(probe.id, { inventory: inventoryOf(hostname, 'amd64', gpu), last_seen_at: iso(1) });
  const session = r.provisionSessions.create({ probe_id: probe.id, created_by: 'owner' });
  r.provisionSessions.update(session.id, {
    status: 'awaiting_approval',
    plan: {
      summary: `Turn ${hostname} into a node: Docker from Debian's packages, the vibem system user, time sync${gpu ? ', the NVIDIA driver with the container toolkit' : ''} and the node service; open the node port in the firewall.`,
      steps: [
        planStep(
          's1',
          'Install Docker',
          'Runs and test stacks need a container runtime.',
          'docker.io and docker-compose-plugin packages; docker.service enabled',
        ),
        planStep(
          's2',
          'vibem user and data dir',
          'Runs never use your login user.',
          'system user vibem (group docker), /var/lib/vibemachine/node owned by it',
        ),
        ...(gpu
          ? [
              planStep(
                's3',
                'NVIDIA driver and container toolkit',
                'GPU runs need the driver on the host.',
                'nvidia-driver (DKMS), nvidia-container-toolkit; reboot once',
                ['kernel'],
                'apt-get purge nvidia-driver && reboot',
              ),
            ]
          : []),
        planStep(
          `s${gpu ? 4 : 3}`,
          'Allow the node port',
          'The master reaches the node on 3100.',
          'ufw rule allow 3100/tcp from 10.0.1.0/24 (SSH stays allowed)',
          ['network'],
          'ufw delete allow from 10.0.1.0/24 to any port 3100 proto tcp',
        ),
        planStep(
          `s${gpu ? 5 : 4}`,
          'Node service',
          'Joins the master.',
          'vibem-node container (512 MB) with a single-use join token',
        ),
      ],
      proposed_at: iso(2),
      approved_at: null,
      approved_by: null,
    },
  });
}

// A finished provisioning (task 511): the machine joined, the smoke test ran, the probe is gone (no probe row).
{
  const done = r.provisionSessions.create({ probe_id: '01SEEDREMOVEDPROBE0000000', created_by: 'owner' });
  const ranStep = (id, title, why, changes, scripts) => ({
    ...planStep(id, title, why, changes),
    status: 'done',
    started_at: iso(50),
    finished_at: iso(45),
    commands: scripts.length,
    scripts,
  });
  r.provisionSessions.update(done.id, {
    status: 'done',
    node_name: 'old-box',
    plan: {
      summary: 'Docker and the node service on old-box.',
      steps: [
        ranStep('s1', 'Install Docker', 'Runs need a container runtime.', 'docker.io package', [
          'apt-get install -y docker.io',
        ]),
        ranStep('s2', 'Node service', 'Joins the master.', 'vibem-node container', [
          '# vibem node service for old-box',
        ]),
      ],
      proposed_at: iso(60),
      approved_at: iso(55),
      approved_by: 'owner',
    },
    report: 'old-box joined; Docker 24.0.5 from Debian.',
    smoke: {
      status: 'failed',
      checks: [
        { name: 'node', ok: true, detail: 'old-box is ready (amd64, vibem 0.4.0)' },
        { name: 'container', ok: true, detail: 'container ok' },
        { name: 'kvm', ok: false, detail: 'no usable /dev/kvm' },
      ],
      started_at: iso(44),
      finished_at: iso(43),
    },
    recipe_runbook_id: '01SEEDRECIPERUNBOOK000000',
    probe_removed_at: iso(43),
    ended_at: iso(44),
  });
}

const claude = r.accounts.create({ provider: 'claude', name: 'claude-max', kind: 'subscription', priority: 0 });
const codex = r.accounts.create({
  provider: 'codex',
  name: 'codex-pi',
  kind: 'subscription',
  priority: 1,
  state: 'limited',
});
const win = (start, input, runs) => ({
  window_start: iso(start),
  input,
  output: Math.round(input / 5),
  cache_read: input * 2,
  cache_write: 0,
  cost_usd: input / 40_000,
  runs,
});
// Logins per node (task 380): Claude through a vault setup-token, Codex logged in on the node but refused there.
r.accounts.update(claude.id, { secret: 'CLAUDE_SETUP_TOKEN', plan: 'max_20x', plan_source: 'provider' });
// The setup token is in the vault (the master's data-dir key, generated here first): an account whose vault secret is
// gone fails the self-test since VM-1247, and Diagnostics should show claude-max as fine (VM-735).
{
  const { key } = await loadMasterKey({ dataDirKeyFile: join(resolve(dir), 'master.key') });
  new SecretVault({ repos: r, key }).put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-fake-e2e-setup-token' }); // secret-scan: allow (fake)
}
r.accounts.update(codex.id, {
  nodes: [node.id],
  node_states: {
    [node.id]: {
      state: 'invalid',
      reason: 'refresh token was already used (401)',
      invalid_at: iso(90),
      last_ok_at: iso(400),
      last_login_at: iso(2000),
    },
  },
});
r.accounts.update(claude.id, { usage_windows: { five_hour: win(120, 160_000, 3), weekly: win(3000, 900_000, 21) } });
// Provider-reported windows (task 528): claude-max has a report from 3 min ago, codex-pi none yet (shows "unknown").
r.accounts.update(claude.id, {
  provider_limits: {
    updated_at: new Date(Date.now() - 3 * 60_000).toISOString(),
    windows: [
      {
        name: 'five_hour',
        utilization: 0.16,
        resets_at: new Date(Date.now() + 2 * 3_600_000).toISOString(),
        status: 'allowed',
        window_minutes: null,
      },
      {
        name: 'seven_day',
        utilization: 0.74,
        resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString(),
        status: 'allowed',
        window_minutes: null,
      },
    ],
  },
});
r.accounts.update(codex.id, {
  limited_until: new Date(now + 70 * 60_000).toISOString(),
  usage_windows: { five_hour: win(200, 240_000, 5), weekly: win(3000, 400_000, 9) },
});

const t1 = r.tasks.create({
  project_id: shop.id,
  title: 'Checkout: apply VAT per country',
  status: 'in_progress',
  description:
    'Rates come from the tax table per shipping country; the cart shows net, VAT and gross.\nB2B orders with a valid VAT id are reverse-charged.',
});
r.tasks.create({ project_id: shop.id, title: 'Cart badge shows stale count after login', status: 'ready' });
const t3 = r.tasks.create({
  project_id: long.id,
  title: 'Імпорт показників лічильників з фото (OCR) та перевірка аномалій',
  status: 'in_progress',
});

function seedResources(mode) {
  const memory_mb = mode === 'test' ? 4096 : mode === 'dev' ? 3072 : 1024;
  const amounts = { cpus: 2, memory_mb, pids: 1024, disk_gb: 10 };
  return { limits: amounts, requests: amounts };
}

function run(project, mode, status, minAgo, task, usage) {
  const created = r.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: mode === 'dev' ? 'claude-opus-5-5' : 'claude-sonnet-5-5',
    effort: 'medium',
    status,
    node_id: node.id,
    account_id: claude.id,
    task_ids: task ? [task.id] : [],
  });
  r.runs.update(created.id, {
    started_at: iso(minAgo),
    // Ended runs carry their memory request: the Usage page's reserved memory (VM-1011). Live runs keep none, so the
    // node's current reservations stay as other screens expect them.
    ...(['running', 'starting', 'queued'].includes(status)
      ? {}
      : { ended_at: iso(minAgo - 20), resources: seedResources(mode) }),
    usage: {
      input: usage,
      output: Math.round(usage / 5),
      cache_read: usage * 3,
      cache_write: 0,
      cost_usd: usage / 50_000,
    },
  });
  r.usage.add({
    at: iso(Math.max(1, minAgo - 5)),
    project_id: project.id,
    run_id: created.id, // run_usage for the usage breakdown (VM-1007)
    account_id: claude.id,
    provider: 'claude',
    model: 'claude-opus-5-5',
    input: usage,
    output: Math.round(usage / 5),
    cache_read: usage * 3,
    cache_write: 0,
    reasoning: 0,
    requests: 12,
    cost_usd: usage / 50_000,
    unpriced: 0, // every column: the prepared insert writes a missing one as NULL (VM-3081)
  });
  return created;
}
const shopRun = run(shop, 'dev', 'running', 34, t1, 48_000);
// A provider session, so the running run offers Take over (task 436).
r.runs.update(shopRun.id, { session_ref: '7c1e2a90-4b6d-4f1e-9a3c-5d8e0f2b6a14' });
// The GPU it got (task VM-273): the run header and details show it.
r.runs.update(shopRun.id, {
  stamps: {
    gpus: [{ label: 'gpu0', vendor: 'nvidia', index: 0, path: '/dev/dri/renderD128' }],
    // Why the account (VM-968): the strategy and the candidates' scores.
    account_reason:
      'claude-max by balanced: claude-max 0.34 (5h 3% +2%, 7d 34% +1%) · claude-pro 0.62 (5h 60% +10%, 7d 6% +2%); run ≈ $1.20',
  },
});
const longRun = run(long, 'test', 'running', 101, t3, 22_000);
const musicRun = run(music, 'dev', 'succeeded', 240, null, 90_000);
// A research run that raised its own task limit once (VM-445): the run details show it.
const auditRun = run(music, 'research', 'succeeded', 300, null, 30_000);
r.runs.update(auditRun.id, {
  stamps: {
    guard_raise: {
      key: 'tasks_created',
      from: 10,
      to: 36,
      reason: '36 findings in the UI audit',
      at: iso(290),
    },
    // Its permissions as fixed at its start (VM-900): one dangerous grant with an expiry, one narrowing.
    permissions: {
      role: 'research',
      at: iso(300),
      // A global widening that is not a default (runs.read is allowed for every role since VM-883, VM-1117).
      global: { artifacts: { delete: 'allow' } },
      project: { nodes: { host_exec: 'allow' }, memory: { write: 'deny' } },
      until: { global: null, project: { 'nodes.host_exec': iso(-60) } },
    },
  },
});

// Transcripts (task 65): recorded adapter fixtures stored the way the master does (one entry per output line with the
// adapter's events); the finished run repeats the Claude fixture into a ~5k-entry transcript (virtualisation check).
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../packages/agent-adapters/test/fixtures');
const lines = (file) =>
  readFileSync(join(fixtures, file), 'utf8')
    .split('\n')
    .filter((l) => l.trim());
const transcripts = new FileTranscriptStore(join(resolve(dir), 'transcripts'));
function transcript(runId, adapter, rawLines, minAgo) {
  const entries = rawLines.map((line, i) => ({
    seq: i + 1,
    at: iso(minAgo - i / rawLines.length),
    line,
    events: adapter.parse(line).slice(0, 64),
  }));
  for (let i = 0; i < entries.length; i += 500) transcripts.append(runId, entries.slice(i, i + 500));
}
transcript(shopRun.id, new ClaudeCodeAdapter(), lines('claude/tool-call.jsonl'), 34);
transcript(longRun.id, new CodexAdapter(), lines('codex/tool-call.jsonl'), 101);
const claudeLines = lines('claude/tool-call.jsonl');
const many = [];
while (many.length < 5000) many.push(...claudeLines);
transcript(musicRun.id, new ClaudeCodeAdapter(), many.slice(0, 5000), 240);
transcripts.finalize(musicRun.id);

// Controller sessions (tasks 406, 418): the owner's message (`run.input`) and the controller's reply after it; Shop's
// session is idle (resumes on the next message), the global controller's runs in the internal project.
const internal = r.projects.create({ slug: 'global-controller', name: 'Global controller', internal: true });
function controllerSession(project, status, text, mode = 'controller', repeat = 1) {
  const session = run(project, mode, status, 12, null, 6_000);
  r.events.append({
    type: 'run.input',
    project_id: project.id,
    actor: 'owner',
    run_id: session.id,
    summary: `${mode === 'chat' ? 'chat' : 'controller session'} ${session.id.slice(-6).toUpperCase()}: started by owner: ${text}`,
    data: { text, started: true, mode },
  });
  const reply = Array.from({ length: repeat }, () => lines('claude/tool-call.jsonl')).flat();
  const at = (i) => new Date(Date.now() + (i + 1) * 1000).toISOString();
  transcripts.append(
    session.id,
    reply.map((line, i) => ({ seq: i + 1, at: at(i), line, events: new ClaudeCodeAdapter().parse(line).slice(0, 64) })),
  );
  return session;
}
// Two earlier Shop controller sessions (task VM-96): a fresh context with its summary and one that ended in an error;
// the chat loads them above the idle one on demand, each closed by a divider.
for (const [minAgo, status, reason, text] of [
  [300, 'stopped', 'refreshed (by owner)', 'Which tasks block the v1.4 release?'],
  [120, 'failed', 'claude exited 1: API overloaded', 'Draft the release notes for v1.4'],
]) {
  const earlier = controllerSession(shop, status, text);
  r.runs.update(earlier.id, { started_at: iso(minAgo), ended_at: iso(minAgo - 20), reason });
  r.memory.create({
    project_id: shop.id,
    kind: 'run_summary',
    // As the master writes them (VM-378): the refresh's own reason ("by owner"), not the run's "refreshed (…)".
    title: `controller run ${earlier.id.slice(-6)}: ${status === 'stopped' ? `refreshed (${reason.replace(/^refreshed \((.*)\)$/, '$1')})` : `ended (${reason})`}`,
    body: '### Open items\n- SH-12 [in_progress] Checkout with VAT per country',
    tags: [`run:${earlier.id.toLowerCase()}`, 'controller', status === 'stopped' ? 'refresh' : 'ended'],
    source: 'system',
  });
}
const shopController = controllerSession(
  shop,
  'idle',
  'Plan the checkout milestone: what is missing before we can ship v1.4? Start with SHO-1 and SHO-2.',
);
// Task keys in the controller's reply (task VM-159): known keys link with a preview popover; an unknown key, fenced code
// and URLs stay plain text.
{
  const text = [
    'Before v1.4 ships: **SHO-1** (VAT per country) is in progress, `SHO-2` is ready; SHO-999 does not exist.',
    '',
    '```',
    'git log --grep SHO-1',
    '```',
    '',
    'Board: https://gitea.example.com/shop/issues/SHO-2',
  ].join('\n');
  const line = JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_vm159',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text }],
    },
  });
  const seq = transcripts.lastSeq(shopController.id) + 1;
  const at = new Date(Date.now() + seq * 1000).toISOString();
  transcripts.append(shopController.id, [{ seq, at, line, events: new ClaudeCodeAdapter().parse(line).slice(0, 64) }]);
}
// Requests from runs in a controller's chat (VM-3159): six handled ones in a row and one whose end the owner asked for.
{
  const session = run(long, 'controller', 'idle', 180, null, 6_000);
  const at = (minAgo) => now - minAgo * 60_000;
  appendInput(db, session, at(180), 'Import the meter readings of 2026 and tell me when they are in.', {
    started: true,
  });
  appendTurn(transcripts, session.id, at(180), [
    { type: 'text', text: 'Filed the import as a task; the next dev run takes it. I will tell you when it is in.' },
  ]);
  const request = (minAgo, e) => addWorkerEvent({ db, transcripts }, session, at(minAgo), e);
  const asks = [
    ['run_request', 'dev run 4F2K9Q', 'Move the tariff table before the import', 'done', 'Moved it up in lane A.'],
    ['owner_check', 'test run 7HX2MD', 'Check the readings page on a phone', 'done', 'Checked at 390 px: it fits.'],
    [
      'diagnosis',
      'VibeMachine',
      'dev run 9QW3ZT failed: npm registry timed out',
      'done',
      'A network error; restarted.',
    ],
    ['run_request', 'dev run 9QW3ZT', 'Додати показники лічильників за грудень', 'done', 'Filed as a task.'],
    [
      'run_request',
      'dev run 2MC8RV',
      'Raise the time limit of dev runs to 8 hours',
      'declined',
      'Split the task instead.',
    ],
    ['guard_hold', 'dev run 2MC8RV', 'Paused at 40 files changed', 'done', 'Generated files; it goes on.'],
  ];
  asks.forEach(([kind, source, title, state, note], i) =>
    request(150 - i * 10, { kind, source, title, state, note, text: `${title}. Please decide.`, reply: note }),
  );
  request(60, {
    kind: 'follow_up',
    source: 'VibeMachine',
    title: 'Tell the owner when the import is merged',
    text: 'The task of the import is merged.',
    state: 'done',
    note: 'The meter readings of 2026 are in: **1 284 rows**, none skipped.',
    tell_owner: true,
    reply: 'Checked the import and told the owner.',
  });
}
controllerSession(internal, 'running', 'I want a small app that tracks my daily habits, with reminders on the phone.');
// A second chat with the global controller (VM-2117): its own sleeping session beside the main chat's.
{
  const side = r.controllerChats.create({ project_id: internal.id, title: 'Node pi is slow', created_by: 'owner' });
  const session = controllerSession(internal, 'idle', 'Why is node pi slow since this morning?');
  r.runs.update(session.id, { chat_id: side.id });
}
// Manual chats (task 80): one idle, one ended, in Shop. The idle one is long (several screens) so a chat that opens
// at its newest message is checked against measured row heights (task 538).
const reloadChat = controllerSession(
  shop,
  'idle',
  'Why does the checkout page reload twice after paying with a saved card?',
  'chat',
  12,
);
// The chat's newest turn runs several tools in a row (VM-51 groups them into one row; one call failed).
{
  const calls = [
    ['Grep', { pattern: 'location.reload', path: 'src' }, 'src/checkout/pay.ts:88:    location.reload();', false],
    ['Read', { file_path: 'src/checkout/pay.ts' }, 'export async function pay(card) {\n  …\n}', false],
    [
      'Bash',
      { command: 'pnpm vitest run src/checkout' },
      'FAIL src/checkout/pay.test.ts > reloads once\nexpected 1 call, got 2',
      true,
    ],
    ['Edit', { file_path: 'src/checkout/pay.ts', old_string: '    location.reload();', new_string: '' }, 'ok', false],
    ['Bash', { command: 'pnpm vitest run src/checkout' }, 'Test Files  4 passed (4)', false],
  ];
  const base = Date.now() + 60 * 60_000;
  const turn = calls.flatMap(([name, input, out, err], i) => [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `vm51-${i}`, name, input }] } }),
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: `vm51-${i}`, content: out, is_error: err }] },
    }),
  ]);
  turn.push(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'text',
            text: 'Found it: `pay()` reloaded the page itself after the redirect. Removed the extra reload; the checkout tests pass.',
          },
        ],
      },
    }),
  );
  const first = transcripts.lastSeq(reloadChat.id);
  transcripts.append(
    reloadChat.id,
    turn.map((line, i) => ({
      seq: first + i + 1,
      at: new Date(base + i * 3000).toISOString(),
      line,
      events: new ClaudeCodeAdapter().parse(line).slice(0, 64),
    })),
  );
}
controllerSession(shop, 'stopped', 'Rename the CLI flag --dry to --dry-run and keep the old one as an alias', 'chat');

// Schedules (task 104): a nightly test run that ran fine, a weekly task that failed last time, a global review.
for (const [project, name, cron, action, status, error, enabled] of [
  [shop, 'Nightly full test', '0 3 * * *', { kind: 'start_run', mode: 'test' }, 'succeeded', null, true],
  [
    shop,
    'Update dependencies',
    '0 6 * * 1',
    { kind: 'create_task', title: 'Update dependencies and check the changelogs', priority: 2 },
    'failed',
    'the project is paused: start it again to create tasks',
    true,
  ],
  [
    long,
    'Щомісячне зняття показників',
    '0 9 25 * *',
    { kind: 'inbox', title: 'Зняти показники лічильників' },
    null,
    null,
    false,
  ],
  [
    null,
    'Weekly review',
    '0 9 * * 1',
    { kind: 'inbox', title: 'Weekly review: what moved, what is stuck' },
    'succeeded',
    null,
    true,
  ],
]) {
  const sch = r.schedules.create({
    project_id: project?.id ?? null,
    name,
    cron,
    action,
    enabled,
    next_run_at: enabled ? iso(-60 * 9) : null,
    created_by: project === long ? `controller:${long.id}` : 'owner',
  });
  if (status) r.schedules.update(sch.id, { last_run_at: iso(60 * 20), last_status: status, last_error: error });
}

// Automations (task 357): a project rule with a success and a failure, an off global rule, a skipped execution.
const testAfter = r.automations.create({
  project_id: shop.id,
  name: 'Test after a dev session',
  when: { events: ['run.ended'], if: { 'data.run.mode': 'dev', 'data.run.status': 'succeeded' } },
  then: { kind: 'start_run', mode: 'test' },
});
const failedRuns = r.automations.create({
  project_id: null,
  name: 'Tell me about failed runs',
  enabled: false,
  when: { events: ['run.ended'], if: { 'data.run.status': ['failed', 'lost'] } },
  then: { kind: 'inbox', title: 'Run {{run_id}} failed', context: '{{data.reason}}', urgency: 'normal' },
});
for (const [rule, seq, status, result, error] of [
  [testAfter, 9001, 'failed', null, 'the project is paused: start it again to start runs'],
  [testAfter, 9002, 'succeeded', { run_id: '01M8AAAAAAAAAAAAAAAAAAAAAA' }, null],
  [failedRuns, 9003, 'skipped', { reason: 'max_per_hour', limit: 20 }, null],
]) {
  const x = r.automations.claim({
    automation_id: rule.id,
    event_seq: seq,
    event_type: 'run.ended',
    project_id: shop.id,
  });
  r.automations.finish(x.id, status, { result, error });
}

const opts = (...labels) => labels.map((label, i) => ({ key: String.fromCharCode(97 + i), label }));
r.inbox.create({
  project_id: shop.id,
  type: 'approval',
  gate: 'deploy',
  title: 'Deploy v1.4 of Shop to production',
  context: 'All tests green (412 passed). Migration 0031 adds a column with a default.',
  options: [
    { key: 'approve', label: 'Approve' },
    { key: 'reject', label: 'Reject' },
  ],
  default_option: null,
  urgency: 'normal',
  blocking: true,
  task_ids: [t1.id],
  run_id: null,
  created_by: 'run:demo',
});
r.inbox.create({
  project_id: long.id,
  type: 'question',
  title: 'Як округлювати суми до сплати: до копійок чи до гривні? This decides the invoice layout for every month.',
  context: 'The utility company rounds to kopecks; the bank app rounds up to hryvnia.',
  options: opts('Round to kopecks (exact)', 'Round up to hryvnia'),
  default_option: 'a',
  urgency: 'urgent',
  blocking: false,
  task_ids: [t3.id],
  run_id: null,
  created_by: 'controller:demo',
});
r.inbox.create({
  project_id: null,
  type: 'limit',
  title: 'codex-pi reached its 5 h limit',
  context: 'Runs fall back to claude-max until 16:40.',
  options: [{ key: 'ok', label: 'OK' }],
  default_option: null,
  urgency: 'normal',
  blocking: false,
  task_ids: [],
  run_id: null,
  created_by: 'system',
});
// Agent decisions (task VM-97): `vibem assume` items on the VAT task — one open, one OK'd, one auto-confirmed.
{
  const ok = [
    { key: 'ok', label: 'OK', description: 'The assumption is fine.' },
    { key: 'change', label: 'Change', description: 'Say what to do instead; a "Revisit assumption" task follows.' },
  ];
  const decision = (title, text, status, answer) => {
    const it = r.inbox.create({
      project_id: shop.id,
      type: 'assumption',
      title,
      context: `${text}\n\nTask ${t1.key}: ${t1.title}`,
      options: ok,
      default_option: 'ok',
      urgency: 'low',
      blocking: false,
      task_ids: [t1.id],
      run_id: null,
      auto_resolve_after: 2880,
      auto_resolve_at: new Date(now + 47 * 3_600_000).toISOString(),
      created_by: 'run:01JDEMO',
    });
    if (status !== 'open') r.inbox.update(it.id, { status, answer: { ...answer, text: null, at: iso(120) } });
    const outcome =
      status === 'open' ? 'open until answered' : answer.by === 'auto' ? 'auto-confirmed' : 'OK by the owner';
    return `${status === 'open' ? '' : 'Answered: '}${text} (inbox ${it.id}; ${outcome})`;
  };
  r.tasks.update(t1.id, {
    assumptions: [
      decision(
        'Used the EU VIES rates table for VAT; non-EU countries fall back to 0 % with a warning in the log',
        'Used the EU VIES rates table for VAT; non-EU countries fall back to 0 % with a warning in the log. ' +
          'Rates are cached for a day; Ставки ПДВ для України не входять у VIES.',
        'open',
      ),
      decision('Rounded VAT per line item, not per order', 'Rounded VAT per line item, not per order.', 'resolved', {
        option: 'ok',
        by: 'owner',
      }),
      decision('Prices in the catalog stay net', 'Prices in the catalog stay net.', 'expired', {
        option: 'ok',
        by: 'auto',
      }),
    ],
  });
}
// System health items (task VM-145): one open (the shell badge), one that recovered, one muted.
const health = (key, title, context, urgency, status = 'open', extra = {}) => {
  const it = r.inbox.create({
    project_id: null,
    type: 'health',
    title,
    context,
    urgency,
    dedup_key: key,
    created_by: 'system',
  });
  if (status !== 'open' || extra.muted_until) r.inbox.update(it.id, { status, ...extra });
  return it;
};
// `master-down` never resolves itself (the master's self-test would resolve a seeded `doctor:` item of a fake node).
health(
  'master-down',
  'The master was unreachable for 12 min',
  'Nodes could not reach the master — the process, its database or the network was down — so the inbox and the ' +
    "master's notifications were unavailable meanwhile. The nodes alerted on their own.\n\n" +
    '- pi5-node-2: 03:12–03:24 (alerted via ntfy)',
  'urgent',
);
health(
  'doctor:disk@master',
  'Disk of the master: warning',
  'The data disk is 91 % full (7.1 of 7.8 GB).\n\nRecovered after 3 h 12 min: 64 % used after the trash was emptied.',
  'normal',
  'resolved',
);
health(
  'doctor:backups',
  'Backups: Останнє резервне копіювання старше 2 днів',
  'The last backup is 2 days old.\n\nFix: check the backup job.',
  'normal',
  'resolved',
  { muted_until: new Date(Date.now() + 86_400_000).toISOString() },
);

// Updates (task VM-486): the master builds the one open digest at start from the node's OS updates (heartbeat above)
// and this finished tool check (policy notify); today's automatic updates are one resolved summary item.
{
  const check = r.jobs.create({
    kind: 'tool_update',
    scope: 'node',
    node_id: node.id,
    runs_on: 'master',
    params: { node_id: node.id },
    created_by: 'system',
  });
  r.jobs.update(check.id, {
    status: 'succeeded',
    attempts: 1,
    started_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
    finished_at: new Date(Date.now() - 3 * 3600_000 + 40_000).toISOString(),
    result: {
      node_id: node.id,
      tools: {
        playwright: { outcome: 'notified', current: '1.64.1', latest: '1.65.0' },
        lighthouse: { outcome: 'notified', current: '12.8.2', latest: '12.9.0' },
        axe: { outcome: 'up_to_date', current: '4.11.0', latest: '4.11.0' },
      },
    },
  });
  // The e2e owner is set up at seed time, inside the first day whose new updates item waits (VM-1869); an open item
  // still follows the digest, so the master rewrites this one at start from the node's OS updates and tool check.
  r.inbox.create({
    project_id: null,
    type: 'update',
    title: 'Updates available',
    context: 'Seeded: the master writes the digest at start.',
    urgency: 'low',
    dedup_key: 'updates',
    created_by: 'system',
  });
  const applied = r.inbox.create({
    project_id: null,
    type: 'update',
    title: 'Updated claude 2.1.333 → 2.1.334 on pi5-master; codex 0.179.0 → 0.180.0 on pi5-master',
    context:
      'Automatic updates today (tool policy `auto`, node `maintenance.auto_update`), each smoke-tested:\n' +
      '- claude 2.1.333 → 2.1.334 on pi5-master\n- codex 0.179.0 → 0.180.0 on pi5-master\n\n' +
      'Nothing to do. Failed updates show up as system health items.',
    urgency: 'low',
    dedup_key: `updates-applied:${new Date().toISOString().slice(0, 10)}`,
    created_by: 'system',
  });
  r.inbox.update(applied.id, { status: 'resolved' });
}

const ev = (type, project, summary, minAgo, extra = {}) =>
  r.events.append({ type, project_id: project?.id ?? null, actor: extra.actor ?? 'system', summary, ...extra });
ev('task.done', shop, 'SH-12 Product search with filters done', 50, { actor: 'run:01JDEMO', task_id: t1.id });
ev('run.started', shop, 'dev run started on pi5-master', 34, { actor: 'system' });
ev('inbox.created', shop, 'Deploy v1.4 of Shop to production', 20, { actor: 'run:01JDEMO' });
ev('config.changed', null, 'global config changed: schedule.timezone', 10, { actor: 'owner' });
ev('task.created', long, 'Імпорт показників лічильників з фото (OCR) та перевірка аномалій', 5, {
  actor: 'controller:demo',
});

// Memory (task 69): state, decisions (one superseded), a fact, a Cyrillic note and a run summary for Shop.
r.memory.create({
  project_id: shop.id,
  kind: 'state',
  title: 'Project state',
  body: '## Now\n\n- Checkout with VAT per country **in progress** (SH-12)\n- Next: cart badge bug\n',
  source: 'agent',
});
const oldDecision = r.memory.create({
  project_id: shop.id,
  kind: 'decision',
  title: 'Use Postgres for orders',
  body: 'Orders need concurrent writes.',
  tags: ['db'],
  source: 'owner',
});
const newDecision = r.memory.create({
  project_id: shop.id,
  kind: 'decision',
  title: 'Use SQLite with WAL for orders',
  body: '## Context\n\nOne node, low write volume.\n\n## Decision\n\nSQLite in WAL mode; `orders.db` next to the app.\n\n```sql\nPRAGMA journal_mode = WAL;\n```\n',
  tags: ['db', 'storage'],
  task_ids: [t1.id],
  source: 'agent',
});
r.memory.update(oldDecision.id, { superseded_by: newDecision.id });
r.memory.create({
  project_id: shop.id,
  kind: 'fact',
  title: 'Stripe test keys live in the vault as SHOP_STRIPE_KEY',
  body: 'Scoped to Shop.',
  tags: ['payments'],
  source: 'owner',
});
r.memory.create({
  project_id: shop.id,
  kind: 'note',
  title: 'Нотатка: клієнт просить українську локалізацію кошика',
  body: 'Після релізу 1.4.',
  tags: ['i18n'],
  source: 'owner',
});
r.memory.create({
  project_id: shop.id,
  kind: 'run_summary',
  title: 'dev run: VAT rules for EU countries',
  body: 'Added VAT table, 12 tests. Handoff: wire it into checkout totals.',
  tags: ['run:demo', 'dev'],
  source: 'agent',
});

// Jobs (task 375): states the worker leaves alone — a node-side running build (only the node finishes it), a queued
// retry whose backoff ends tomorrow, and finished ones.
function job(input, patch, lines) {
  const j = r.jobs.create(input);
  r.jobs.update(j.id, patch);
  for (const l of lines) r.jobs.appendLog(j.id, patch.attempts ?? 1, l);
  return j;
}
job(
  {
    kind: 'image_build',
    scope: 'project',
    project_id: shop.id,
    node_id: node.id,
    runs_on: 'node',
    created_by: 'system',
  },
  {
    status: 'running',
    attempts: 1,
    started_at: iso(4),
    progress: { percent: 64, message: 'step 7/11 · installing playwright browsers' },
  },
  [
    '#5 [3/11] FROM vibemachine-run:0.4.0',
    '#7 [5/11] RUN uv sync --frozen',
    '#9 [7/11] RUN npx playwright install chromium',
  ],
);
job(
  { kind: 'mcp_install', scope: 'node', node_id: node.id, runs_on: 'master', created_by: 'owner', max_attempts: 3 },
  {
    status: 'queued',
    attempts: 1,
    error: 'npm ERR! network timeout',
    next_attempt_at: new Date(now + 24 * 3600_000).toISOString(),
    progress: { percent: 0, message: 'waiting for retry' },
  },
  ['installing @upstash/context7-mcp@4.8.0', 'npm ERR! network timeout'],
);
job(
  { kind: 'prune', scope: 'node', node_id: node.id, runs_on: 'master', created_by: 'owner' },
  {
    status: 'failed',
    attempts: 3,
    started_at: iso(95),
    ended_at: iso(90),
    error: 'docker: permission denied while trying to connect to the Docker daemon socket',
    progress: { percent: 20, message: 'removing images' },
  },
  ['planning prune of 12 objects', 'docker: permission denied while trying to connect to the Docker daemon socket'],
);
job(
  { kind: 'gc', scope: 'global', runs_on: 'master', created_by: 'scheduler' },
  {
    status: 'succeeded',
    attempts: 1,
    started_at: iso(300),
    ended_at: iso(299),
    progress: { percent: 100, message: 'freed 1.2 GB' },
  },
  ['removed 3 dangling images', 'freed 1.2 GB'],
);
job(
  { kind: 'export', scope: 'project', project_id: music.id, runs_on: 'master', created_by: 'owner' },
  {
    status: 'cancelled',
    attempts: 1,
    started_at: iso(600),
    ended_at: iso(598),
    cancel_requested: true,
    progress: { percent: 40, message: 'cancelled' },
  },
  ['exporting sync-music', 'cancelled by owner'],
);

// Artifacts (task 377): a finished test run of Sync Music with a JUnit report (one failing test), a log and four
// Playwright-like screenshots, plus an earlier test run with the same-named screenshots for "Compare with run".
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
/** A small RGB PNG of a fake page: header bar, sidebar, cards (`accent` [r,g,b], `cards` count). */
function png(w, h, accent, cards) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      let px = [246, 246, 244];
      if (y < 36) px = [255, 255, 255];
      else if (w > 400 && x < 120) px = [250, 250, 248];
      const cx = w > 400 ? 140 : 12;
      const cw = w - cx - 12;
      const ch = 70;
      for (let i = 0; i < cards; i++) {
        const top = 52 + i * (ch + 14);
        if (x >= cx && x < cx + cw && y >= top && y < top + ch) px = i === 0 ? accent : [255, 255, 255];
      }
      if (y === 36 || (w > 400 && x === 120)) px = [222, 222, 218];
      raw.set(px, y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const artifacts = new ArtifactService({
  repos: r,
  store: new LocalArtifactStore(join(resolve(dir), 'artifacts'), { maxBytes: 100 * 1024 * 1024 }),
});
const put = (runId, name, kind, mime, data) =>
  artifacts.upload({
    runId,
    name,
    kind,
    mime,
    tasks: [],
    data: (async function* () {
      yield new Uint8Array(data);
    })(),
    grant: { kind: 'owner' },
    actor: `run:${runId}`,
  });
const shots = async (runId, accent, cards) => {
  await put(runId, 'devices-page-1280.png', 'screenshot', 'image/png', png(640, 400, accent, cards));
  await put(runId, 'devices-page-390.png', 'screenshot', 'image/png', png(195, 422, accent, cards + 1));
  await put(runId, 'library-1280.png', 'screenshot', 'image/png', png(640, 400, [214, 228, 250], 2));
  await put(runId, 'library-390.png', 'screenshot', 'image/png', png(195, 422, [214, 228, 250], 3));
};
const olderTest = run(music, 'test', 'succeeded', 300, null, 31_000);
await shots(olderTest.id, [230, 236, 230], 2);
const musicTest = run(music, 'test', 'failed', 150, null, 64_000);
// Tasks the two test runs verified or rejected (task VM-511: tasks per test run on the Usage page): 3 + 2. Only the
// events (the stats count them), no extra tasks on the boards.
for (const [testRun, action, n] of [
  [olderTest, 'verify', 1],
  [olderTest, 'verify', 2],
  [olderTest, 'reject', 3],
  [musicTest, 'verify', 4],
  [musicTest, 'reject', 5],
]) {
  r.events.append({
    type: 'task.updated',
    project_id: music.id,
    actor: `run:${testRun.id}`,
    summary: `task ${action === 'verify' ? 'verified' : 'rejected'}`,
    run_id: testRun.id,
    data: { task: { id: `01JSEEDTESTTASK00000000000${n}` }, action },
  });
}
const suite = (name, n, time, extra = '') =>
  `  <testsuite name="${name}" tests="${n}" time="${time}">\n${Array.from(
    { length: n },
    (_, i) => `    <testcase classname="${name}" name="test_${name.replace(/-/g, '_')}_${i + 1}" time="0.2"/>`,
  ).join('\n')}\n${extra}  </testsuite>\n`;
const junit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
${suite('unit', 412, 108.4)}${suite('integration-vsftpd', 38, 182.1)}${suite(
  'hardware-emulated',
  41,
  400.2,
  `    <testcase classname="tests.hardware" name="test_rockbox_db_rebuild_after_eject" file="tests/hardware/test_rockbox.py" line="212" time="3.1">
      <failure message="AssertionError: database_idx.tcd size 0 (expected &gt; 0)" type="AssertionError"><![CDATA[    def test_rockbox_db_rebuild_after_eject(device):
>       assert db_size(device) > 0
E       AssertionError: database_idx.tcd size 0 (expected > 0)]]></failure>
    </testcase>
`,
)}${suite('e2e-browser', 12, 135.5, '    <testcase classname="e2e" name="offline mode banner"><skipped message="flaky on CI"/></testcase>\n')}</testsuites>
`;
await put(musicTest.id, 'junit.xml', 'test_report', 'application/xml', Buffer.from(junit));
await put(musicTest.id, 'pytest.log', 'log', 'text/plain', Buffer.from('collected 505 items\n'.repeat(400)));
await shots(musicTest.id, [252, 228, 214], 3);

// Parallel lanes (task 476): Sync Music allows 3, all open; lane A has a live dev run, lane B paused by a conflict,
// lane C idle: its task waits for an owner check (VM-505 idle reason).
r.projects.update(music.id, { config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } } });
const laneTask = (title, status = 'ready', priority = 2) =>
  r.tasks.create({ project_id: music.id, title, status, priority });
const la1 = laneTask('Playlist sync: resume after network loss', 'in_progress', 1);
const la2 = laneTask('Playlist sync: conflict dialog', 'ready');
const la3 = laneTask('Playlist sync: dedupe by ISRC', 'done');
const lb1 = laneTask('Перекодування FLAC → AAC на пристрої з обмеженою пам’яттю', 'ready', 1);
const lb2 = laneTask('Device: battery-aware transfer queue', 'review');
laneTask('Docs: supported players matrix', 'ready', 3);
const laneA = r.lanes.create({
  project_id: music.id,
  name: 'Playlist sync engine',
  // An ordered lane (VM-863): its runs take the list in this order, not by priority.
  task_ids: [la3.id, la1.id, la2.id],
  ordered: true,
  filter: null,
  owned_paths: ['src/sync/**', 'tests/sync/**'],
  justification: 'controller: sync engine tasks have no dependencies on device tasks; repo map shows disjoint paths',
  created_by: 'controller:music',
});
const laneB = r.lanes.create({
  project_id: music.id,
  name: 'Пристрої та транскодування — довга назва смуги для перевірки переносу',
  task_ids: [lb1.id, lb2.id],
  filter: null,
  owned_paths: ['src/devices/**', 'src/transcode/**', 'native/ffmpeg-wrapper/**'],
  justification: 'controller: device code only, no shared modules touched',
  created_by: 'controller:music',
});
// Lane B waits for a merge task whose merge run was lost after moving it to review (VM-632): the lane is stuck.
const lbMerge = r.tasks.create({
  project_id: music.id,
  title: 'Merge vibem/run-01JLANEB0000000000000000 into main (workspace)',
  type: 'merge',
  status: 'review',
  priority: 0,
  labels: ['merge'],
});
r.lanes.update(laneB.id, {
  paused: { reason: `merge conflict: ${lbMerge.key}`, task_id: lbMerge.id, at: iso(30) },
});
const lbLost = r.runs.create({
  project_id: music.id,
  mode: 'merge',
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  status: 'lost',
  node_id: node.id,
  account_id: claude.id,
  task_ids: [lbMerge.id],
});
r.runs.update(lbLost.id, {
  started_at: iso(28),
  ended_at: iso(26),
  reason: 'the node restarted; the session is gone',
});
const lcWait = laneTask('Hardware check on the owner’s DAC', 'waiting', 2);
const lc1 = r.tasks.create({
  project_id: music.id,
  title: 'Exclusive-mode output on USB DACs',
  status: 'ready',
  priority: 2,
  depends_on: [lcWait.id],
});
r.lanes.create({
  project_id: music.id,
  name: 'Audio output',
  task_ids: [lc1.id],
  filter: null,
  owned_paths: ['src/audio/**'],
  justification: 'controller: output backends only',
  created_by: 'controller:music',
});
const laneRun = run(music, 'dev', 'running', 31, la1, 42_000);
r.runs.update(laneRun.id, { lane_id: laneA.id });
const laneDone = run(music, 'dev', 'succeeded', 120, la3, 30_000);
r.runs.update(laneDone.id, { lane_id: laneA.id });
const laneB0 = run(music, 'dev', 'succeeded', 90, lb2, 25_000);
r.runs.update(laneB0.id, { lane_id: laneB.id });

// Run system logs (VM-54/55): the running Shop run mid-flight, the finished Sync Music run's full timeline, the failed
// test run (the agent's tests failed), and a run of the long-named project that failed in workspace preparation.
function runLog(runId, minAgo, steps) {
  let t = minAgo * 60_000;
  for (const [step, state, ms, extra = {}] of steps) {
    const at = new Date(now - t).toISOString();
    if (ms !== null && state !== 'info') {
      r.runLog.append({
        run_id: runId,
        step,
        state: 'started',
        at,
        duration_ms: null,
        source: extra.source ?? 'master',
        detail: null,
        output: null,
        hint: null,
      });
      t -= ms;
    }
    r.runLog.append({
      run_id: runId,
      step,
      state,
      at: new Date(now - t).toISOString(),
      duration_ms: ms,
      source: extra.source ?? 'master',
      detail: extra.detail ?? null,
      output: extra.output ?? null,
      hint: extra.hint ?? null,
    });
  }
}
const nodeSteps = (repos) => [
  ['secrets', 'ok', 180, { source: 'node', detail: 'names: CLAUDE_CODE_OAUTH_TOKEN, VIBEM_GIT_TOKEN, VIBEM_TOKEN' }],
  ['workspace', 'ok', 4200, { source: 'node', detail: repos }],
  ['tools', 'ok', 950, { source: 'node', detail: 'account login leased; pins: claude 2.1.332' }],
  ['container', 'ok', 2300, { source: 'node', detail: 'image vibem-project-shop:3f9a1c0d2b7e4a51' }],
  ['session', 'info', null, { detail: 'agent started: claude CLI 2.1.332 in vibem-project-shop:3f9a1c0d2b7e4a51' }],
];
runLog(shopRun.id, 34, [
  [
    'queued',
    'info',
    null,
    { detail: 'dev run started by scheduler (dev work: SHO-1 Checkout: apply VAT per country)' },
  ],
  [
    'placement',
    'ok',
    null,
    { detail: 'node pi5-master; claude claude-opus-5-5 (medium); account claude-max — mode profile' },
  ],
  ['dispatch', 'ok', 40, { detail: 'to node pi5-master' }],
  ...nodeSteps('workspace → vibem/run-' + shopRun.id),
]);
runLog(musicRun.id, 240, [
  ['queued', 'info', null, { detail: 'dev run started by scheduler (dev work)' }],
  ['placement', 'ok', null, { detail: 'node pi5-master; claude claude-opus-5-5 (medium); account claude-max' }],
  ['dispatch', 'ok', 35, { detail: 'to node pi5-master' }],
  ...nodeSteps('workspace → vibem/run-' + musicRun.id + ', player → vibem/run-' + musicRun.id),
  [
    'push',
    'ok',
    3100,
    { source: 'node', detail: `workspace → vibem/run-${musicRun.id}, player → vibem/run-${musicRun.id}` },
  ],
  ['end', 'ok', null, { detail: 'succeeded: agent finished (by node:pi5-master)' }],
  ['merge', 'ok', null, { detail: `vibem/run-${musicRun.id} (player) merged into main (fast-forward)` }],
  ['merge', 'warn', null, { detail: `vibem/run-${musicRun.id} (workspace) conflicts with main: merge task SM-7` }],
]);
runLog(musicTest.id, 150, [
  ['queued', 'info', null, { detail: 'test run started by scheduler (test session due)' }],
  ['placement', 'ok', null, { detail: 'node pi5-master; claude claude-sonnet-5-5 (medium); account claude-max' }],
  ...nodeSteps('workspace → vibem/run-' + musicTest.id),
  ['push', 'ok', 900, { source: 'node', detail: 'nothing to push' }],
  [
    'end',
    'failed',
    null,
    { detail: 'failed: 1 test failed: test_rockbox_db_rebuild_after_eject (by node:pi5-master)' },
  ],
]);
const setupFailed = run(long, 'dev', 'failed', 12, t3, 0);
r.runs.update(setupFailed.id, {
  started_at: null,
  reason: 'workspace: remote transport file is not allowed on this node',
});
const gitErr = [
  "Cloning into bare repository '/var/lib/vibem/kvartyrna-bukhhalteriia/mirrors/workspace.git'...",
  "fatal: transport 'file' not allowed",
  'workspace: remote transport file is not allowed on this node (remote gitea:agent/kvartyrna-bukhhalteriia-oblik-komunalnykh-platezhiv-i-lichylnykiv-workspace)',
  ...Array.from(
    { length: 30 },
    (_, i) => `trace: run_command: git fetch --prune origin +refs/heads/*:refs/remotes/origin/* (attempt ${i + 1})`,
  ),
].join('\n');
runLog(setupFailed.id, 12, [
  [
    'queued',
    'info',
    null,
    {
      detail:
        'dev run started by scheduler (dev work: КБ-1 Імпорт показників лічильників з фото (OCR) та перевірка аномалій)',
    },
  ],
  [
    'placement',
    'ok',
    null,
    { detail: 'node pi5-master; claude claude-opus-5-5 (medium); account claude-max — mode profile' },
  ],
  ['dispatch', 'ok', 30, { detail: 'to node pi5-master' }],
  ['secrets', 'ok', 150, { source: 'node', detail: 'names: CLAUDE_CODE_OAUTH_TOKEN, VIBEM_TOKEN' }],
  [
    'workspace',
    'failed',
    1400,
    {
      source: 'node',
      detail: 'workspace on vibem/run-' + setupFailed.id,
      output: gitErr,
      hint: 'Check the repo remotes and their credentials (Repos page, or `vibem repo ls` / `vibem repo set <repo> --remote <url>`).',
    },
  ],
  [
    'end',
    'failed',
    null,
    { detail: 'failed: workspace: remote transport file is not allowed on this node (by node:pi5-master)' },
  ],
]);

// A design run (VM-521/522; last, so the other tasks keep their keys): a design task in review with the run's screenshots of its mockup at 1280 and 390 px.
const designTask = r.tasks.create({
  project_id: music.id,
  title: 'Design the playlist export page',
  type: 'design',
  status: 'review',
  priority: 2,
});
const designRun = run(music, 'design', 'succeeded', 200, designTask, 26_000);
for (const [name, w, h, cards] of [
  ['playlist-export-1280.png', 640, 400, 3],
  ['playlist-export-390.png', 195, 422, 4],
]) {
  await artifacts.upload({
    runId: designRun.id,
    name,
    kind: 'screenshot',
    mime: 'image/png',
    tasks: [designTask.id],
    data: (async function* () {
      yield new Uint8Array(png(w, h, [236, 226, 246], cards));
    })(),
    grant: { kind: 'owner' },
    actor: `run:${designRun.id}`,
  });
}

// The morning digest (task VM-200): built by the master's own code from the seeded day, as at the digest time.
{
  const shopRuns = r.runs.list().filter((x) => x.project_id === shop.id);
  r.events.append({
    type: 'run.merged',
    actor: 'system',
    project_id: shop.id,
    run_id: shopRuns[0]?.id ?? null,
    summary: 'vibem/run-01JSEED (shop) merged into main',
    data: { result: { status: 'merged' } },
  });
  r.events.append({
    type: 'milestone.done',
    actor: 'system',
    project_id: music.id,
    summary: 'milestone M1 done: Playlist export — длинное название этапа',
    data: {},
  });
  const { MorningDigest, localDay } = await import('../packages/master/dist/inbox/morning-digest.js');
  const { ownerTimeZone } = await import('../packages/shared/dist/index.js');
  new MorningDigest({ repos: r, now: () => Date.now() + 1000 }).create(localDay(now, ownerTimeZone(null)));
}

// The weekly report (task VM-1778): Sync Music's week, built by the master's own code; its done task has UI shots.
{
  r.tasks.update(la3.id, { done_at: iso(60 * 24 * 2) });
  for (const [name, w, h, cards] of [
    ['ui-after-1280-playlist-sync.png', 640, 400, 2],
    ['ui-after-390-playlist-sync.png', 195, 422, 3],
  ]) {
    await artifacts.upload({
      runId: laneRun.id,
      name,
      kind: 'screenshot',
      mime: 'image/png',
      tasks: [la3.id],
      data: (async function* () {
        yield new Uint8Array(png(w, h, [214, 236, 226], cards));
      })(),
      grant: { kind: 'owner' },
      actor: `run:${laneRun.id}`,
    });
  }
  r.memory.create({
    project_id: music.id,
    kind: 'decision',
    title: 'Dedupe tracks by ISRC, fall back to title + duration',
    source: 'owner',
  });
  const { WeeklyReport } = await import('../packages/master/dist/inbox/weekly-report.js');
  const { localDay } = await import('../packages/master/dist/inbox/morning-digest.js');
  const { ownerTimeZone } = await import('../packages/shared/dist/index.js');
  new WeeklyReport({ repos: r, now: () => Date.now() + 2000 }).create(
    r.projects.get(music.id),
    localDay(now, ownerTimeZone(null)),
  );
}

// Builds of Sync Music (VM-3140): one app file built three times under one name (attached to a done task), its file of
// the first build gone, a second channel; an image; a package with a long name and one build.
{
  const file = (name, size, tasks) =>
    artifacts.upload({
      runId: laneRun.id,
      name,
      kind: 'build',
      mime: 'application/octet-stream',
      tasks,
      data: (async function* () {
        yield new Uint8Array(Buffer.alloc(size, name));
      })(),
      grant: { kind: 'owner' },
      actor: `run:${laneRun.id}`,
    });
  const build = (minAgo, b) => {
    const row = r.builds.create({
      ...{ project_id: music.id, build_version: null, repo: 'workspace', commit: null, run_id: laneRun.id },
      ...{ artifact_id: null, file: null, image: null, task_ids: [], tests: 'unknown', channel: 'test' },
      ...{ recommended: false, notes: '', created_by: `run:${laneRun.id}` },
      ...b,
    });
    db.sqlite.prepare('UPDATE builds SET created_at = ? WHERE id = ?').run(iso(minAgo), row.id);
    return row;
  };
  const stored = (a) => ({ artifact_id: a.id, file: { name: a.name, size: a.size, sha256: a.sha256 } });
  const install = (b, kind, target, note = '') =>
    r.builds.addInstall({ build_id: b.id, kind, target, note, by: 'owner' });
  const app = 'com.example.syncmusic';
  const first = build(60 * 24 * 9, {
    ...{ package: app, build_version: '1.3.0', commit: '4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e', tests: 'passed' },
    file: { name: 'app-release.apk', size: 23_400_000, sha256: 'a'.repeat(64) },
  });
  install(first, 'device', 'Old phone');
  install(first, 'device', 'Living room TV');
  const second = build(60 * 24 * 3, {
    ...{ package: app, build_version: '1.4.0', commit: '9b3e5a7c1d2f4e6a8b0c2d4e6f8a0b1c3d5e7f90', tests: 'passed' },
    ...stored(await file('app-release.apk', 184_000, [la3.id])),
    ...{ task_ids: [la3.id], notes: 'Playlists sync again after a reconnect.\nInstall over 1.3.0, no reset needed.' },
  });
  install(second, 'device', 'Living room TV', 'after the film evening');
  const third = build(60 * 20, {
    ...{ package: app, build_version: '1.4.1', commit: 'c07d1e2f3a4b5c6d7e8f90a1b2c3d4e5f6a7b8c9', tests: 'passed' },
    ...stored(await file('app-release.apk', 185_200, [la3.id])),
    ...{ task_ids: [la3.id, designTask.id], recommended: true },
  });
  install(third, 'device', 'Lab Board');
  build(60 * 3, {
    ...{ package: app, build_version: '1.5.0-beta.1', commit: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d' },
    ...stored(await file('app-release.apk', 190_000, [])),
    ...{ channel: 'beta', tests: 'failed' },
  });
  const image = 'registry.example.com/sync-music/server';
  build(60 * 24 * 2, {
    ...{ package: 'sync-music-server', build_version: '2.8.0', commit: '77aa88bb99cc00dd11ee22ff33aa44bb55cc66dd' },
    ...{ image: { ref: `${image}:2.8.0`, digest: `sha256:${'b7'.repeat(32)}` }, channel: 'stable', recommended: true },
  });
  build(60 * 24 * 6, {
    ...{ package: '@sync-music/a-shared-library-with-a-very-long-package-name-for-every-client-platform' },
    file: {
      name: 'sync-music-shared-library-with-a-very-long-file-name-0.0.12.tgz',
      size: 9_120,
      sha256: 'c'.repeat(64),
    },
  });
}

// Failure diagnoses of Shop (VM-2828): one held after three repeats, one with the controller, one done. Without inbox
// notices, so the inbox screens keep their items.
{
  const failure = (minAgo, title, over, facts = {}) => {
    const d = r.diagnoses.create({
      at: iso(minAgo),
      project_id: shop.id,
      kind: 'run_failed',
      cause: `seed:${title}`,
      title,
      facts: {
        run_id: null,
        mode: 'dev',
        status: 'failed',
        reason: title,
        task_keys: [t1.key],
        node: 'pi5-master',
        log: [],
        merge: null,
        ...facts,
      },
      target: 'project',
      status: 'held',
      count: 1,
      run_ids: [shopRun.id],
      outcome: null,
      note: null,
      ref: null,
      notice_id: null,
      ...over,
    });
    r.diagnoses.update(d.id, {
      last_seen_at: iso(Math.round(minAgo / 3)),
      ...(over.outcome ? { done_at: iso(5) } : {}),
    });
  };
  failure(300, 'dev run failed: agent exited with code 1 after the registry refused the connection', { count: 3 });
  failure(
    180,
    'merge of run: vibem/run-checkout could not be merged into main: push refused',
    { kind: 'merge_failed', status: 'sent' },
    { merge: { branch: 'vibem/run-checkout', repo: 'workspace', base: 'main', task: null } },
  );
  failure(900, 'test run failed: 2 tests failed in checkout.spec', {
    status: 'done',
    count: 2,
    outcome: 'retry',
    note: 'Flaky under load; started again once and passed.',
  });
}

// Runs with a transcript point at it, as ingestion would have done (transcript search backfill and retention, VM-9).
for (const run of r.runs.list()) {
  if (transcripts.lastSeq(run.id) > 0) r.runs.update(run.id, { transcript_ref: transcripts.ref(run.id) });
}

db.close();
console.log(`seeded ${join(resolve(dir), 'vibemachine.db')}`);
