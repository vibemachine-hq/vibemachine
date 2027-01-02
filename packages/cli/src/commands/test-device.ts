// Test devices (task VM-3120, SPEC §4.8): `vibem test-device ls|found|add|set|rm|use|free|authorize` for the owner,
// `take|release` for the run that works on one.
import type {
  TestDeviceConnection,
  TestDeviceCreate,
  TestDevicePatch,
  TestDeviceProposal,
  TestDeviceView,
} from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { line } from '../output.js';
import { outlast } from '../outlast.js';
import { parseDuration } from './admin.js';
import { deviceProjectsPatch } from './nodes.js';
import { connectDevice, disconnectDevice } from '../test-device-connect.js';

/** How long `take --wait` waits by default (seconds), and how often it tries. */
const WAIT_S = 1800;
const POLL_MS = 15_000;

const DEVICE = [{ name: 'device', required: true }] as const;

function stateText(d: TestDeviceView): string {
  if (d.holder) {
    const { task_key, project, run_id } = d.holder;
    return `in use by ${[task_key, project].filter(Boolean).join(' of ') || 'a run'} (run ${run_id})`;
  }
  if (d.owner_use) {
    const { until, note } = d.owner_use;
    return `the owner is using it${until ? ` until ${until}` : ''}${note ? `: ${note}` : ''}`;
  }
  return 'free';
}

function address(d: Pick<TestDeviceView, 'connection' | 'node'>): string {
  const c = d.connection;
  if ('device_id' in c) return d.node ? `on ${d.node.name}` : 'on a removed node';
  const host = c.host.includes(':') ? `[${c.host}]` : c.host;
  return `${c.type === 'ssh' && c.username ? `${c.username}@` : ''}${host}:${c.port}`;
}

function deviceLine(d: TestDeviceView): string {
  const online = d.online ? 'online' : d.online === null ? 'not checked yet' : 'offline';
  return line(
    d.id,
    d.name,
    `${d.connection.type} ${address(d)}`,
    d.online || !d.last_seen_at ? online : `${online}, last seen ${d.last_seen_at}`,
    stateText(d),
    // The holder also hears that the owner wants the device next.
    d.holder && d.owner_use ? 'the owner marked it as in use: no new run gets it' : '',
    d.all_projects
      ? 'all projects'
      : d.allowed_projects.length
        ? `projects: ${d.allowed_projects.length}`
        : 'no project yet',
    d.labels.length ? `labels: ${d.labels.join(', ')}` : '',
    [d.facts?.model, d.facts?.os, d.facts?.os_version, d.facts?.arch].filter(Boolean).join(' '),
  );
}

/** A found device with the command that adds it. */
function proposalLines(p: TestDeviceProposal): string[] {
  const c = p.connection;
  const how = 'device_id' in c ? `--adb-usb ${c.device_id}` : `--${c.type === 'ssh' ? 'ssh' : 'adb'} ${address(p)}`;
  return [
    line(p.name, `${c.type} ${address(p)}`, p.serial ? `serial ${p.serial}` : '', `found by ${p.node.name}`),
    `  vibem test-device add "${p.name}" ${how}`,
  ];
}

const connectionOpts = {
  ssh: { type: 'string', value: '<[user@]host[:port]>', description: 'reached over SSH (port 22)' },
  adb: { type: 'string', value: '<host[:port]>', description: 'Android over Wi-Fi (port 5555)' },
  'adb-usb': {
    type: 'string',
    value: '<device-id>',
    description: 'Android on the USB of a node (id: vibem device ls <node>)',
  },
  'node-device': { type: 'string', value: '<device-id>', description: 'another USB or serial device of a node' },
} as const satisfies Record<string, OptionSpec>;

const fieldOpts = {
  ...connectionOpts,
  credential: {
    type: 'string',
    value: '<SECRET>',
    description:
      'vault secret with the password or private key (vibem secret set); none = no credential, for Android a new key',
  },
  label: {
    type: 'string',
    multiple: true,
    value: '<label,…|none>',
    description: 'what it is good for, like tv or arm64 (replaces the list)',
  },
  notes: { type: 'string', value: '<text>', description: 'firmware, what must not be touched (the run is told)' },
  projects: {
    type: 'string',
    multiple: true,
    value: '<slug,…|all|none>',
    description: 'projects whose runs may use it (replaces the list; all = every project)',
  },
} as const satisfies Record<string, OptionSpec>;

