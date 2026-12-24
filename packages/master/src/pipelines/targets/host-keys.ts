/**
 * Host keys of pipeline SSH endpoints (ssh steps and ssh:// docker steps; VM-848, VM-1203).
 *
 * OpenSSH >= 9.8 penalises a source address for connections that never try to log in (`PerSourcePenalties`, default
 * `noauth:1 min:15`) and drops parallel unauthenticated ones (`MaxStartups`). Every `ssh-keyscan` is such a
 * connection, so the pin avoids them:
 * - **A pin with its public key** (`host_public_key`, recorded with the fingerprint) needs no key exchange at all:
 *   `ssh` trusts that one key in the connection that logs in (`StrictHostKeyChecking=yes`).
 * - **Otherwise one scan per host** (unpinned, or a fingerprint the owner set without the key): one key type per
 *   connection in a fixed order (ed25519, ecdsa, rsa) until a key fits, one scan of a host at a time, the answer
 *   shared by every step of the same run or dry-run (never across them: a later one sees a changed key) and the key
 *   recorded with the pin.
 * - **A connection closed before login** (`kex_exchange_identification`, `Connection closed by …`) is retried with
 *   a backoff longer than the default penalty, and the error names PerSourcePenalties/MaxStartups as the likely cause.
 */
import { lineFingerprint, sshKeyScan, type KeyScan } from '../../git/ssh.js';
import { unstopped } from './shell.js';

/** One pin of a pipeline for host:port: the fingerprint and, when recorded, the key itself. */
export interface HostKeyPin {
  fingerprint: string;
  key: string | null;
}

/** Where a pin is kept: the pipeline's current definition. */
export interface SshHostKeyPins {
  /** What the pipeline's current definition pins for host:port, or null. */
  get(pipelineId: string, host: string, port: number): HostKeyPin | null;
  /**
   * Records a pin on the pipeline: the fingerprint on every step to host:port without one, the public key on those
   * that pin this fingerprint and lack it. Nothing when the pipeline pins another key.
   */
  pin(pipelineId: string, host: string, port: number, fingerprint: string, key: string): void;
}

/** Key types in the order a first-use pin prefers them. */
const KEY_ORDER = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
/** `ssh-keyscan -t` names, in the same order: one connection each. */
export const SCAN_TYPES = ['ed25519', 'ecdsa', 'rsa'] as const;
/** Waits before the 2nd and 3rd try of a connection sshd closed before login (the default penalty is 15 s). */
export const RETRY_DELAYS_MS = [16_000, 32_000];

/** sshd closed the connection before any login: MaxStartups or PerSourcePenalties may refuse the source. */
export const CLOSED_BEFORE_LOGIN =
  /kex_exchange_identification|ssh_exchange_identification|banner exchange|broken pipe|Connection (closed|reset) by (remote host|peer|\S+ port \d+)|maxstartups|penalty/i;
/** The host is not there: no point in another key type or a retry. */
const UNREACHABLE = /connection refused|timed out|no route to host|network is unreachable|not known|could not resolve/i;

export const penaltyHint = (host: string) =>
  `${host} closed the connection before login; sshd's PerSourcePenalties (OpenSSH >= 9.8) or MaxStartups may be ` +
  `refusing the master's address for a while (sshd's log says "penalty" or "Maxstartups")`;

const sameFingerprint = (a: string, b: string) => a.replace(/=+$/, '') === b.replace(/=+$/, '');
const scanType = (keyType: string) =>
  keyType === 'ssh-ed25519' ? 'ed25519' : keyType.startsWith('ecdsa-') ? 'ecdsa' : keyType === 'ssh-rsa' ? 'rsa' : '';

/** The key a pin selects among the offered ones, or why it fails. */
export function chooseHostKey(
  host: string,
  offered: readonly string[],
  pinned: string | null,
): { key: string; fingerprint: string; fresh: boolean } {
  const withFp = offered.map((key) => ({ key, fingerprint: lineFingerprint(key), type: key.split(' ')[0]! }));
  const preferred = [...withFp].sort(
    (a, b) =>
      (KEY_ORDER.indexOf(a.type) + 1 || KEY_ORDER.length + 1) - (KEY_ORDER.indexOf(b.type) + 1 || KEY_ORDER.length + 1),
  )[0];
  if (!preferred) throw new Error(`${host} offered no host key`);
  if (!pinned) return { key: preferred.key, fingerprint: preferred.fingerprint, fresh: true };
  const match = withFp.find((k) => sameFingerprint(k.fingerprint, pinned));
  if (!match) {
    throw new Error(
      `host key of ${host} changed (pinned ${pinned}, got ${preferred.fingerprint}); not connecting. If the host was ` +
        `really reinstalled, check the new key out of band and set host_key on the step`,
    );
  }
  return { key: match.key, fingerprint: match.fingerprint, fresh: false };
}

