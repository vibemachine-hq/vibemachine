// Network test devices (task VM-3120, SPEC §4.8): `vibem netdev ls|add|set|rm|use|free` for the owner, `take|release`
// for the run that works on one.
import type { NetworkDeviceCreate, NetworkDevicePatch, NetworkDeviceView } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { line } from '../output.js';
import { outlast } from '../outlast.js';
import { parseDuration } from './admin.js';
import { deviceProjectsPatch } from './nodes.js';

/** How long `take --wait` waits by default (seconds), and how often it tries. */
const WAIT_S = 1800;
const POLL_MS = 15_000;

const DEVICE = [{ name: 'device', required: true }] as const;

function stateText(d: NetworkDeviceView): string {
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

function deviceLine(d: NetworkDeviceView): string {
  const online = d.online ? 'online' : d.online === null ? 'not checked yet' : 'offline';
  return line(
    d.id,
    d.name,
    `${d.username ? `${d.username}@` : ''}${d.host}:${d.port}`,
    d.online || !d.last_seen_at ? online : `${online}, last seen ${d.last_seen_at}`,
    stateText(d),
    // The holder also hears that the owner wants the device next.
    d.holder && d.owner_use ? 'the owner marked it as in use: no new run gets it' : '',
    d.all_projects
      ? 'all projects'
      : d.allowed_projects.length
        ? `projects: ${d.allowed_projects.length}`
        : 'no project yet',
  );
}

const fieldOpts = {
  user: { type: 'string', value: '<login>', description: 'the ssh login name' },
  port: { type: 'string', value: '<n>', description: 'the ssh port (default 22)' },
  credential: {
    type: 'string',
    value: '<SECRET>',
    description: 'vault secret with the password or private key (vibem secret set); none = no credential',
  },
  notes: { type: 'string', value: '<text>', description: 'firmware, what must not be touched (the run is told)' },
  projects: {
    type: 'string',
    multiple: true,
    value: '<slug,…|all|none>',
    description: 'projects whose runs may use it (replaces the list; all = every project)',
  },
} as const satisfies Record<string, OptionSpec>;

function fields(ctx: Context): Pick<NetworkDevicePatch, 'port' | 'username' | 'credential' | 'notes'> {
  const port = ctx.int('port', { min: 1 });
  const credential = ctx.str('credential');
  return {
    ...(port !== undefined ? { port } : {}),
    ...(ctx.str('user') !== undefined ? { username: ctx.str('user')! } : {}),
    ...(credential !== undefined ? { credential: credential === 'none' ? null : credential } : {}),
    ...(ctx.str('notes') !== undefined ? { notes: ctx.str('notes')! } : {}),
    ...deviceProjectsPatch(ctx.strs('projects'), ctx),
  };
}

/** The credential's file in the session: private to it, by the run so sessions of one host user keep apart. */
function credentialPath(ctx: Context, name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return `/tmp/vibem-devices-${ctx.io.env.VIBEM_RUN_ID ?? 'session'}/${slug}`;
}

/** Takes the device, waiting for it with `--wait`; says why it waits, once per reason. */
async function take(ctx: Context, dev: string): Promise<NetworkDeviceView | null> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + (ctx.int('timeout', { min: 1 }) ?? WAIT_S) * 1000;
  const patient = outlast(ctx.io, deadline);
  let said = '';
  for (;;) {
    try {
      return await patient(() => ctx.call('takeNetworkDevice', { params: { dev } }));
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

export const netdevCommands: Command[] = [
  {
    path: ['netdev', 'ls'],
    summary: 'network test devices (SSH): online or offline, free or who holds them',
    async run(ctx) {
      const res = await ctx.call('getNetworkDevices', {});
      ctx.print(res, () => (res.items.length ? res.items.map(deviceLine) : ['no network devices']));
    },
  },
  {
    path: ['netdev', 'add'],
    summary: 'register a network test device; tasks ask for it by its name (requirements.devices)',
    args: [
      { name: 'name', required: true },
      { name: 'host', required: true },
    ],
    write: true,
    options: fieldOpts,
    async run(ctx) {
      const body: NetworkDeviceCreate = { name: ctx.arg('name')!, host: ctx.arg('host')!, ...fields(ctx) };
      const d = await ctx.call('createNetworkDevice', { body });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['netdev', 'set'],
    summary: 'change a network test device',
    args: DEVICE,
    write: true,
    options: {
      name: { type: 'string', value: '<name>', description: 'the name tasks ask for' },
      host: { type: 'string', value: '<host>', description: 'host name or IP address' },
      ...fieldOpts,
    },
    async run(ctx) {
      const body: NetworkDevicePatch = {
        ...(ctx.str('name') !== undefined ? { name: ctx.str('name')! } : {}),
        ...(ctx.str('host') !== undefined ? { host: ctx.str('host')! } : {}),
        ...fields(ctx),
      };
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const d = await ctx.call('updateNetworkDevice', { params: { dev: ctx.arg('device')! }, body });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['netdev', 'rm'],
    summary: 'remove a network test device (refused while a run holds it)',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteNetworkDevice', { params: { dev: ctx.arg('device')! } });
      ctx.print(res, () => [`${ctx.arg('device')} removed`]);
    },
  },
  {
    path: ['netdev', 'use'],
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
      const d = await ctx.call('useNetworkDevice', {
        params: { dev: ctx.arg('device')! },
        body: { in_use: true, until, ...(note !== undefined ? { note } : {}) },
      });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['netdev', 'free'],
    summary: 'end your own "in use" mark: runs may take the device again',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const d = await ctx.call('useNetworkDevice', {
        params: { dev: ctx.arg('device')! },
        body: { in_use: false },
      });
      ctx.print(d, () => [deviceLine(d)]);
    },
  },
  {
    path: ['netdev', 'take'],
    summary:
      'take a device for this run alone until it ends (or `netdev release`); prints how to connect, the credential goes to a private file',
    args: DEVICE,
    write: true,
    options: {
      wait: { type: 'boolean', description: 'wait while another run or the owner has it (exit 1 at the timeout)' },
      timeout: { type: 'string', value: '<seconds>', description: `how long --wait waits (default ${WAIT_S})` },
    },
    async run(ctx) {
      const d = await take(ctx, ctx.arg('device')!);
      if (!d) return 1;
      const { host, port, username, secret } = await ctx.call('getNetworkDeviceCredential', { params: { dev: d.id } });
      const target = `-p ${port} ${username ? `${username}@` : ''}${host}`;
      const isKey = !!secret && /PRIVATE KEY-----/.test(secret);
      const file = secret ? credentialPath(ctx, d.name) : null;
      // ssh refuses a private key without its last line break; a password must not get one.
      if (file) await ctx.io.writeFile(file, isKey ? `${secret!.trimEnd()}\n` : secret!, 0o600);
      const ssh = !file ? `ssh ${target}` : isKey ? `ssh -i ${file} ${target}` : `sshpass -f ${file} ssh ${target}`;
      ctx.print({ device: d, credential_file: file, ssh }, () => [
        `${d.name} is this run's until it ends or \`vibem netdev release "${d.name}"\``,
        ssh,
        ...(d.notes ? [`notes: ${d.notes}`] : []),
      ]);
      return 0;
    },
  },
  {
    path: ['netdev', 'release'],
    summary: 'give back a network test device this run holds',
    args: DEVICE,
    write: true,
    async run(ctx) {
      const d = await ctx.call('releaseNetworkDevice', { params: { dev: ctx.arg('device')! } });
      await ctx.io.writeFile(credentialPath(ctx, d.name), '', 0o600);
      ctx.print(d, () => [`${d.name} given back`]);
    },
  },
];
