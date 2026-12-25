/**
 * `vibem self-update` for native installs (SPEC §3.4, task VM-583). The running (known-good) CLI drives the update:
 *
 *   1. reads the install's paths from `<etc>/install.conf` (written by install.sh; `$VIBEM_INSTALL_CONF`);
 *   2. without `--to` finds the bundle (task VM-590): a master machine picks the newest in its bundle directory
 *      (`VIBEM_NATIVE_BUNDLE_DIR` of `vibemachine.env`, default `<master data>/bundles`); a node asks its master
 *      (`GET /api/v1/native-bundles` with the node token of `node.json`, the master's CA pinned) and takes the master's
 *      own build, else the newest; `--version` picks one. Then it fetches the bundle (a URL or a file) into `<prefix>/releases/.update-*` and checks its sha256 (`--sha256`, else
 *      the `.sha256` file next to it: a checksum is required);
 *   3. unpacks it, checks VERSION and ARCH, takes a master backup (`vibem-master backup`, roles with a master);
 *   4. runs the new bundle's install.sh with the install's paths: it switches `current`, keeps the old release as
 *      `previous`, rewrites units and commands and restarts the units;
 *   5. waits until the services are healthy (master `GET /api/v1/health`; node: its health file written by an agent
 *      started after the restart and connected to the master);
 *   6. on a failure after the switch: points `current` back at the old release, removes the failed one, puts the unit
 *      files from before the update back (they name the release's run image, VM-2380), restores the
 *      master backup of step 3 (VM-1485), restarts the units and waits for health again. install.sh keeps two releases and would prune the one `previous` named before
 *      the update, so it is parked in the work directory first and put back as `previous` on a rollback or a failed
 *      install (task VM-669): after a rollback a second step back still works.
 *
 * macOS installs (task VM-2168, `VIBEM_INSTALL_OS=darwin`): the services are launchd jobs `com.vibemachine.master|node`
 * — LaunchDaemons (domain `system`, run as root) or LaunchAgents of one user (`~/Library/LaunchAgents`, domain
 * `gui/<uid>`, or `user/<uid>` without a login session; run as that user without sudo). A restart is `launchctl kickstart -k`, the services' user is entered with
 * `sudo -H -u`, and the bundle must say `darwin` in its OS file. The master serves Linux bundles only, so a Mac gives
 * `--to` (install.sh --update downloads the darwin bundle).
 *
 * Everything outside the process goes through `SelfUpdateSystem`, so the flow is unit-tested with a fake.
 */

import {
  compareBundleVersions,
  parseSha256Line,
  pickNativeBundle,
  scanNativeBundles,
  type NativeBundleInfo,
} from '@vibem/shared/light';

export interface InstallConf {
  prefix: string;
  data: string;
  etc: string;
  bin: string;
  unitdir: string;
  role: 'master' | 'node' | 'master+node';
  arch: string;
  /** The services' user (`root` unless install.sh had `--user`). */
  user: string;
  /** `linux`, or `darwin` for a macOS install (launchd, VM-2168). */
  os: 'linux' | 'darwin';
}

/** How a node reaches its master (from `node.json`). */
export interface MasterAuth {
  token: string;
  /** The master's internal CA (pinned) for an https master. */
  ca?: string;
}

export interface ExecOptions {
  /** Return stdout instead of printing it. */
  capture?: boolean;
  /** Added to this process's environment. */
  env?: Record<string, string>;
}

export interface ExecResult {
  code: number;
  stdout: string;
}