/**
 * The host offered no key with the pinned fingerprint, but some key types gave no answer (sshd may have dropped those
 * connections): not a proven change. A run fails without connecting; the dry-run shows it as a warning.
 */
export class HostKeyUnchecked extends Error {
  constructor(host: string, pinned: string, types: readonly string[]) {
    super(
      `could not check the host key of ${host}: no answer for key type ${types.join(', ')} (pinned ${pinned}); ` +
        `sshd may have dropped the connection (MaxStartups, PerSourcePenalties) or no longer has that key type`,
    );
  }
}

/** Why a step's own `host_public_key` cannot be used, or undefined. */
export function hostPublicKeyProblem(hostKey: string | null | undefined, publicKey: string | null | undefined) {
  if (!publicKey || !hostKey) return undefined;
  return sameFingerprint(lineFingerprint(publicKey), hostKey)
    ? undefined
    : `host_public_key: its fingerprint is ${lineFingerprint(publicKey)}, not the pinned ${hostKey}`;
}

/** Waits `ms` unless the signal aborts first (then rejects with "aborted"). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    const stop = () => {
      done();
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

export interface HostKeysOptions {
  pins: SshHostKeyPins;
  /** Key exchange only (the default runs `ssh-keyscan`); a fake in unit tests. */
  keyscan?: KeyScan;
  /** Waits before each retry of a connection closed before login (default {@link RETRY_DELAYS_MS}). */
  retryDelaysMs?: readonly number[];
}

export interface HostKeyQuery {
  /** The run (its pins are reused by its later steps); absent for a dry-run. */
  runId?: string;
  pipelineId: string | null;
  host: string;
  port: number;
  /** The step's own pin and key. */
  hostKey?: string | null | undefined;
  hostPublicKey?: string | null | undefined;
  /** Check that the host still offers the pin (the dry-run): one scan of the pinned key's type. */
  verify?: boolean;
  /** The run's abort signal; a dry-run's steps share theirs, so it scopes the dry-run's scans. */
  signal?: AbortSignal;
  log?: (text: string) => void;
}

export interface ResolvedHostKey {
  /** `<type> <base64>`: the one line of known_hosts. */
  key: string;
  fingerprint: string;
  /** Pinned now (first use). */
  fresh: boolean;
  /** Whether it took a key exchange (or reused a recent one). */
  scanned: boolean;
}

