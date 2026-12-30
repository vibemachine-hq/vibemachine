/**
 * Network test devices (task VM-3120, SPEC §4.8): devices runs reach over SSH, registered by the owner beside the
 * node devices. One run at a time holds one (`lock_run_id`) until it ends or gives it back; a lock of an ended run is
 * stale. While the owner uses a device no new run gets it. The credential is a vault secret kept out of every session
 * except that of the holder. The master checks each device's port and knows it online or offline.
 */
import { connect } from 'node:net';
import type {
  NetworkDevice,
  NetworkDeviceCreate,
  NetworkDeviceCredential,
  NetworkDevicePatch,
  NetworkDeviceUse,
  NetworkDeviceView,
  Run,
  SecretInput,
} from '@vibem/shared';
import { networkDeviceEnv, ownerUses, pickNetworkDevices } from '@vibem/shared';
import type { z } from 'zod';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { InlineSecrets } from '../secrets/inline.js';
import type { SecretVault } from '../secrets/vault.js';

export const NETWORK_DEVICE_CHECK_MS = 60_000;
const CONNECT_TIMEOUT_MS = 5_000;
/** One missed check is no news: devices on Wi-Fi drop a connection now and then. */
const OFFLINE_AFTER_MISSES = 2;

/** Whether something accepts TCP connections at `host:port`. */
export type PortCheck = (host: string, port: number) => Promise<boolean>;

export const tcpCheck: PortCheck = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

export interface NetworkDeviceServiceOptions {
  repos: Pick<Repositories, 'networkDevices' | 'devices' | 'nodes' | 'projects' | 'runs' | 'tasks'>;
  runActive: (runId: string) => boolean;
  vault?: Pick<SecretVault, 'reveal'>;
  inline?: Pick<InlineSecrets, 'resolve' | 'deleteUnused'>;
  events?: EventBus;
  now?: () => number;
  check?: PortCheck;
  log?: (message: string, data: Record<string, unknown>) => void;
}

export class NetworkDeviceService {
  private readonly now: () => number;
  private readonly misses = new Map<string, number>();

