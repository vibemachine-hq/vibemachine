/**
 * Test devices by connection type (task VM-3120, SPEC §4.8): what the UI, the CLI, prompts and the master say about
 * each, and how facts are read. Reservation knows none of this.
 */
import type {
  TestDevice,
  TestDeviceConnection,
  TestDeviceConnectionType,
  TestDeviceFacts,
} from './schemas/test-device.js';
import { TestDeviceRequirement } from './schemas/test-device.js';

export interface ConnectionInfo {
  title: string;
  /** What its credential is; null = it has none. */
  credential: 'login' | 'adb_key' | null;
  adb: boolean;
  /** Attached to a node (`device_id`) instead of reached over the network (`host`, `port`). */
  attached: boolean;
}

export const CONNECTIONS: Readonly<Record<TestDeviceConnectionType, ConnectionInfo>> = {
  ssh: { title: 'SSH', credential: 'login', adb: false, attached: false },
  adb_wifi: { title: 'Android over Wi-Fi (ADB)', credential: 'adb_key', adb: true, attached: false },
  adb_usb: { title: 'Android over USB (ADB)', credential: 'adb_key', adb: true, attached: true },
  node: { title: 'Attached to a node (USB, serial)', credential: null, adb: false, attached: true },
};

/** The node device behind an attached test device, else null. */
export const attachedDevice = (d: Pick<TestDevice, 'connection'>): string | null =>
  'device_id' in d.connection ? d.connection.device_id : null;

/** The host a run has to reach, else null. */
export const deviceHost = (d: Pick<TestDevice, 'connection'>): string | null =>
  'host' in d.connection ? d.connection.host : null;

const hostPort = (host: string, port: number) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

/** `root@192.0.2.20:22`, `192.0.2.30:5555`; `node pi` for an attached one. */
export function connectionAddress(c: TestDeviceConnection, node?: string | null): string {
  if ('device_id' in c) return node ? `node ${node}` : 'a removed node';
  return `${c.type === 'ssh' && c.username ? `${c.username}@` : ''}${hostPort(c.host, c.port)}`;
}

/** `adb -s <serial>`: the address over Wi-Fi, the USB serial number of an attached one; null when it is no ADB device. */
export function adbSerial(c: TestDeviceConnection, usbSerial?: string | null): string | null {
  if (c.type === 'adb_wifi') return hostPort(c.host, c.port);
  return c.type === 'adb_usb' ? (usbSerial ?? null) : null;
}

/**
 * Prints `key=value` lines about the device it runs on; for `sh` on Android and on any Linux. Reads only, and a tool
 * that is missing leaves its line out.
 */
export const FACTS_SCRIPT = `
p() { [ -n "$2" ] && echo "vibem.$1=$2"; }
p arch "$(uname -m 2>/dev/null)"
if command -v getprop >/dev/null 2>&1; then
  p os android
  p os_version "$(getprop ro.build.version.release)"
  p api_level "$(getprop ro.build.version.sdk)"
  p model "$(getprop ro.product.manufacturer) $(getprop ro.product.model)"
  p screen "$(wm size 2>/dev/null | tail -n 1 | sed 's/.*: *//')"
  p battery "$(dumpsys battery 2>/dev/null | sed -n 's/^ *level: *//p' | head -n 1)"
  p free_kb "$(df -k /data 2>/dev/null | tail -n 1 | awk '{print $4}')"
else
  p os "$(uname -s 2>/dev/null)"
  p os_version "$(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"
  p model "$(cat /proc/device-tree/model 2>/dev/null | tr -d '\\0' | grep . || cat /sys/class/dmi/id/product_name 2>/dev/null)"
  p screen "$(cat /sys/class/drm/*/modes 2>/dev/null | head -n 1)"
  p battery "$(cat /sys/class/power_supply/*/capacity 2>/dev/null | head -n 1)"
  p free_kb "$(df -kP "$HOME" 2>/dev/null | tail -n 1 | awk '{print $4}')"
fi
true
`.trim();

const ARCH: Readonly<Record<string, string>> = { aarch64: 'arm64', x86_64: 'amd64', armv7l: 'arm', armv8l: 'arm' };

/** The facts in the output of {@link FACTS_SCRIPT}; null when it holds none (a login banner, an error text). */
export function parseFacts(out: string): TestDeviceFacts | null {
  const got = new Map<string, string>();
  for (const line of out.split('\n')) {
    const m = /^vibem\.([a-z_]+)=(.*)$/.exec(line.trim());
    // eslint-disable-next-line no-control-regex
    if (m) got.set(m[1]!, m[2]!.replace(/[\x00-\x1f\x7f]/g, '').trim());
  }
  if (!got.size) return null;
  const text = (key: string, max: number) => got.get(key)?.slice(0, max) || null;
  const int = (key: string, min: number, max: number) => {
    const n = /^\d+$/.test(got.get(key) ?? '') ? Number(got.get(key)) : NaN;
    return n >= min && n <= max ? n : null;
  };
  const kb = int('free_kb', 0, Number.MAX_SAFE_INTEGER);
  const arch = text('arch', 50);
  const screen = text('screen', 50);
  return {
    model: text('model', 200),
    os: text('os', 100)?.toLowerCase() ?? null,
    os_version: text('os_version', 200),
    api_level: int('api_level', 1, 10_000),
    arch: arch && (ARCH[arch] ?? arch),
    screen: screen && /^\d+x\d+/.test(screen) ? screen : null,
    battery_percent: int('battery', 0, 100),
    free_mb: kb === null ? null : Math.floor(kb / 1024),
  };
}