/** Everything self-update touches outside itself. */
export interface SelfUpdateSystem {
  /** File contents, null when it does not exist. */
  readText(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  readlink(path: string): Promise<string | null>;
  /** Replaces a file atomically (temp file + rename), mode 0644. */
  writeText(path: string, text: string): Promise<void>;
  /** Points `link` at `target` atomically (temp link + rename). */
  setLink(link: string, target: string): Promise<void>;
  /** Removes a file, link or directory tree; no error when missing. */
  remove(path: string): Promise<void>;
  /** Moves a file or directory (same file system). */
  rename(from: string, to: string): Promise<void>;
  /** A new empty directory `<dir>/<prefix>XXXX`. */
  makeTempDir(dir: string, prefix: string): Promise<string>;
  /** Streams a URL into a file; throws on a non-2xx answer. `auth`: bearer token and pinned CA (the master). */
  download(url: string, dest: string, auth?: MasterAuth): Promise<void>;
  /** Text of a small URL (a `.sha256` file, the master's bundle list); throws on a non-2xx answer. */
  fetchText(url: string, auth?: MasterAuth): Promise<string>;
  /** Size and mtime of a regular file; null when it is missing or not a file. */
  stat(path: string): Promise<{ bytes: number; mtimeMs: number } | null>;
  /** Resolves true when the URL answers 2xx within a few seconds. */
  httpOk(url: string): Promise<boolean>;
  sha256(path: string): Promise<string>;
  /** Copies a file. */
  copy(from: string, to: string): Promise<void>;
  /** Runs a program; its stderr (and stdout unless `capture`) goes to our stderr. */
  exec(cmd: string, args: readonly string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Directory entries (names). */
  list(dir: string): Promise<string[]>;
  isRoot(): boolean;
  /** systemd runs this machine (`/run/systemd/system` exists and `systemctl` is on PATH). */
  systemdUp(): Promise<boolean>;
  /** `launchctl` is on PATH (macOS). */
  launchdUp(): Promise<boolean>;
  /** This process's user id. */
  uid(): number;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface SelfUpdateOptions {
  confPath: string;
  /** Bundle URL (http/https) or file path; absent = a bundle the master serves (task VM-590). */
  to?: string;
  /** Without `to`: this version of the master's bundles (default: see the module comment). */
  version?: string;
  /** Expected sha256 (hex); default: the `.sha256` next to the bundle. */
  sha256?: string;
  /** Install even when the bundle carries the running version. */
  force?: boolean;
  /** Install without restarting the units (and without health check / rollback). */
  noRestart?: boolean;
  /** Skip the master backup. */
  noBackup?: boolean;
  /** Seconds to wait for health after a restart (default 120). */
  healthTimeoutS?: number;
}

/** Where the bundle comes from: `to`, or what the master serves. */
interface BundleSource {
  to: string;
  /** The version the master's listing names. */
  version?: string;
  sha256?: string;
  auth?: MasterAuth;
}

export type SelfUpdateStatus = 'updated' | 'installed' | 'up_to_date' | 'rolled_back' | 'rollback_failed';

export interface SelfUpdateResult {
  status: SelfUpdateStatus;
  from: string;
  to: string;
  /** The master backup taken before the switch. */
  backup: string | null;
  /** Why the update was rolled back, or what is wrong now. */
  error?: string;
}

/** An error before anything changed on the machine. */
export class SelfUpdateError extends Error {}

export const DEFAULT_INSTALL_CONF = '/etc/vibemachine/install.conf';
export const DEFAULT_HEALTH_TIMEOUT_S = 120;
const HEALTH_POLL_MS = 1000;
const VERSION_RE = /^[A-Za-z0-9.+_-]+$/;

/** `KEY=value` lines (comments and blanks ignored; optional single or double quotes). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l);
    if (!m) continue;
    let v = m[2]!;
    if (v.length >= 2 && ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"')))) {
      v = v.slice(1, -1);
    }
    out[m[1]!] = v;
  }
  return out;
}

export function parseInstallConf(text: string, path: string): InstallConf {
  const e = parseEnvFile(text);
  const get = (k: string) => {
    const v = e[`VIBEM_INSTALL_${k}`];
    if (!v) throw new SelfUpdateError(`${path} has no VIBEM_INSTALL_${k} (re-run install.sh of the installed bundle)`);
    return v;
  };
  const role = get('ROLE');
  const os = e.VIBEM_INSTALL_OS || 'linux';
  if (os !== 'linux' && os !== 'darwin') throw new SelfUpdateError(`${path}: unknown os ${os}`);
  if (role !== 'master' && role !== 'node' && role !== 'master+node') {
    throw new SelfUpdateError(`${path}: unknown role ${role}`);
  }
  return {
    prefix: get('PREFIX'),
    data: get('DATA'),
    etc: get('ETC'),
    bin: get('BIN'),
    unitdir: get('UNITDIR'),
    role,
    arch: get('ARCH'),
    user: e.VIBEM_INSTALL_USER || 'root',
    os,
  };
}

const isUrl = (s: string) => /^https?:\/\//i.test(s);
const hasMaster = (c: InstallConf) => c.role !== 'node';
const unitsOf = (c: InstallConf) => (hasMaster(c) ? ['vibemachine-master'] : ['vibemachine-node']);
/** A macOS install of LaunchAgents: one user's services, updated as that user (VM-2168). */
const isAgent = (c: InstallConf) => c.os === 'darwin' && /\/LaunchAgents\/?$/.test(c.unitdir);
/** The launchd label of a unit (images/native/install.sh's mac_label). */
export const launchdLabel = (unit: string) =>
  unit === 'vibemachine-master' ? 'com.vibemachine.master' : 'com.vibemachine.node';
/** The file of a unit: the systemd unit or the launchd plist install.sh writes. */
const unitFile = (c: InstallConf, unit: string) =>
  `${c.unitdir}/${c.os === 'darwin' ? `${launchdLabel(unit)}.plist` : `${unit}.service`}`;

/**
 * The launchd domain of a unit's job: `system` for LaunchDaemons; for LaunchAgents the one that has the job, else the
 * one install.sh picks (mac_domain): the user's GUI session, `user/<uid>` without one (a Mac reached over SSH, VM-2380).
 */
async function launchdDomain(conf: InstallConf, sys: SelfUpdateSystem, unit: string): Promise<string> {
  if (!isAgent(conf)) return 'system';
  const has = async (target: string) => (await sys.exec('launchctl', ['print', target], { capture: true })).code === 0;
  const gui = `gui/${sys.uid()}`;
  const user = `user/${sys.uid()}`;
  for (const domain of [gui, user]) if (await has(`${domain}/${launchdLabel(unit)}`)) return domain;
  // Not loaded: a plist for Background sessions loads in user/<uid> only, also after a login (VM-2951).
  if ((await sys.readText(unitFile(conf, unit)))?.includes('<string>Background</string>')) return user;
  return (await has(gui)) ? gui : user;
}

/** Runs a command of the install as its services' user: directly when that is us, else runuser (Linux) or sudo (macOS). */
function execAs(conf: InstallConf, sys: SelfUpdateSystem, cmd: string, args: string[], opts?: ExecOptions) {
  if (conf.user === 'root' || isAgent(conf)) return sys.exec(cmd, args, opts);
  if (conf.os === 'darwin') return sys.exec('sudo', ['-H', '-u', conf.user, '--', cmd, ...args], opts);
  return sys.exec('runuser', ['-u', conf.user, '--', cmd, ...args], opts);
}

/** How long a stop waits for launchd to let go of a booted-out job (VM-2173). */
const LAUNCHD_STOP_WAIT_S = 30;
/** Tries to load a job, 2 s apart: launchd can refuse it for a moment after a bootout (as install.sh, VM-2380). */
const LAUNCHD_BOOTSTRAP_TRIES = 5;

/**
 * Stops a service (the rollback's restore): systemctl stop, or launchctl bootout (KeepAlive would restart it). bootout
 * returns while the job still shuts down (VM-2173), so it waits until `launchctl print` no longer finds the job: the
 * restore must not run under a master that still writes its database, and a bootstrap of a job still there fails.
 */
async function stopService(conf: InstallConf, sys: SelfUpdateSystem, unit: string) {
  if (conf.os === 'darwin') {
    const target = `${await launchdDomain(conf, sys, unit)}/${launchdLabel(unit)}`;
    const r = await sys.exec('launchctl', ['bootout', target]);
    for (let i = 0; i < LAUNCHD_STOP_WAIT_S; i++) {
      if ((await sys.exec('launchctl', ['print', target], { capture: true })).code !== 0) break;
      await sys.sleep(1000);
    }
    return r;
  }
  return sys.exec('systemctl', ['stop', `${unit}.service`]);
}

/** Restarts a service: systemctl restart, or launchctl kickstart -k (bootstrap from its plist when it is not loaded). */
async function restartService(conf: InstallConf, sys: SelfUpdateSystem, unit: string, log: Log) {
  if (conf.os === 'darwin') {
    const domain = await launchdDomain(conf, sys, unit);
    const label = launchdLabel(unit);
    let r = await sys.exec('launchctl', ['kickstart', '-k', `${domain}/${label}`]);
    for (let i = 0; r.code !== 0 && i < LAUNCHD_BOOTSTRAP_TRIES; i++) {
      if (i > 0) await sys.sleep(2000);
      r = await sys.exec('launchctl', ['bootstrap', domain, unitFile(conf, unit)]);
    }
    if (r.code !== 0) log(`launchctl could not restart ${label} (exit ${r.code})`);
    return;
  }
  const r = await sys.exec('systemctl', ['restart', `${unit}.service`]);
  if (r.code !== 0) log(`systemctl restart ${unit} failed (exit ${r.code})`);
}

/** The first word of a `sha256sum` line, lower case; null unless it is 64 hex digits. */
export const parseSha256 = parseSha256Line;

/**
 * The bundle the master serves for this install (task VM-590): see the module comment. Null when an automatic pick
 * finds nothing newer than `from` (then the install is up to date).
 */
export async function findMasterBundle(
  conf: InstallConf,
  from: string,
  version: string | undefined,
  sys: SelfUpdateSystem,
  log: Log,
): Promise<BundleSource | null> {
  if (conf.os === 'darwin') {
    throw new SelfUpdateError(
      `the master serves Linux bundles only: give --to vibemachine-<version>-darwin-${conf.arch}.tar.gz ` +
        '(install.sh --update downloads it from the release)',
    );
  }
  if (hasMaster(conf)) {
    const env = parseEnvFile((await sys.readText(`${conf.etc}/vibemachine.env`)) ?? '');
    const dir = env.VIBEM_NATIVE_BUNDLE_DIR || `${env.VIBEM_DATA_DIR || `${conf.data}/master`}/bundles`;
    const items = await scanNativeBundles(dir, {
      list: (d) => sys.list(d).catch(() => []),
      stat: (p) => sys.stat(p),
      readText: (p) => sys.readText(p),
    });
    const pick = pickNativeBundle(items, { arch: conf.arch, version });
    if (!pick.bundle) {
      throw new SelfUpdateError(
        `${pick.why} in ${dir}: drop vibemachine-<version>-linux-${conf.arch}.tar.gz and its .sha256 there, or give --to`,
      );
    }
    if (version === undefined && compareBundleVersions(pick.bundle.version, from) < 0) {
      log(`the newest bundle in ${dir} is ${pick.bundle.version}, older than ${from} (--version installs it)`);
      return null;
    }
    log(`bundle ${pick.bundle.file} from ${dir} (${pick.why})`);
    return { to: `${dir}/${pick.bundle.file}`, sha256: pick.bundle.sha256, version: pick.bundle.version };
  }
  const env = parseEnvFile((await sys.readText(`${conf.etc}/vibemachine-node.env`)) ?? '');
  const path = env.VIBEM_NODE_CONFIG || `${conf.data}/node/node.json`;
  let node: { master?: unknown; token?: unknown; ca?: unknown };
  try {
    node = JSON.parse((await sys.readText(path)) ?? 'null') as typeof node;
  } catch {
    node = {};
  }
  if (typeof node?.master !== 'string' || typeof node.token !== 'string') {
    throw new SelfUpdateError(`${path} holds no master URL and node token (has this node joined?); give --to`);
  }
  const master = node.master.replace(/\/+$/, '');
  const auth: MasterAuth = { token: node.token, ...(typeof node.ca === 'string' ? { ca: node.ca } : {}) };
  let list: NativeBundleListBody;
  try {
    const url = `${master}/api/v1/native-bundles?filter[arch]=${encodeURIComponent(conf.arch)}&limit=500`;
    list = JSON.parse(await sys.fetchText(url, auth)) as NativeBundleListBody;
  } catch (err) {
    throw new SelfUpdateError(`cannot list the master's bundles: ${(err as Error).message}; give --to`);
  }
  const items = Array.isArray(list?.items) ? list.items : [];
  const build = items.find((b) => b.master_build)?.version;
  const pick = pickNativeBundle(items, { arch: conf.arch, version, prefer: build });
  if (!pick.bundle) throw new SelfUpdateError(`the master at ${master} serves ${pick.why}; give --to`);
  if (version === undefined && pick.bundle.version !== build && compareBundleVersions(pick.bundle.version, from) < 0) {
    log(`the master's newest bundle is ${pick.bundle.version}, older than ${from} (--version installs it)`);
    return null;
  }
  log(`bundle ${pick.bundle.file} from the master at ${master} (${pick.why})`);
  return {
    to: `${master}/api/v1/native-bundles/${encodeURIComponent(pick.bundle.file)}`,
    sha256: pick.bundle.sha256,
    version: pick.bundle.version,
    auth,
  };
}

/** `GET /native-bundles` as the CLI reads it (no schema validation in the light client). */
interface NativeBundleListBody {
  items: (Pick<NativeBundleInfo, 'file' | 'version' | 'arch' | 'sha256' | 'modified_at'> & {
    master_build?: boolean;
  })[];
}

type Log = (line: string) => void;

export async function selfUpdate(opts: SelfUpdateOptions, sys: SelfUpdateSystem, log: Log): Promise<SelfUpdateResult> {
  const confText = await sys.readText(opts.confPath);
  if (confText === null) {
    throw new SelfUpdateError(
      `no native install here (${opts.confPath} is missing). self-update is for installs made with install.sh; ` +
        'Docker installs update with a new image',
    );
  }
  const conf = parseInstallConf(confText, opts.confPath);
  if (isAgent(conf)) {
    // LaunchAgents live in the user's session: root would restart them in the wrong launchd domain.
    if (sys.isRoot()) throw new SelfUpdateError('this install runs as your user (LaunchAgents): run it without sudo');
  } else if (!sys.isRoot()) throw new SelfUpdateError('run it as root: sudo vibem self-update …');
  const restart = !opts.noRestart;
  if (restart && conf.os === 'darwin' && !(await sys.launchdUp())) {
    throw new SelfUpdateError('launchctl is not on PATH: give --no-restart to only install the new release');
  }
  if (restart && conf.os === 'linux' && !(await sys.systemdUp())) {
    throw new SelfUpdateError('systemd is not running here: give --no-restart to only install the new release');
  }
  const currentLink = `${conf.prefix}/current`;
  const oldTarget = await sys.readlink(currentLink);
  if (!oldTarget) throw new SelfUpdateError(`${currentLink} is missing: the install is broken, re-run install.sh`);
  const from = (await sys.readText(`${currentLink}/VERSION`))?.trim() ?? 'unknown';

  // ── Find, fetch and verify ──
  let expected = opts.sha256 !== undefined ? parseSha256(opts.sha256) : null;
  if (opts.sha256 !== undefined && !expected) throw new SelfUpdateError('--sha256 must be 64 hex digits');
  let source: BundleSource | null;
  if (opts.to !== undefined) source = { to: opts.to };
  else {
    if (opts.sha256 !== undefined) throw new SelfUpdateError('--sha256 needs --to (the master lists the checksum)');
    source = await findMasterBundle(conf, from, opts.version, sys, log);
    if (!source) return { status: 'up_to_date', from, to: from, backup: null };
    if (source.version === from && !opts.force) {
      log(`already on ${from} (--force installs it again)`);
      return { status: 'up_to_date', from, to: from, backup: null };
    }
    expected = source.sha256 ?? null;
  }
  const { to: bundleAt, auth } = source;
  const work = await sys.makeTempDir(`${conf.prefix}/releases`, '.update-');
  const previousLink = `${conf.prefix}/previous`;
  // The release `previous` names before the update, parked in `work` while install.sh prunes (VM-669).
  let parked: { target: string; at: string } | null = null;
  try {
    const tarball = `${work}/bundle.tar.gz`;
    if (isUrl(bundleAt)) {
      if (!expected) {
        let text: string;
        try {
          text = await sys.fetchText(`${bundleAt}.sha256`, auth);
        } catch (err) {
          throw new SelfUpdateError(`no checksum at ${bundleAt}.sha256 (${(err as Error).message}); give --sha256`);
        }
        expected = parseSha256(text);
        if (!expected) throw new SelfUpdateError(`${bundleAt}.sha256 holds no sha256`);
      }
      log(`downloading ${bundleAt}`);
      try {
        await sys.download(bundleAt, tarball, auth);
      } catch (err) {
        throw new SelfUpdateError(`download failed: ${(err as Error).message}`);
      }
    } else {
      if (!(await sys.exists(bundleAt))) throw new SelfUpdateError(`no bundle at ${bundleAt}`);
      if (!expected) {
        const text = await sys.readText(`${bundleAt}.sha256`);
        if (text === null) throw new SelfUpdateError(`no ${bundleAt}.sha256 next to the bundle; give --sha256`);
        expected = parseSha256(text);
        if (!expected) throw new SelfUpdateError(`${bundleAt}.sha256 holds no sha256`);
      }
      await sys.copy(bundleAt, tarball);
    }
    const actual = await sys.sha256(tarball);
    if (actual !== expected) {
      throw new SelfUpdateError(`checksum mismatch: the bundle has sha256 ${actual}, expected ${expected}`);
    }
    log(`checksum ok (sha256 ${actual.slice(0, 12)}…)`);

    // ── Unpack and check ──
    const unpacked = await sys.makeTempDir(work, 'x-');
    const tar = await sys.exec('tar', ['-xzf', tarball, '-C', unpacked, '--no-same-owner']);
    if (tar.code !== 0) throw new SelfUpdateError(`cannot unpack the bundle (tar exit ${tar.code})`);
    const tops = await sys.list(unpacked);
    if (tops.length !== 1) throw new SelfUpdateError('the bundle must hold exactly one top directory');
    const dir = `${unpacked}/${tops[0]}`;
    const to = (await sys.readText(`${dir}/VERSION`))?.trim() ?? '';
    const arch = (await sys.readText(`${dir}/ARCH`))?.trim() ?? '';
    // Darwin bundles name their OS (VM-2168); Linux bundles have no OS file.
    const bundleOs = (await sys.readText(`${dir}/OS`))?.trim() || 'linux';
    if (!VERSION_RE.test(to) || !(await sys.exists(`${dir}/install.sh`))) {
      throw new SelfUpdateError('not a VibeMachine bundle (VERSION or install.sh missing)');
    }
    if (arch !== conf.arch || bundleOs !== conf.os)
      throw new SelfUpdateError(`the bundle is for ${bundleOs}/${arch}, this install is ${conf.os}/${conf.arch}`);
    if (to === from && !opts.force) {
      log(`already on ${from} (--force installs it again)`);
      return { status: 'up_to_date', from, to, backup: null };
    }

    // ── Backup (master) ──
    let backup: string | null = null;
    if (hasMaster(conf) && !opts.noBackup) {
      log('backing up the master (vibem-master backup)');
      // As the services' user, so the master can still prune its backups directory.
      const b = await execAs(conf, sys, `${conf.bin}/vibem-master`, ['backup'], { capture: true });
      backup = b.stdout.trim().split('\n').pop()?.trim() || null;
      if (b.code !== 0 || !backup) {
        throw new SelfUpdateError(`the master backup failed (exit ${b.code}); --no-backup skips it`);
      }
      log(`backup: ${backup}`);
    }

    // ── Switch and restart ──
    if (restart) {
      const target = await sys.readlink(previousLink);
      if (target && target !== oldTarget && (await sys.exists(`${conf.prefix}/${target}`))) {
        const at = `${work}/previous`;
        await sys.rename(`${conf.prefix}/${target}`, at);
        parked = { target, at };
      }
    }
    // install.sh writes the unit files anew, with its own release's run image: a rollback puts these back (VM-2380).
    const unitTexts = new Map<string, string>();
    for (const u of unitsOf(conf)) {
      const text = await sys.readText(unitFile(conf, u));
      if (text !== null) unitTexts.set(unitFile(conf, u), text);
    }
    log(`installing ${to} (was ${from})`);
    const since = sys.now();
    const args = [
      ...['--prefix', conf.prefix, '--data', conf.data, '--etc', conf.etc, '--bin', conf.bin],
      ...['--systemd-dir', conf.unitdir],
      ...(restart ? [] : ['--no-start']),
    ];
    // The wait for health is ours (--health-timeout): install.sh only restarts the units (VM-2378). An environment
    // variable, not an option: an older bundle's install.sh refuses unknown options and ignores this.
    const inst = await sys.exec(`${dir}/install.sh`, args, { env: { VIBEM_INSTALL_HEALTH_TIMEOUT: '0' } });
    const nowTarget = await sys.readlink(currentLink);
    const switched = nowTarget !== oldTarget;
    if (inst.code !== 0 && !switched) {
      throw new SelfUpdateError(`install.sh of ${to} failed (exit ${inst.code}) before switching; ${from} still runs`);
    }
    if (!restart) {
      if (inst.code !== 0) throw new SelfUpdateError(`install.sh of ${to} failed (exit ${inst.code})`);
      let how = `systemctl restart ${unitsOf(conf).join(' ')}`;
      if (conf.os === 'darwin') {
        const cmds: string[] = [];
        for (const u of unitsOf(conf)) {
          cmds.push(`launchctl kickstart -k ${await launchdDomain(conf, sys, u)}/${launchdLabel(u)}`);
        }
        how = cmds.join('; ');
      }
      log(`${to} installed; restart the services to use it: ${how}`);
      return { status: 'installed', from, to, backup };
    }
    let error = inst.code !== 0 ? `install.sh of ${to} failed (exit ${inst.code})` : null;
    if (!error) {
      log(`waiting for the services to become healthy (up to ${opts.healthTimeoutS ?? DEFAULT_HEALTH_TIMEOUT_S} s)`);
      error = await waitHealthy(conf, sys, since, opts.healthTimeoutS ?? DEFAULT_HEALTH_TIMEOUT_S);
    }
    if (!error) {
      parked = null; // install.sh keeps the current and the previous release only
      log(`updated ${from} → ${to}; ${from} stays as ${conf.prefix}/previous`);
      return { status: 'updated', from, to, backup };
    }

    // ── Rollback ──
    log(`${error}: rolling back to ${from}`);
    const failed = nowTarget;
    await sys.setLink(currentLink, oldTarget);
    if (failed && failed !== oldTarget) await sys.remove(`${conf.prefix}/${failed}`);
    // `previous` goes back to the release before the restored one (VM-669), else away (it named the restored one).
    if (!(await unpark())) {
      if ((await sys.readlink(previousLink)) === oldTarget) await sys.remove(previousLink);
    }
    // The failed release's install.sh rewrote install.conf (its version among it): back to this install's own (VM-668).
    await sys.writeText(opts.confPath, restoredConf(confText, from));
    let unitsChanged = false;
    for (const [file, text] of unitTexts) {
      if ((await sys.readText(file)) === text) continue;
      await sys.writeText(file, text);
      unitsChanged = true;
    }
    if (unitsChanged && conf.os === 'linux') await sys.exec('systemctl', ['daemon-reload']);
    // launchd keeps the definition of a loaded job: it is unloaded here and loaded from the restored plist below.
    if (backup || (unitsChanged && conf.os === 'darwin')) {
      for (const u of unitsOf(conf)) await stopService(conf, sys, u);
    }
    // The new release may have migrated the database, which the old one does not read: the backup from before the
    // update goes back first (VM-1485; `restore --force` keeps the replaced state in <data>/pre-restore-<time>/).
    if (backup) {
      log(`restoring the backup ${backup}`);
      const r = await execAs(conf, sys, `${conf.bin}/vibem-master`, ['restore', backup, '--force']);
      if (r.code !== 0) log(`restoring ${backup} failed (exit ${r.code}): ${from} starts on the data as ${to} left it`);
    }
    const again = sys.now();
    for (const u of unitsOf(conf)) await restartService(conf, sys, u, log);
    const after = await waitHealthy(conf, sys, again, opts.healthTimeoutS ?? DEFAULT_HEALTH_TIMEOUT_S);
    if (after) {
      const hint = backup ? `; the backup from before the update: ${backup} (vibem-master restore)` : '';
      log(`${from} is not healthy after the rollback either: ${after}${hint}`);
      return { status: 'rollback_failed', from, to, backup, error: `${error}; after the rollback: ${after}` };
    }
    log(`rolled back: ${from} runs again`);
    return { status: 'rolled_back', from, to, backup, error };
  } finally {
    await unpark().catch((err: unknown) => log(`cannot restore ${previousLink}: ${(err as Error).message}`));
    await sys.remove(work);
  }

  /** Puts the parked release back and points `previous` at it; false when nothing was parked. */
  async function unpark(): Promise<boolean> {
    if (!parked) return false;
    const { target, at } = parked;
    parked = null;
    // A downgrade to that very version that is now current keeps the new copy.
    if ((await sys.readlink(currentLink)) === target) return false;
    await sys.remove(`${conf.prefix}/${target}`);
    await sys.rename(at, `${conf.prefix}/${target}`);
    await sys.setLink(previousLink, target);
    return true;
  }
}

/** install.conf as it was before the update, its VIBEM_INSTALL_VERSION set to the restored release's VERSION. */
export function restoredConf(before: string, version: string): string {
  if (!VERSION_RE.test(version)) return before;
  const line = `VIBEM_INSTALL_VERSION=${version}`;
  if (/^VIBEM_INSTALL_VERSION=.*$/m.test(before)) return before.replace(/^VIBEM_INSTALL_VERSION=.*$/m, line);
  return `${before}${before === '' || before.endsWith('\n') ? '' : '\n'}${line}\n`;
}

/** Waits until every service of the install is healthy; null when it is, else what is wrong at the deadline. */
async function waitHealthy(conf: InstallConf, sys: SelfUpdateSystem, since: number, timeoutS: number) {
  const deadline = sys.now() + timeoutS * 1000;
  for (;;) {
    const last = (hasMaster(conf) ? await masterHealth(conf, sys) : await nodeHealth(conf, sys, since)) ?? '';
    if (!last) return null;
    if (sys.now() >= deadline) return `not healthy after ${timeoutS} s (${last})`;
    await sys.sleep(HEALTH_POLL_MS);
  }
}

async function masterHealth(conf: InstallConf, sys: SelfUpdateSystem): Promise<string | null> {
  const env = parseEnvFile((await sys.readText(`${conf.etc}/vibemachine.env`)) ?? '');
  const port = env.VIBEM_PORT || '3100';
  const url = `http://127.0.0.1:${port}/api/v1/health`;
  return (await sys.httpOk(url)) ? null : `the master does not answer ${url}`;
}

/** The node agent's health file (task VM-454) from an agent started after `since`, connected to the master. */
async function nodeHealth(conf: InstallConf, sys: SelfUpdateSystem, since: number): Promise<string | null> {
  const env = parseEnvFile((await sys.readText(`${conf.etc}/vibemachine-node.env`)) ?? '');
  const config = env.VIBEM_NODE_CONFIG || `${conf.data}/node/node.json`;
  const path = env.VIBEM_NODE_HEALTH_FILE || `${config.slice(0, config.lastIndexOf('/'))}/node-health.json`;
  const text = await sys.readText(path);
  if (text === null) return `no node health file ${path} yet`;
  let h: { started_at?: string; state?: string; updated_at?: string };
  try {
    h = JSON.parse(text) as typeof h;
  } catch {
    return `bad node health file ${path}`;
  }
  // Whole seconds: the agent's clock and ours may differ by rounding; one second of slack.
  if (!h.started_at || Date.parse(h.started_at) < since - 1000) return 'the node agent has not restarted yet';
  if (h.state !== 'connected') return `the node agent is ${h.state ?? 'unknown'}, not connected to the master`;
  return null;
}

/** The real machine. */
export async function processSystem(): Promise<SelfUpdateSystem> {
  const fs = await import('node:fs/promises');
  const { createReadStream, createWriteStream } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const { spawn } = await import('node:child_process');
  const { pipeline } = await import('node:stream/promises');
  const { Readable } = await import('node:stream');
  const path = await import('node:path');
  const { pinnedRawFetch } = await import('./http.js');
  const fetchFor = (auth?: MasterAuth): typeof fetch => (auth?.ca ? pinnedRawFetch(auth.ca) : fetch);
  const headersOf = (auth?: MasterAuth): Record<string, string> =>
    auth ? { authorization: `Bearer ${auth.token}` } : {};
  const exists = (p: string) =>
    fs.lstat(p).then(
      () => true,
      () => false,
    );
  return {
    readText: (p) => fs.readFile(p, 'utf8').catch(() => null),
    exists,
    readlink: (p) => fs.readlink(p).catch(() => null),
    writeText: async (p, text) => {
      const tmp = path.join(path.dirname(p), `.${path.basename(p)}.${process.pid}.new`);
      await fs.writeFile(tmp, text, { mode: 0o644 });
      await fs.chmod(tmp, 0o644);
      await fs.rename(tmp, p);
    },
    setLink: async (link, target) => {
      const tmp = path.join(path.dirname(link), `.${path.basename(link)}.${process.pid}.new`);
      await fs.rm(tmp, { force: true });
      await fs.symlink(target, tmp);
      await fs.rename(tmp, link);
    },
    remove: (p) => fs.rm(p, { recursive: true, force: true }),
    rename: (from, to) => fs.rename(from, to),
    makeTempDir: async (dir, prefix) => {
      await fs.mkdir(dir, { recursive: true });
      return fs.mkdtemp(path.join(dir, prefix));
    },
    download: async (url, dest, auth) => {
      const res = await fetchFor(auth)(url, { redirect: 'follow', headers: headersOf(auth) });
      if (!res.ok || !res.body) throw new Error(`${url} answered ${res.status}`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest, { mode: 0o600 }));
    },
    fetchText: async (url, auth) => {
      const res = await fetchFor(auth)(url, {
        redirect: 'follow',
        headers: headersOf(auth),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      return res.text();
    },
    httpOk: async (url) => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
        return res.ok;
      } catch {
        return false;
      }
    },
    sha256: async (p) => {
      const h = createHash('sha256');
      await pipeline(createReadStream(p), h);
      return h.digest('hex');
    },
    copy: (from, to) => fs.copyFile(from, to),
    stat: async (p) => {
      const st = await fs.stat(p).catch(() => null);
      return st?.isFile() ? { bytes: st.size, mtimeMs: st.mtimeMs } : null;
    },
    exec: (cmd, args, opts) =>
      new Promise((resolve) => {
        const child = spawn(cmd, args, {
          stdio: ['ignore', opts?.capture ? 'pipe' : 2, 2],
          ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
        });
        let stdout = '';
        child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
        child.on('error', (err) => {
          process.stderr.write(`${cmd}: ${err.message}\n`);
          resolve({ code: 127, stdout });
        });
        child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
      }),
    list: (dir) => fs.readdir(dir),
    isRoot: () => process.getuid?.() === 0,
    systemdUp: async () => {
      if (!(await exists('/run/systemd/system'))) return false;
      const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
      for (const d of dirs) if (await exists(path.join(d, 'systemctl'))) return true;
      return false;
    },
    launchdUp: async () => {
      const dirs = [...(process.env.PATH ?? '').split(':').filter(Boolean), '/bin'];
      for (const d of dirs) if (await exists(path.join(d, 'launchctl'))) return true;
      return false;
    },
    uid: () => process.getuid?.() ?? -1,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