/** `root@192.0.2.20:2222`, `[2001:db8::7]:5555`, `2001:db8::7`. */
function hostOf(text: string, ctx: Context): { host: string; port?: number } {
  const m = /^(?:\[([^\]]+)\]|([^:]+)|([^:]*:[^:]*:.*))(?::(\d+))?$/.exec(text.trim());
  if (!m) throw new UsageError(`expected host[:port], got "${text}"`, ctx.command);
  return { host: (m[1] ?? m[2] ?? m[3])!, ...(m[4] ? { port: Number(m[4]) } : {}) };
}

function connection(ctx: Context): TestDeviceConnection | undefined {
  const given = (Object.keys(connectionOpts) as (keyof typeof connectionOpts)[]).filter(
    (k) => ctx.str(k) !== undefined,
  );
  if (given.length > 1) throw new UsageError(`one of --${given.join(', --')}`, ctx.command);
  const [kind] = given;
  if (!kind) return undefined;
  const value = ctx.str(kind)!;
  if (kind === 'adb-usb') return { type: 'adb_usb', device_id: value };
  if (kind === 'node-device') return { type: 'node', device_id: value };
  if (kind === 'adb') return { type: 'adb_wifi', port: 5555, ...hostOf(value, ctx) };
  const at = value.lastIndexOf('@');
  return { type: 'ssh', port: 22, username: value.slice(0, Math.max(at, 0)), ...hostOf(value.slice(at + 1), ctx) };
}

function fields(ctx: Context): Omit<TestDevicePatch, 'name'> {
  const reach = connection(ctx);
  const credential = ctx.str('credential');
  const labels = ctx
    .strs('label')
    ?.flatMap((l) => l.split(','))
    .map((l) => l.trim());
  return {
    ...(reach ? { connection: reach } : {}),
    ...(credential !== undefined ? { credential: credential === 'none' ? null : credential } : {}),
    ...(labels?.length ? { labels: labels.filter((l) => l && l !== 'none') } : {}),
    ...(ctx.str('notes') !== undefined ? { notes: ctx.str('notes')! } : {}),
    ...deviceProjectsPatch(ctx.strs('projects'), ctx),
  };
}

/** Takes the device, waiting for it with `--wait`; says why it waits, once per reason. */
async function take(ctx: Context, dev: string): Promise<TestDeviceView | null> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + (ctx.int('timeout', { min: 1 }) ?? WAIT_S) * 1000;
  const patient = outlast(ctx.io, deadline);
  let said = '';
  for (;;) {
    try {
      return await patient(() => ctx.call('takeTestDevice', { params: { dev } }));
    } catch (err) {
      const reason = err instanceof ApiError ? (err.details as { reason?: unknown } | null)?.reason : undefined;
      if (reason !== 'device_locked' && reason !== 'device_unavailable') throw err;
      const why = (err as ApiError).message;
      if (!ctx.flag('wait') || now() >= deadline) {
        ctx.err(`vibem: ${why}${ctx.flag('wait') ? ' (gave up waiting)' : '; --wait waits for it'}`);
        return null;
      }
      if (why !== said) ctx.err(`waiting: ${why}`);
      said = why;
      await sleep(POLL_MS);
    }
  }
}

