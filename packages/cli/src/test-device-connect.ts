/**
 * How a run connects to a test device it holds, per connection type (task VM-3120): the credential goes into a private
 * file, adb gets a server that knows the device's key, and the device says what it is.
 */
import type { TestDeviceAccess, TestDeviceFacts, TestDeviceView } from '@vibem/shared';
import { adbSerial, FACTS_SCRIPT, parseFacts, testDeviceDir } from '@vibem/shared';
import type { CliIO } from './io.js';

export interface DeviceLink {
  /** What to run or open, one line each. */
  use: string[];
  credential_file: string | null;
  ssh: string | null;
  adb_serial: string | null;
  dev_path: string | null;
  facts: TestDeviceFacts | null;
  /** Why the device, though held, cannot be used yet. */
  problem: string | null;
}

const FACTS_TIMEOUT_MS = 20_000;
/** Someone may have to tap "Allow" on the device. */
const ADB_ANSWER_MS = 30_000;

type Exec = NonNullable<CliIO['exec']>;
const none: Exec = () => Promise.resolve({ code: null, out: '' });

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const dirOf = (io: CliIO) => testDeviceDir(io.env.VIBEM_RUN_ID ?? 'session');

export async function connectDevice(io: CliIO, d: TestDeviceAccess): Promise<DeviceLink> {
  const dir = dirOf(io);
  const base: DeviceLink = {
    use: [],
    credential_file: null,
    ssh: null,
    adb_serial: d.adb_serial,
    dev_path: d.dev_path,
    facts: null,
    problem: null,
  };
  switch (d.connection.type) {
    case 'ssh':
      return { ...base, ...(await ssh(io, dir, d, d.connection)) };
    case 'adb_wifi':
    case 'adb_usb':
      return { ...base, ...(await adb(io, dir, d)) };
    case 'node':
      return { ...base, use: [`device node: ${d.dev_path ?? 'unplugged'}`] };
  }
}

async function ssh(
  io: CliIO,
  dir: string,
  d: TestDeviceAccess,
  c: Extract<TestDeviceAccess['connection'], { type: 'ssh' }>,
): Promise<Partial<DeviceLink>> {
  const { secret } = d;
  const isKey = !!secret && /PRIVATE KEY-----/.test(secret);
  const file = secret ? `${dir}/${slug(d.name)}` : null;
  // ssh refuses a private key without its last line break; a password must not get one.
  if (file) await io.writeFile(file, isKey ? `${secret!.trimEnd()}\n` : secret!, 0o600);
  const argv = [
    ...(file && !isKey ? ['sshpass', '-f', file] : []),
    'ssh',
    ...(file && isKey ? ['-i', file] : []),
    // Nobody is there to confirm the host key of the first connection; a changed one is still refused.
    ...['-o', 'StrictHostKeyChecking=accept-new', '-p', String(c.port)],
    `${c.username ? `${c.username}@` : ''}${c.host}`,
  ];
  const line = argv.join(' ');
  const [cmd, ...args] = argv as [string, ...string[]];
  const options = args.slice(0, -1);
  const probe = [...options, '-o', 'ConnectTimeout=10', ...(file && !isKey ? [] : ['-o', 'BatchMode=yes'])];
  const res = await (io.exec ?? none)(cmd, [...probe, args.at(-1)!, FACTS_SCRIPT], { timeoutMs: FACTS_TIMEOUT_MS });
  const problem =
    res.code === null
      ? `${cmd} is not installed here (vibem tool add ${cmd === 'ssh' ? 'openssh' : cmd})`
      : res.code === 255 || (cmd === 'sshpass' && res.code === 5)
        ? `ssh does not get in: ${lastLine(res.out)}`
        : null;
  return { use: [line], credential_file: file, ssh: line, facts: parseFacts(res.out), problem };
}

async function adb(io: CliIO, dir: string, d: TestDeviceAccess): Promise<Partial<DeviceLink>> {
  const serial = d.adb_serial;
  if (!serial) return { problem: `${d.name} is not plugged in` };
  const exec = io.exec ?? none;
  const file = `${dir}/${slug(d.name)}.adb_key`;
  const home = `${dir}/${slug(d.name)}.home`;
  if (d.secret) {
    const key = `${d.secret.trimEnd()}\n`;
    // The folder is adb's list of keys to try; the home's key is the one it shows to a device that knows none.
    await io.writeFile(file, key, 0o600);
    await io.writeFile(`${home}/.android/adbkey`, key, 0o600);
  }
  const env = { HOME: home, ADB_VENDOR_KEYS: dir, ADB_MDNS_AUTO_CONNECT: '0' };
  const run = (args: string[], timeoutMs = 15_000) => exec('adb', args, { env, timeoutMs });
  const link = {
    use: [`export ADB_VENDOR_KEYS=${dir}`, `adb -s ${serial} shell`],
    credential_file: d.secret ? file : null,
  };
  // An adb server started without the key never learns it. One started by an earlier take reads new keys by itself.
  const marker = `${dir}/adb-server`;
  const ours = await io.readFile(marker).then(
    (s) => s.trim(),
    () => '',
  );
  const restart = async () => {
    await run(['kill-server']);
    const started = await run(['start-server']);
    if (started.code !== null) await io.writeFile(marker, home, 0o600);
    return started;
  };
  if (!ours && (await restart()).code === null) {
    return { ...link, problem: 'adb is not installed here (vibem tool add android-tools)' };
  }
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = io.now ?? Date.now;
  const deadline = now() + ADB_ANSWER_MS;
  let asked = !ours || ours === home;
  for (;;) {
    const connected = d.connection.type === 'adb_wifi' ? (await run(['connect', serial])).out : '';
    const state = await run(['-s', serial, 'get-state']);
    if (state.code === 0 && /^device$/m.test(state.out)) break;
    const unauthorized = /unauthorized|authenticate/i.test(`${connected} ${state.out}`);
    if (unauthorized && !asked) {
      // The question on its screen must be about this device's key, not about that of the first one taken.
      asked = true;
      await restart();
      continue;
    }
    if (now() >= deadline) {
      return {
        ...link,
        problem: unauthorized
          ? `${d.name} does not accept the key: someone has to tap "Always allow" on its screen` +
            (d.connection.type === 'adb_wifi' ? ' (the owner can also pair it: vibem test-device authorize)' : '')
          : `adb does not reach ${d.name} (${lastLine(`${connected}\n${state.out}`)})`,
      };
    }
    await sleep(1_000);
  }
  const res = await run(['-s', serial, 'shell', FACTS_SCRIPT], FACTS_TIMEOUT_MS);
  return { ...link, facts: parseFacts(res.out) };
}

/** The device was given back: its credential is gone from the session. */
export async function disconnectDevice(io: CliIO, d: TestDeviceView): Promise<void> {
  const dir = dirOf(io);
  const serial = adbSerial(d.connection);
  if (serial) await io.exec?.('adb', ['disconnect', serial], { timeoutMs: 10_000 });
  const files = serial ? [`${slug(d.name)}.adb_key`, `${slug(d.name)}.home/.android/adbkey`] : [slug(d.name)];
  for (const file of files) await io.writeFile(`${dir}/${file}`, '', 0o600);
}

const lastLine = (out: string) => (out.split('\n').filter(Boolean).pop() ?? 'no answer').slice(0, 200);