  constructor(private readonly opts: NetworkDeviceServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  // --- what the owner manages ---

  /** Every device, or those the project's runs may use. */
  list(projectId?: string): NetworkDeviceView[] {
    return this.opts.repos.networkDevices
      .list()
      .filter((d) => projectId === undefined || this.allowed(d, projectId))
      .map((d) => this.view(d));
  }

  create(body: z.output<typeof NetworkDeviceCreate>, actor: string): NetworkDeviceView {
    this.checkName(body.name);
    const allowed_projects = this.projectIds(body.allowed_projects);
    // The row first: a pasted credential is stored for the device's id.
    const d = this.opts.repos.networkDevices.create({ ...body, credential: null, allowed_projects });
    try {
      const credential = this.credentialName(body.credential, d, actor);
      if (credential) this.opts.repos.networkDevices.update(d.id, { credential });
    } catch (err) {
      this.opts.repos.networkDevices.delete(d.id);
      throw err;
    }
    this.publish('network_device.created', d, actor, `network device "${d.name}" added (${d.host}:${d.port})`);
    void this.checkOne(d.id);
    return this.view(this.load(d.id));
  }

  patch(ref: string, body: NetworkDevicePatch, actor: string, ifMatch?: number[]): NetworkDeviceView {
    const d = checkVersion(this.resolve(ref), ifMatch);
    if (body.name !== undefined) this.checkName(body.name, d.id);
    const { credential, allowed_projects, ...rest } = body;
    const projects = allowed_projects && this.projectIds(allowed_projects);
    const secret = credential === undefined ? undefined : this.credentialName(credential, d, actor);
    const next =
      this.opts.repos.networkDevices.update(d.id, {
        ...rest,
        ...(projects ? { allowed_projects: projects } : {}),
        ...(secret !== undefined ? { credential: secret } : {}),
      }) ?? d;
    if (d.credential && d.credential !== next.credential) this.opts.inline?.deleteUnused([d.credential], actor);
    if (next.host !== d.host || next.port !== d.port) {
      // Another address: what was known about the old one says nothing.
      this.misses.delete(d.id);
      this.opts.repos.networkDevices.setState(d.id, { online: null });
      void this.checkOne(d.id);
    }
    this.publish('network_device.updated', next, actor, `network device "${next.name}" changed`, {
      fields: Object.keys(body),
    });
    return this.view(this.load(d.id));
  }

  delete(ref: string, actor: string): void {
    const d = this.resolve(ref);
    const holder = this.holderOf(d);
    if (holder) {
      throw HttpError.conflict(`device "${d.name}" is in use by run ${holder}: stop the run first`, {
        reason: 'device_locked',
        run_id: holder,
      });
    }
    this.opts.repos.networkDevices.delete(d.id);
    this.misses.delete(d.id);
    this.opts.inline?.deleteUnused(d.credential ? [d.credential] : [], actor);
    this.publish('network_device.deleted', d, actor, `network device "${d.name}" removed`);
  }

  /** "In use by me": a run that holds the device keeps it, no new one gets it. */
  use(ref: string, body: NetworkDeviceUse, actor: string): NetworkDeviceView {
    const d = this.resolve(ref);
    if (!body.in_use) {
      if (d.owner_use) this.free(d, actor, `the owner no longer uses network device "${d.name}"`);
      return this.view(this.load(d.id));
    }
    const until = body.until ?? null;
    if (until !== null && Date.parse(until) <= this.now()) throw HttpError.badRequest('until: must be in the future');
    const since = ownerUses(d, this.now()) ? d.owner_use!.since : new Date(this.now()).toISOString();
    const next = this.set(d, { owner_use: { since, until, note: body.note ?? '' } });
    const text = `network device "${d.name}" is in use by the owner${until ? ` until ${until}` : ''}`;
    this.publish('network_device.in_use', next, actor, text, { until });
    return this.view(next);
  }

  // --- what runs hold ---

  /**
   * Locks the network devices among `labels` for the run, all or none, and returns the labels left for the node's
   * devices. 409 with the reason when one cannot be had now.
   */
  acquire(runId: string, labels: readonly string[], projectId: string): string[] {
    const { repos, runActive } = this.opts;
    const res = pickNetworkDevices(repos.networkDevices.list(), labels, projectId, runId, runActive, this.now());
    if (res.short) {
      const { label, reason, why, run_id } = res.short;
      throw new HttpError(409, 'conflict', `device "${label}" is not available: ${why}`, {
        reason,
        device: label,
        ...(run_id ? { run_id } : {}),
      });
    }
    for (const d of res.picked) {
      if (d.lock_run_id === runId) continue;
      this.set(d, { lock_run_id: runId });
      this.publish('network_device.taken', d, `run:${runId}`, `run ${runId} holds network device "${d.name}"`, {
        run_id: runId,
      });
    }
    return res.rest;
  }

  /** `take` of a running session: a device its task did not name. */
  take(ref: string, runId: string): NetworkDeviceView {
    const run = this.activeRun(runId);
    const d = this.visible(ref, run.project_id);
    this.acquire(runId, [d.name], run.project_id);
    return this.view(this.load(d.id));
  }

  giveBack(ref: string, runId: string): NetworkDeviceView {
    const d = this.visible(ref, this.activeRun(runId).project_id);
    if (d.lock_run_id !== runId) throw HttpError.conflict(`this run does not hold device "${d.name}"`);
    this.unlock(d, runId);
    return this.view(this.load(d.id));
  }

  /** The run ended (or its session sleeps): everything it held is free. */
  release(runId: string): void {
    for (const d of this.held(runId)) this.unlock(d, runId);
  }

  held(runId: string): NetworkDevice[] {
    return this.opts.repos.networkDevices.list().filter((d) => d.lock_run_id === runId);
  }

  credential(ref: string, runId: string): NetworkDeviceCredential {
    const d = this.visible(ref, this.activeRun(runId).project_id);
    if (d.lock_run_id !== runId) {
      throw new HttpError(403, 'forbidden', `only the run holding device "${d.name}" gets its credential`, {
        reason: 'device_not_held',
      });
    }
    const secret = d.credential ? this.reveal(d.credential) : null;
    this.publish('network_device.credential', d, `run:${runId}`, `run ${runId} read the credential of "${d.name}"`, {
      run_id: runId,
    });
    return { host: d.host, port: d.port, username: d.username, secret };
  }

  /** Session env of a run: `VIBEM_NETWORK_DEVICES` (`name=user@host:port` lines) and one credential per device held. */
  sessionEnv(runId: string): Record<string, string> {
    const held = this.held(runId);
    if (!held.length) return {};
    const env: Record<string, string> = {
      VIBEM_NETWORK_DEVICES: held
        .map((d) => `${d.name}=${d.username ? `${d.username}@` : ''}${d.host}:${d.port}`)
        .join('\n'),
    };
    for (const d of held) {
      if (!d.credential) continue;
      try {
        env[networkDeviceEnv(d.name)] = this.reveal(d.credential);
      } catch (err) {
        this.opts.log?.('network device credential not delivered', {
          run_id: runId,
          device: d.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return env;
  }

  /** Vault secrets that are device credentials: sessions never get them as project secrets. */
  credentialNames(): Set<string> {
    return new Set(this.opts.repos.networkDevices.list().flatMap((d) => (d.credential ? [d.credential] : [])));
  }

  /** What the run is told about the devices its task named (its prompt); empty when none. */
  promptNote(labels: readonly string[]): string {
    const { picked } = pickNetworkDevices(this.opts.repos.networkDevices.list(), labels, '', null, () => false, 0);
    if (!picked.length) return '';
    return [
      'Network test devices of this run (only this run uses them until it ends):',
      ...picked.map(
        (d) =>
          `- ${d.name}: ${d.username ? `${d.username}@` : ''}${d.host} port ${d.port}` +
          (d.notes.trim() ? `. Owner's notes: ${d.notes.trim().replace(/\s*\n\s*/g, ' ')}` : ''),
      ),
      '`vibem netdev take <name>` prints the ssh details and writes the credential to a private file; never print it.',
    ].join('\n');
  }

  // --- state ---

  /** The minute's round: every port checked, "in use" marks past their time ended. */
  async tick(): Promise<void> {
    for (const d of this.opts.repos.networkDevices.list()) {
      if (d.owner_use && !ownerUses(d, this.now())) {
        this.free(d, 'system', `the owner's time on network device "${d.name}" is over`);
      }
    }
    await Promise.all(this.opts.repos.networkDevices.list().map((d) => this.checkOne(d.id)));
  }

  async checkOne(id: string): Promise<void> {
    const before = this.opts.repos.networkDevices.get(id);
    if (!before) return;
    const ok = await (this.opts.check ?? tcpCheck)(before.host, before.port).catch(() => false);
    const d = this.opts.repos.networkDevices.get(id);
    // Removed or moved to another address meanwhile: this answer is about the old one.
    if (!d || d.host !== before.host || d.port !== before.port) return;
    if (ok) {
      this.misses.delete(id);
      const next = this.set(d, { online: true, last_seen_at: new Date(this.now()).toISOString() });
      if (d.online !== true) {
        this.publish('network_device.online', next, 'system', `network device "${d.name}" is online`);
      }
      return;
    }
    const misses = (this.misses.get(id) ?? 0) + 1;
    this.misses.set(id, misses);
    if (d.online === false || (d.online === true && misses < OFFLINE_AFTER_MISSES)) return;
    const next = this.set(d, { online: false });
    this.publish('network_device.offline', next, 'system', `network device "${d.name}" does not answer`);
  }

  // --- helpers ---

  private set(d: NetworkDevice, patch: Parameters<Repositories['networkDevices']['setState']>[1]): NetworkDevice {
    return this.opts.repos.networkDevices.setState(d.id, patch) ?? d;
  }

  private unlock(d: NetworkDevice, runId: string): void {
    this.set(d, { lock_run_id: null });
    this.publish('network_device.released', d, `run:${runId}`, `run ${runId} gave back network device "${d.name}"`, {
      run_id: runId,
    });
  }

  private free(d: NetworkDevice, actor: string, summary: string): void {
    this.publish('network_device.free', this.set(d, { owner_use: null }), actor, summary);
  }

  private reveal(name: string): string {
    if (!this.opts.vault) throw new HttpError(503, 'unavailable', 'this master has no secrets vault');
    return this.opts.vault.reveal(name);
  }

  private holderOf(d: NetworkDevice): string | null {
    return d.lock_run_id && this.opts.runActive(d.lock_run_id) ? d.lock_run_id : null;
  }

  private view(d: NetworkDevice): NetworkDeviceView {
    const holder = this.holderOf(d);
    const run = holder ? (this.opts.repos.runs.get(holder) as Run | undefined) : undefined;
    const task = run?.task_ids[0] ? this.opts.repos.tasks.get(run.task_ids[0]) : undefined;
    return {
      ...d,
      lock_run_id: holder,
      owner_use: ownerUses(d, this.now()) ? d.owner_use : null,
      holder: run
        ? {
            run_id: run.id,
            project_id: run.project_id,
            project: this.opts.repos.projects.get(run.project_id)?.slug ?? null,
            task_key: task?.key ?? null,
          }
        : null,
    };
  }

  private allowed(d: NetworkDevice, projectId: string): boolean {
    return d.all_projects || d.allowed_projects.includes(projectId);
  }

  private load(id: string): NetworkDevice {
    const d = this.opts.repos.networkDevices.get(id);
    if (!d) throw HttpError.notFound('network device not found');
    return d;
  }

  private resolve(ref: string): NetworkDevice {
    const want = ref.trim().toLowerCase();
    const d =
      this.opts.repos.networkDevices.get(ref) ??
      this.opts.repos.networkDevices.list().find((x) => x.name.toLowerCase() === want);
    if (!d) throw HttpError.notFound(`network device not found: ${ref.slice(0, 100)}`);
    return d;
  }

  /** A device as a run may name it: one of another project's does not exist for it. */
  private visible(ref: string, projectId: string): NetworkDevice {
    const d = this.resolve(ref);
    if (!this.allowed(d, projectId)) throw HttpError.notFound(`network device not found: ${ref.slice(0, 100)}`);
    return d;
  }

  private activeRun(runId: string): Run {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run || !this.opts.runActive(runId)) throw HttpError.conflict(`run ${runId} is not active`);
    return run;
  }

  /** One name, one device: no other network device (nor its session variable) and no node device has it. */
  private checkName(name: string, self?: string): void {
    const env = networkDeviceEnv(name);
    const taken = this.opts.repos.networkDevices.list().find((d) => d.id !== self && networkDeviceEnv(d.name) === env);
    const label = name.trim().toLowerCase();
    const onNode = this.opts.repos.nodes
      .list()
      .find((n) => this.opts.repos.devices.list(n.id).some((d) => d.label.trim().toLowerCase() === label));
    if (taken || onNode) {
      const what = taken ? `network device "${taken.name}"` : `a device of node ${onNode!.name}`;
      throw HttpError.conflict(`the name "${name}" is taken by ${what}`, { reason: 'exists', field: 'name' });
    }
  }

  private credentialName(input: SecretInput | null, d: NetworkDevice, actor: string): string | null {
    if (input === null) return null;
    if (!this.opts.inline) throw new HttpError(503, 'unavailable', 'this master has no secrets vault');
    return this.opts.inline.resolve(input, {
      kind: 'network_device',
      id: d.id,
      suggest: `DEVICE_${d.name}`,
      current: d.credential,
      actor,
    });
  }

  /** Project refs (id or slug) → ids; 404 for an unknown one. */
  private projectIds(refs: readonly string[]): string[] {
    const ids = refs.map((ref) => {
      const p = this.opts.repos.projects.resolve(ref);
      if (!p || p.internal) throw HttpError.notFound(`project not found: ${ref.slice(0, 64)}`);
      return p.id;
    });
    return [...new Set(ids)];
  }

  private publish(
    type: string,
    d: NetworkDevice,
    actor: string,
    summary: string,
    data: Record<string, string | string[] | null> = {},
  ): void {
    this.opts.events?.publish({ type, actor, summary, data: { network_device_id: d.id, name: d.name, ...data } });
  }
}