export const testDeviceCommands: Command[] = [
  {
    path: ['test-device', 'ls'],
    summary: 'test devices (SSH, Android over ADB, attached to a node): online or offline, free or who holds them',
    async run(ctx) {
      const res = await ctx.call('getTestDevices', {});
      ctx.print(res, () => (res.items.length ? res.items.map(deviceLine) : ['no test devices']));
    },
  },
  {
    path: ['test-device', 'found'],
    summary: 'devices nodes found over USB and on their network (mDNS) that are not registered, with how to add them',
    async run(ctx) {
      const res = await ctx.call('getFoundTestDevices', {});
      ctx.print(res, () => (res.items.length ? res.items.flatMap(proposalLines) : ['nothing new found']));
    },
  },
  {
    path: ['test-device', 'add'],
    summary:
      'register a test device; tasks ask for it by its name (requirements.devices) or its properties (requirements.test_devices)',
    args: [{ name: 'name', required: true }],
    write: true,
    options: fieldOpts,
    async run(ctx) {
      const { connection: reach, ...rest } = fields(ctx);
      if (!reach) throw new UsageError('how is it reached? --ssh, --adb, --adb-usb or --node-device', ctx.command);
      const body: TestDeviceCreate = { name: ctx.arg('name')!, connection: reach, ...rest };
      const d = await ctx.call('createTestDevice', { body });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['test-device', 'set'],
    summary: 'change a test device',
    args: DEVICE,
    write: true,
    options: {
      name: { type: 'string', value: '<name>', description: 'the name tasks ask for' },
      ...fieldOpts,
    },
    async run(ctx) {
      const body: TestDevicePatch = {
        ...(ctx.str('name') !== undefined ? { name: ctx.str('name')! } : {}),
        ...fields(ctx),
      };
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const d = await ctx.call('updateTestDevice', { params: { dev: ctx.arg('device')! }, body });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['test-device', 'rm'],
    summary: 'remove a test device (refused while a run holds it)',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteTestDevice', { params: { dev: ctx.arg('device')! } });
      ctx.print(res, () => [`${ctx.arg('device')} removed`]);
    },
  },
  {
    path: ['test-device', 'use'],
    summary: 'mark a device as in use by you, the owner: no new run gets it until you free it or the time is over',
    args: DEVICE,
    write: true,
    options: {
      for: { type: 'string', value: '<duration>', description: 'free again after this long (2h, 90m)' },
      until: { type: 'string', value: '<time>', description: 'free again at this time (ISO 8601)' },
      note: { type: 'string', value: '<text>', description: 'shown to who waits' },
    },
    async run(ctx) {
      const [duration, time, note] = [ctx.str('for'), ctx.str('until'), ctx.str('note')];
      if (duration !== undefined && time !== undefined) throw new UsageError('--for or --until', ctx.command);
      const now = (ctx.io.now ?? Date.now)();
      const minutes = duration === undefined ? null : parseDuration(duration);
      const at =
        duration !== undefined ? now + (minutes || NaN) * 60_000 : time !== undefined ? Date.parse(time) : null;
      if (at !== null && !(at > now)) {
        throw new UsageError('--for takes 2h or 90m, --until a future ISO 8601 time', ctx.command);
      }
      const until = at === null ? null : new Date(at).toISOString();
      const d = await ctx.call('useTestDevice', {
        params: { dev: ctx.arg('device')! },
        body: { in_use: true, until, ...(note !== undefined ? { note } : {}) },
      });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['test-device', 'free'],
    summary: 'end your own "in use" mark: runs may take the device again',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const d = await ctx.call('useTestDevice', {
        params: { dev: ctx.arg('device')! },
        body: { in_use: false },
      });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['test-device', 'authorize'],
    summary:
      'have an Android device over Wi-Fi accept the key: --pair with the port and code of "Pair device with pairing code" (Android 11+), else tap "Always allow" on its screen',
    args: DEVICE,
    write: true,
    options: { pair: { type: 'string', value: '<port:code>', description: 'the port and the six digits it shows' } },
    async run(ctx) {
      const pair = ctx.str('pair');
      const m = pair === undefined ? null : /^(\d{1,5}):(\d{6})$/.exec(pair);
      if (pair !== undefined && !m) throw new UsageError('--pair takes <port>:<six digits>', ctx.command);
      const d = await ctx.call('authorizeTestDevice', {
        params: { dev: ctx.arg('device')! },
        body: m ? { pairing: { port: Number(m[1]), code: m[2]! } } : {},
      });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['test-device', 'take'],
    summary:
      'take a device for this run alone until it ends (or `test-device release`), by name or any that fits ("os=android, api>=30, label=tv"); connects and prints what to use (ssh command, adb serial, device node); the credential goes to a private file',
    args: DEVICE,
    write: true,
    options: {
      wait: { type: 'boolean', description: 'wait while another run or the owner has it (exit 1 at the timeout)' },
      timeout: { type: 'string', value: '<seconds>', description: `how long --wait waits (default ${WAIT_S})` },
    },
    async run(ctx) {
      const d = await take(ctx, ctx.arg('device')!);
      if (!d) return 1;
      const access = await ctx.call('getTestDeviceConnection', { params: { dev: d.id } });
      const link = await connectDevice(ctx.io, access);
      // What it says about itself, for the registry; a failure to report it is no failure to connect.
      if (link.facts) {
        await ctx.call('reportTestDevice', { params: { dev: d.id }, body: link.facts }).catch(() => undefined);
      }
      const { facts: _facts, problem, ...rest } = link;
      ctx.print({ device: d, ...rest, problem }, () => [
        `${d.name} is this run's until it ends${d.node ? '' : ` or \`vibem test-device release "${d.name}"\``}`,
        ...link.use,
        ...(d.notes ? [`notes: ${d.notes}`] : []),
      ]);
      if (problem) {
        ctx.err(`vibem: ${problem}`);
        return 1;
      }
      return 0;
    },
  },
  {
    path: ['test-device', 'release'],
    summary: 'give back a test device this run holds',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const d = await ctx.call('releaseTestDevice', { params: { dev: ctx.arg('device')! } });
      await disconnectDevice(ctx.io, d);
      ctx.print(d, () => [`${d.name} given back`]);
    },
  },
];