export class HostKeys {
  /** Keys a run used: `<run>|<host>|<port>` → key (a run uses its own version of the pipeline). */
  private readonly runKeys = new Map<string, string>();
  /** Scans of one run (by run id) or dry-run (by its signal): `<host>|<port>|<type>` → keys. */
  private readonly scans = new WeakMap<object, Map<string, Promise<string[]>>>();
  private readonly runScopes = new Map<string, object>();
  /** The last scan of a host: scans of one host run one after the other. */
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: HostKeysOptions) {}

  async resolve(q: HostKeyQuery): Promise<ResolvedHostKey> {
    const host = q.host.toLowerCase();
    const runKey = q.runId ? `${q.runId}|${host}|${q.port}` : null;
    const pin = q.pipelineId ? this.opts.pins.get(q.pipelineId, q.host, q.port) : null;
    const runPinned = runKey ? (this.runKeys.get(runKey) ?? null) : null;
    const known = [q.hostPublicKey, pin?.key, runPinned].filter((k): k is string => !!k);
    const pinned = q.hostKey ?? pin?.fingerprint ?? (q.hostPublicKey ? lineFingerprint(q.hostPublicKey) : null) ?? null;
    const fingerprint = pinned ?? (runPinned ? lineFingerprint(runPinned) : null);
    const match = fingerprint ? known.find((k) => sameFingerprint(lineFingerprint(k), fingerprint)) : undefined;

    if (match && !q.verify) {
      if (q.pipelineId && !pin?.key && pinned) this.opts.pins.pin(q.pipelineId, q.host, q.port, pinned, match);
      return { key: match, fingerprint: lineFingerprint(match), fresh: false, scanned: false };
    }
    // One connection per key type, the pinned key's type first, until a key fits.
    const first = match ? scanType(match.split(' ')[0]!) : '';
    const types = [...SCAN_TYPES].sort((a, b) => Number(b === first) - Number(a === first));
    const fits = (keys: string[]) =>
      fingerprint ? keys.some((k) => sameFingerprint(lineFingerprint(k), fingerprint)) : keys.length > 0;
    const { keys: offered, silent } = await this.scan(q.host, q.port, types, fits, q);
    // A key type that gave no answer may be one sshd dropped (MaxStartups, VM-1204): the pin may be that key, so a
    // mismatch is "could not check", never "changed", when the pinned key's type (or, unknown, any type) was silent.
    if (fingerprint && !fits(offered)) {
      const pinnedType = match ? scanType(match.split(' ')[0]!) : null;
      const unanswered = pinnedType ? silent.filter((t) => t === pinnedType) : silent;
      if (unanswered.length) throw new HostKeyUnchecked(q.host, fingerprint, unanswered);
    }
    const chosen = chooseHostKey(q.host, offered, fingerprint);
    if (runKey) this.runKeys.set(runKey, chosen.key);
    if (q.pipelineId) this.opts.pins.pin(q.pipelineId, q.host, q.port, chosen.fingerprint, chosen.key);
    return { ...chosen, fresh: !fingerprint, scanned: true };
  }

  /** Forgets what a run used. */
  forgetRun(runId: string): void {
    for (const key of [...this.runKeys.keys()]) if (key.startsWith(`${runId}|`)) this.runKeys.delete(key);
    this.runScopes.delete(runId);
  }

  /** Where a query's scans are shared: its run, else its dry-run's signal, else nowhere. */
  private scope(q: HostKeyQuery): Map<string, Promise<string[]>> {
    let owner: object = q.signal ?? {};
    if (q.runId) {
      owner = this.runScopes.get(q.runId) ?? {};
      this.runScopes.set(q.runId, owner);
    }
    let scans = this.scans.get(owner);
    if (!scans) this.scans.set(owner, (scans = new Map()));
    return scans;
  }

  private async scan(
    host: string,
    port: number,
    types: readonly string[],
    fits: (keys: string[]) => boolean,
    q: HostKeyQuery,
  ): Promise<{ keys: string[]; silent: string[] }> {
    const found = new Set<string>();
    const silent: string[] = [];
    let lastError: Error | undefined;
    for (const type of types) {
      try {
        const keys = await this.scanOne(host, port, type, q);
        if (!keys.length) silent.push(type);
        for (const key of keys) found.add(key);
      } catch (err) {
        lastError = err as Error;
        if (UNREACHABLE.test(lastError.message) || CLOSED_BEFORE_LOGIN.test(lastError.message)) throw lastError;
      }
      if (fits([...found])) break;
    }
    if (found.size === 0) throw lastError ?? new Error(`ssh-keyscan ${host}:${port} found no host keys`);
    return { keys: [...found].sort(), silent };
  }

  /** One key type of a host, shared within the run or dry-run, one scan of a host at a time, retried when sshd closes early. */
  private scanOne(host: string, port: number, type: string, q: HostKeyQuery): Promise<string[]> {
    const scans = this.scope(q);
    const id = `${host.toLowerCase()}|${port}|${type}`;
    const cached = scans.get(id);
    if (cached) return cached;
    const hostId = `${host.toLowerCase()}|${port}`;
    const before = this.queue.get(hostId) ?? Promise.resolve();
    const keys = before.catch(() => undefined).then(() => this.scanWithRetry(host, port, type, q));
    const settled = keys.then(
      () => undefined,
      () => undefined,
    );
    this.queue.set(hostId, settled);
    void settled.then(() => this.queue.get(hostId) === settled && this.queue.delete(hostId));
    scans.set(id, keys);
    keys.catch(() => scans.get(id) === keys && scans.delete(id));
    return keys;
  }

  private async scanWithRetry(host: string, port: number, type: string, q: HostKeyQuery): Promise<string[]> {
    const delays = this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    const scan = this.opts.keyscan ?? sshKeyScan;
    for (let attempt = 0; ; attempt++) {
      try {
        return await scan(host, port, type);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!CLOSED_BEFORE_LOGIN.test(message)) {
          if (UNREACHABLE.test(message)) throw err;
          return []; // no key of this type
        }
        const delay = delays[attempt];
        if (delay === undefined) throw new Error(`${unstopped(message)}. ${penaltyHint(host)}`, { cause: err });
        q.log?.(`vibem: ${penaltyHint(host)}; key scan again in ${Math.round(delay / 1000)} s\n`);
        await sleep(delay, q.signal);
      }
    }
  }
}