/** `Google Pixel 7 · android 14 (API 34) · arm64 · 1080x2400 · battery 80 % · 12.3 GB free`; empty when unknown. */
export function factsText(f: TestDeviceFacts | null): string {
  if (!f) return '';
  // Linux names itself in its version already (`Debian GNU/Linux 13`).
  const os = f.os === 'linux' && f.os_version ? f.os_version : [f.os, f.os_version].filter(Boolean).join(' ');
  return [
    f.model,
    os && `${os}${f.api_level ? ` (API ${f.api_level})` : ''}`,
    f.arch,
    f.screen,
    f.battery_percent === null ? null : `battery ${f.battery_percent} %`,
    f.free_mb === null ? null : `${f.free_mb >= 1024 ? `${(f.free_mb / 1024).toFixed(1)} GB` : `${f.free_mb} MB`} free`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Where a run's session keeps the credentials of the devices it took: `vibem test-device take` writes them there. */
export const testDeviceDir = (runId: string): string => `/tmp/vibem-devices-${runId}`;

/** `aarch64` → `arm64`: as Docker and nodes name it. */
const archName = (a: string): string => ARCH[a.trim().toLowerCase()] ?? a.trim().toLowerCase();

/** `os=android, arch=arm64, version>=14, api>=30, label=tv`: a requirement as people write and read it (VM-3129). */
export function formatDeviceRequirement(r: TestDeviceRequirement): string {
  return [
    r.os && `os=${r.os}`,
    r.arch && `arch=${archName(r.arch)}`,
    r.min_os_version && `version>=${r.min_os_version}`,
    r.min_api_level && `api>=${r.min_api_level}`,
    ...(r.labels ?? []).map((l) => `label=${l}`),
  ]
    .filter(Boolean)
    .join(', ');
}

/** Whether a text asks for a device by its properties: the name of a test device never holds `=`. */
export const isDeviceRequirement = (text: string): boolean => text.includes('=');

/** Reads {@link formatDeviceRequirement}'s text; an `Error` says in words what is wrong. */
export function parseDeviceRequirement(text: string): TestDeviceRequirement {
  const r: { -readonly [K in keyof TestDeviceRequirement]: TestDeviceRequirement[K] } = {};
  const once = (key: keyof TestDeviceRequirement, word: string) => {
    if (r[key] !== undefined) throw new Error(`"${word}" is given twice`);
  };
  for (const part of text.split(',').map((p) => p.trim())) {
    if (!part) continue;
    const m = /^([a-z]+)\s*(>=|=)\s*(.+)$/i.exec(part);
    const word = m ? `${m[1]!.toLowerCase()}${m[2]}` : '';
    const value = m?.[3]!.trim() ?? '';
    if (word === 'os=') {
      once('os', 'os');
      r.os = value;
    } else if (word === 'arch=') {
      once('arch', 'arch');
      r.arch = archName(value);
    } else if (word === 'version>=') {
      once('min_os_version', 'version');
      r.min_os_version = value;
    } else if (word === 'api>=') {
      once('min_api_level', 'api');
      if (!/^\d+$/.test(value)) throw new Error(`"${part}": the API level is a whole number`);
      r.min_api_level = Number(value);
    } else if (word === 'label=') {
      r.labels = [...(r.labels ?? []), value];
    } else {
      throw new Error(`"${part}": use os=, arch=, version>=, api>= or label=`);
    }
  }
  const res = TestDeviceRequirement.safeParse(r);
  if (!res.success) {
    const issue = res.error.issues[0]!;
    const at = issue.path[0];
    throw new Error(`${at ? `${String(at).replace(/^min_/, '').replaceAll('_', ' ')}: ` : ''}${issue.message}`);
  }
  return res.data;
}

/** Several requirements separated by `;`. */
export const parseDeviceRequirements = (text: string): TestDeviceRequirement[] =>
  text
    .split(';')
    .filter((t) => t.trim())
    .map(parseDeviceRequirement);

/** The numbers of the first version in a text (`Debian GNU/Linux 13` → `[13]`); null when it has none. */
const versionOf = (text: string): number[] | null => /\d+(?:\.\d+)*/.exec(text)?.[0].split('.').map(Number) ?? null;

function olderThan(have: number[], want: number[]): boolean {
  for (let i = 0; i < want.length; i++) {
    const d = (have[i] ?? 0) - want[i]!;
    if (d !== 0) return d < 0;
  }
  return false;
}

/**
 * Why a device is not what a requirement asks for, null when it is. What is not known about it never counts as
 * fitting: its facts are read when a run first takes it or the owner pairs it.
 */
export function deviceMisfit(d: Pick<TestDevice, 'facts' | 'labels'>, r: TestDeviceRequirement): string | null {
  const f = d.facts;
  const has = new Set(d.labels.map((l) => l.trim().toLowerCase()));
  const missing = (r.labels ?? []).find((l) => !has.has(l.trim().toLowerCase()));
  if (missing !== undefined) return `no label ${missing}`;
  if (r.os) {
    if (!f?.os) return 'its OS is not known yet';
    if (f.os.toLowerCase() !== r.os.toLowerCase()) return `its OS is ${f.os}`;
  }
  if (r.arch) {
    if (!f?.arch) return 'its architecture is not known yet';
    if (archName(f.arch) !== archName(r.arch)) return `its architecture is ${f.arch}`;
  }
  if (r.min_api_level) {
    if (!f?.api_level) return f?.os && f.os !== 'android' ? 'it has no Android API' : 'its API level is not known yet';
    if (f.api_level < r.min_api_level) return `API ${f.api_level} is below ${r.min_api_level}`;
  }
  if (r.min_os_version) {
    const have = f?.os_version ? versionOf(f.os_version) : null;
    if (!have) return 'its OS version is not known yet';
    if (olderThan(have, versionOf(r.min_os_version)!)) return `version ${have.join('.')} is below ${r.min_os_version}`;
  }
  return null;
}
