/**
 * Test devices (task VM-3120, SPEC §4.8): one registry for every real device runs test on, whatever connects it (SSH,
 * ADB over Wi-Fi or USB, a device attached to a node: `test-device-adapters.ts`). One run at a time holds a device
 * (`lock_run_id`) until it ends or gives it back; a lock of an ended run is stale. While the owner uses a device no new
 * run gets it. The credential is a vault secret kept out of every session except that of the holder.
 */
import type {
  DeviceShortage,
  DiscoveredDevice,
  NetworkFinding,
  TestDevice,
  TestDeviceAccess,
  TestDeviceAuthorize,
  TestDeviceConnection,
  TestDeviceCreate,
  TestDeviceFacts,
  TestDevicePatch,
  TestDeviceProposal,
  TestDeviceRequirement,
  TestDeviceUse,
  TestDeviceView,
  Run,
  SecretInput,
} from '@vibem/shared';
import {
  adbSerial,
  attachedDevice,
  connectionAddress,
  CONNECTIONS,
  factsText,
  isDeviceRequirement,
  ownerUses,
  parseDeviceRequirement,
  parseFacts,
  pickTestDevices,
  testDeviceDir,
  testDeviceEnv,
} from '@vibem/shared';
import type { z } from 'zod';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { InlineSecrets } from '../secrets/inline.js';
import type { SecretVault } from '../secrets/vault.js';
import type { DeviceWants } from './devices.js';
import { hostAdb, newAdbKey, type AdbTool } from './adb.js';
import { FoundDevices } from './found-devices.js';
import {
  tcpCheck,
  testDeviceAdapters,
  type PortCheck,
  type TestDeviceAdapter,
  type TestDeviceAdapters,
} from './test-device-adapters.js';

export const TEST_DEVICE_CHECK_MS = 60_000;
export interface TestDeviceServiceOptions {
  repos: Pick<Repositories, 'testDevices' | 'devices' | 'nodes' | 'projects' | 'runs' | 'tasks'>;
  runActive: (runId: string) => boolean;
  vault?: Pick<SecretVault, 'reveal'>;
  inline?: Pick<InlineSecrets, 'resolve' | 'deleteUnused'>;
  events?: EventBus;
  now?: () => number;
  check?: PortCheck;
  adb?: AdbTool;
  log?: (message: string, data: Record<string, unknown>) => void;
}

export class TestDeviceService {
  private readonly now: () => number;
  private readonly misses = new Map<string, number>();
  private readonly adapters: TestDeviceAdapters;
  private readonly found: FoundDevices;
  private readonly tcp: PortCheck;
  /** What announced itself where a device answered (its id → mDNS instance), to know it again under another port. */
  private readonly instances = new Map<string, string>();

  constructor(private readonly opts: TestDeviceServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.found = new FoundDevices(opts.repos, this.now);
    this.tcp = opts.check ?? tcpCheck;
    this.adapters = testDeviceAdapters({
      repos: opts.repos,
      tcp: this.tcp,
      adb: opts.adb ?? hostAdb(),
    });
  }

  private adapter(c: TestDeviceConnection): TestDeviceAdapter {
    return this.adapters[c.type] as TestDeviceAdapter;
  }

  // --- what the owner manages ---

  /** Every device, or those the project's runs may use. */
  list(projectId?: string): TestDeviceView[] {
    return this.opts.repos.testDevices
      .list()
      .filter((d) => projectId === undefined || this.allowed(d, projectId))
      .map((d) => this.view(d));
  }

  /** Devices nodes found that are not registered: for the owner to add. */
  proposals(): TestDeviceProposal[] {
    return this.found.proposals(this.opts.repos.testDevices.list());
  }

  create(body: z.output<typeof TestDeviceCreate>, actor: string): TestDeviceView {
    this.checkConnection(body.connection);
    this.checkName(body.name, body.connection);
    const allowed_projects = this.projectIds(body.allowed_projects);
    // The row first: a pasted credential is stored for the device's id.
    const d = this.opts.repos.testDevices.create({ ...body, credential: null, allowed_projects });
    try {
      const credential = this.credentialName(body.credential, d, actor);
      this.adopt(d);
      if (credential) this.opts.repos.testDevices.update(d.id, { credential });
    } catch (err) {
      this.opts.repos.testDevices.delete(d.id);
      throw err;
    }
    this.publish('test_device.created', d, actor, `test device "${d.name}" added (${this.address(d)})`);
    void this.checkOne(d.id);
    return this.view(this.load(d.id));
  }

  patch(ref: string, body: z.output<typeof TestDevicePatch>, actor: string, ifMatch?: number[]): TestDeviceView {
    const d = checkVersion(this.resolve(ref), ifMatch);
    const connection = body.connection ?? d.connection;
    const moved = JSON.stringify(connection) !== JSON.stringify(d.connection);
    const holder = this.holderOf(d);
    if (moved && holder) throw this.inUse(d, holder);
    if (moved) this.checkConnection(connection, d.id);
    if (moved || body.name !== undefined) this.checkName(body.name ?? d.name, connection, d.id);
    const { credential, allowed_projects, ...rest } = body;
    const projects = allowed_projects && this.projectIds(allowed_projects);
    // Another type takes another kind of credential: the old one is of no use to it.
    const retyped = CONNECTIONS[connection.type].credential !== CONNECTIONS[d.connection.type].credential;
    const wanted = credential === undefined && retyped ? null : credential;
    const secret =
      wanted === undefined
        ? undefined
        : this.credentialName(wanted, { ...d, connection, name: body.name ?? d.name }, actor);
    const next =
      this.opts.repos.testDevices.update(d.id, {
        ...rest,
        ...(projects ? { allowed_projects: projects } : {}),
        ...(secret !== undefined ? { credential: secret } : {}),
      }) ?? d;
    if (d.credential && d.credential !== next.credential) this.opts.inline?.deleteUnused([d.credential], actor);
    this.adopt(next);
    if (moved) {
      // Another address or cable: what was known about the old one says nothing.
      this.misses.delete(d.id);
      this.instances.delete(d.id);
      this.set(d, { online: null, facts: null, facts_at: null });
      void this.checkOne(d.id);
    }
    this.publish('test_device.updated', next, actor, `test device "${next.name}" changed`, {
      fields: Object.keys(body),
    });
    return this.view(this.load(d.id));
  }

  delete(ref: string, actor: string): void {
    const d = this.resolve(ref);
    const holder = this.holderOf(d);
    if (holder) throw this.inUse(d, holder);
    this.opts.repos.testDevices.delete(d.id);
    this.misses.delete(d.id);
    this.instances.delete(d.id);
    this.opts.inline?.deleteUnused(d.credential ? [d.credential] : [], actor);
    this.publish('test_device.deleted', d, actor, `test device "${d.name}" removed`);
  }

  /** "In use by me": a run that holds the device keeps it, no new one gets it. */
  use(ref: string, body: TestDeviceUse, actor: string): TestDeviceView {
    const d = this.resolve(ref);
    if (!body.in_use) {
      if (d.owner_use) this.free(d, actor, `the owner no longer uses test device "${d.name}"`);
      return this.view(this.load(d.id));
    }
    const until = body.until ?? null;
    if (until !== null && Date.parse(until) <= this.now()) throw HttpError.badRequest('until: must be in the future');
    const since = ownerUses(d, this.now()) ? d.owner_use!.since : new Date(this.now()).toISOString();
    const next = this.set(d, { owner_use: { since, until, note: body.note ?? '' } });
    const text = `test device "${d.name}" is in use by the owner${until ? ` until ${until}` : ''}`;
    this.publish('test_device.in_use', next, actor, text, { until });
    return this.view(next);
  }

  // --- what runs hold ---

  /**
   * Locks the test devices among `labels` for the run, all or none, and returns the labels left for the node's
   * devices. 409 with the reason when one cannot be had now.
   */
  acquire(runId: string, wants: DeviceWants, projectId: string, nodeId: string): string[] {
    const { repos, runActive } = this.opts;
    const res = pickTestDevices(repos.testDevices.list(), wants.labels, projectId, runId, runActive, this.now(), {
      match: wants.match,
      nodeDevices: repos.devices.list(nodeId),
      keepHeld: true,
    });
    if (res.short) throw this.unavailable(res.short);
    this.lock(res.picked, runId);
    return res.rest;
  }

  private unavailable({ label, reason, why, run_id }: DeviceShortage): HttpError {
    return new HttpError(409, 'conflict', `device "${label}" is not available: ${why}`, {
      reason,
      device: label,
      ...(run_id ? { run_id } : {}),
    });
  }

  private lock(devices: readonly TestDevice[], runId: string): void {
    for (const d of devices) {
      if (d.lock_run_id === runId) continue;
      this.set(d, { lock_run_id: runId });
      this.publish('test_device.taken', d, `run:${runId}`, `run ${runId} holds test device "${d.name}"`, {
        run_id: runId,
      });
    }
  }

  /**
   * `take` of a running session: a device its task did not ask for, by name or by what it has to be (`os=android,
   * api>=30`, VM-3129: one on the network, or one the run holds already).
   */
  take(ref: string, runId: string): TestDeviceView {
    const run = this.activeRun(runId);
    const { repos, runActive } = this.opts;
    const pick = (labels: string[], match: TestDeviceRequirement[]): TestDeviceView => {
      const all = repos.testDevices.list();
      const more = { match, nodeDevices: [] };
      const res = pickTestDevices(all, labels, run.project_id, runId, runActive, this.now(), more);
      if (res.short) throw this.unavailable(res.short);
      this.lock(res.picked, runId);
      return this.view(this.load(res.picked[0]!.id));
    };
    if (isDeviceRequirement(ref)) {
      let want: TestDeviceRequirement;
      try {
        want = parseDeviceRequirement(ref);
      } catch (err) {
        throw HttpError.badRequest((err as Error).message);
      }
      return pick([], [want]);
    }
    const d = this.visible(ref, run.project_id);
    if (attachedDevice(d) !== null && d.lock_run_id !== runId) {
      throw HttpError.conflict(
        `device "${d.name}" is attached to a node: only a run whose task names it (requirements.devices) gets it`,
        { reason: 'device_attached', device: d.name },
      );
    }
    return pick([d.name], []);
  }

  giveBack(ref: string, runId: string): TestDeviceView {
    const d = this.visible(ref, this.activeRun(runId).project_id);
    if (d.lock_run_id !== runId) throw HttpError.conflict(`this run does not hold device "${d.name}"`);
    if (attachedDevice(d) !== null) {
      throw HttpError.conflict(`device "${d.name}" is attached to this run's container until the run ends`);
    }
    this.unlock(d, runId);
    return this.view(this.load(d.id));
  }

  /** The run ended (or its session sleeps): everything it held is free. */
  release(runId: string): void {
    for (const d of this.held(runId)) this.unlock(d, runId);
  }

  held(runId: string): TestDevice[] {
    return this.opts.repos.testDevices.list().filter((d) => d.lock_run_id === runId);
  }

  /** How the holder connects, with the credential. */
  access(ref: string, runId: string): TestDeviceAccess {
    const d = this.heldBy(ref, runId);
    const secret = d.credential ? this.reveal(d.credential) : null;
    this.publish('test_device.credential', d, `run:${runId}`, `run ${runId} read the connection of "${d.name}"`, {
      run_id: runId,
    });
    const { name, connection, notes } = d;
    return { name, connection, ...this.endpoint(d), secret, notes };
  }

  /** What the holder read from the device. */
  report(ref: string, runId: string, facts: TestDeviceFacts): TestDeviceView {
    return this.view(this.learn(this.heldBy(ref, runId), facts));
  }

  /** Has the device learn VibeMachine's key, so that runs get in without a question on its screen. */
  async authorize(ref: string, body: TestDeviceAuthorize, actor: string): Promise<TestDeviceView> {
    const d = this.resolve(ref);
    const adapter = this.adapter(d.connection);
    if (!adapter.authorize || !d.credential) {
      throw HttpError.badRequest(
        d.connection.type === 'adb_usb'
          ? 'over USB the device asks on its screen when the first run connects: tap "Always allow" then'
          : `a device connected by ${CONNECTIONS[d.connection.type].title} has no key to accept`,
      );
    }
    const out = await adapter.authorize(d.connection, this.reveal(d.credential), body.pairing);
    this.publish('test_device.authorized', d, actor, `test device "${d.name}" accepted the key`);
    const facts = parseFacts(out);
    if (facts) this.learn(this.load(d.id), facts);
    await this.checkOne(d.id);
    return this.view(this.load(d.id));
  }

  /**
   * Session env of a run: `VIBEM_TEST_DEVICES` (`name=<type> <address, adb serial or device node>` lines), one credential
   * per device held, and where adb finds the keys that `vibem test-device take` writes.
   */
  sessionEnv(runId: string): Record<string, string> {
    const held = this.held(runId);
    if (!held.length) return {};
    const env: Record<string, string> = {
      VIBEM_TEST_DEVICES: held
        .map((d) => {
          const { adb_serial, dev_path } = this.endpoint(d);
          return `${d.name}=${d.connection.type} ${adb_serial ?? dev_path ?? this.address(d)}`;
        })
        .join('\n'),
    };
    if (held.some((d) => CONNECTIONS[d.connection.type].adb)) env.ADB_VENDOR_KEYS = testDeviceDir(runId);
    for (const d of held) {
      if (!d.credential) continue;
      try {
        env[testDeviceEnv(d.name)] = this.reveal(d.credential);
      } catch (err) {
        this.opts.log?.('test device credential not delivered', {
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
    return new Set(this.opts.repos.testDevices.list().flatMap((d) => (d.credential ? [d.credential] : [])));
  }

  /** What the run is told about the devices its task asked for (its prompt); empty when none. */
  promptNote(labels: readonly string[], runId: string): string {
    const all = this.opts.repos.testDevices.list();
    const named = pickTestDevices(all, labels, '', null, () => false, 0).picked;
    const picked = all.filter((d) => named.includes(d) || d.lock_run_id === runId);
    if (!picked.length) return '';
    return [
      'Test devices of this run (only this run uses them until it ends):',
      ...picked.map((d) =>
        [
          `- ${d.name}: ${CONNECTIONS[d.connection.type].title}, ${this.address(d)}`,
          factsText(d.facts),
          d.labels.length ? `labels: ${d.labels.join(', ')}` : '',
          d.notes.trim() ? `Owner's notes: ${d.notes.trim().replace(/\s*\n\s*/g, ' ')}` : '',
        ]
          .filter(Boolean)
          .join('. '),
      ),
      '`vibem test-device take <name>` connects and prints the ssh command, adb serial or device node to use; it keeps ' +
        'the credential in a private file: never print it.',
    ].join('\n');
  }

  // --- state ---

  /** A node's heartbeat: what it found, and the attached devices are checked at once. */
  nodeReported(nodeId: string, devices: readonly DiscoveredDevice[], network: readonly NetworkFinding[]): void {
    this.found.note(nodeId, devices, network);
    for (const d of this.opts.repos.testDevices.list()) if (attachedDevice(d) !== null) void this.checkOne(d.id);
  }

  /** The minute's round: every device checked, "in use" marks past their time ended. */
  async tick(): Promise<void> {
    for (const d of this.opts.repos.testDevices.list()) {
      if (d.owner_use && !ownerUses(d, this.now())) {
        this.free(d, 'system', `the owner's time on test device "${d.name}" is over`);
      }
    }
    await Promise.all(this.opts.repos.testDevices.list().map((d) => this.checkOne(d.id)));
  }

  async checkOne(id: string): Promise<void> {
    const before = this.opts.repos.testDevices.get(id);
    if (!before) return;
    const adapter = this.adapter(before.connection);
    const answers = await adapter.check(before.connection).catch(() => false);
    const port = answers ? null : await this.newPort(before);
    const ok = answers || port !== null;
    let d = this.opts.repos.testDevices.get(id);
    // Removed or moved to another address meanwhile: this answer is about the old one.
    if (!d || JSON.stringify(d.connection) !== JSON.stringify(before.connection)) return;
    if (port !== null && d.connection.type === 'adb_wifi') {
      d = this.opts.repos.testDevices.update(id, { connection: { ...d.connection, port } }) ?? d;
      this.publish('test_device.updated', d, 'system', `test device "${d.name}" has a new port: ${port}`, {
        fields: ['connection'],
      });
    }
    if (ok) {
      this.misses.delete(id);
      this.recognize(d);
      const next = this.set(d, { online: true, last_seen_at: new Date(this.now()).toISOString() });
      if (d.online !== true) {
        this.publish('test_device.online', next, 'system', `test device "${d.name}" is online`);
      }
      return;
    }
    const misses = (this.misses.get(id) ?? 0) + 1;
    this.misses.set(id, misses);
    if (d.online === false || (d.online === true && misses < adapter.misses)) return;
    const next = this.set(d, { online: false });
    this.publish('test_device.offline', next, 'system', `test device "${d.name}" does not answer`);
  }

  /**
   * Android picks another port when wireless debugging is switched on again, and announces it. It is followed when it
   * is the only one at the address, answers, and was not announced by another device before. The address is never
   * followed: anybody on the network can announce anything.
   */
  private async newPort(d: TestDevice): Promise<number | null> {
    const c = d.connection;
    if (c.type !== 'adb_wifi') return null;
    const [f, ...others] = this.found.adbAt(c.host);
    if (!f || others.length || f.port === c.port) return null;
    if ((this.instances.get(d.id) ?? f.instance) !== f.instance) return null;
    const taken = this.opts.repos.testDevices
      .list()
      .some((x) => x.id !== d.id && x.connection.type === c.type && x.connection.host === c.host);
    if (taken) return null;
    return (await this.tcp(c.host, f.port).catch(() => false)) ? f.port : null;
  }

  private recognize({ id, connection: c }: TestDevice): void {
    if (c.type !== 'adb_wifi') return;
    const f = this.found.adbAt(c.host).find((x) => x.port === c.port);
    if (f) this.instances.set(id, f.instance);
  }

  // --- helpers ---

  private address(d: TestDevice): string {
    return connectionAddress(d.connection, this.nodeOf(d)?.name);
  }

  /** The node device behind an attached one. */
  private nodeDevice(d: TestDevice) {
    const id = attachedDevice(d);
    return id === null ? undefined : this.opts.repos.devices.get(id);
  }

  private nodeOf(d: TestDevice) {
    const device = this.nodeDevice(d);
    return device && this.opts.repos.nodes.get(device.node_id);
  }

  private endpoint(d: TestDevice): Pick<TestDeviceAccess, 'adb_serial' | 'dev_path'> {
    const device = this.nodeDevice(d);
    return { adb_serial: adbSerial(d.connection, device?.match.serial), dev_path: device?.dev_path ?? null };
  }

  private learn(d: TestDevice, facts: TestDeviceFacts): TestDevice {
    return this.set(d, { facts, facts_at: new Date(this.now()).toISOString() });
  }

  private inUse(d: TestDevice, run_id: string): HttpError {
    const message = `device "${d.name}" is in use by run ${run_id}: stop the run first`;
    return HttpError.conflict(message, { reason: 'device_locked', run_id });
  }

  private heldBy(ref: string, runId: string): TestDevice {
    const d = this.visible(ref, this.activeRun(runId).project_id);
    if (d.lock_run_id !== runId) {
      throw new HttpError(403, 'forbidden', `only the run holding device "${d.name}" gets its credential`, {
        reason: 'device_not_held',
      });
    }
    return d;
  }

  private checkConnection(c: TestDeviceConnection, self?: string): void {
    this.adapter(c).validate?.(c);
    if (!('device_id' in c)) return;
    const other = this.opts.repos.testDevices.list().find((d) => d.id !== self && attachedDevice(d) === c.device_id);
    if (other) throw HttpError.conflict(`this is the test device "${other.name}" already`, { reason: 'exists' });
    const holder = this.opts.repos.devices.get(c.device_id)?.lock_run_id;
    if (holder && this.opts.runActive(holder)) {
      throw HttpError.conflict(`the device is in use by run ${holder}: add it when the run has ended`, {
        reason: 'device_locked',
        run_id: holder,
      });
    }
  }

  /** An attached device carries the test device's name as its label, so a task finds it by one name only. */
  private adopt(d: TestDevice): void {
    const device = this.nodeDevice(d);
    if (!device || (device.label === d.name && device.expose && device.exclusive)) return;
    this.opts.repos.devices.update(device.id, { label: d.name, expose: true, exclusive: true });
  }

  private set(d: TestDevice, patch: Parameters<Repositories['testDevices']['setState']>[1]): TestDevice {
    return this.opts.repos.testDevices.setState(d.id, patch) ?? d;
  }

  private unlock(d: TestDevice, runId: string): void {
    this.set(d, { lock_run_id: null });
    this.publish('test_device.released', d, `run:${runId}`, `run ${runId} gave back test device "${d.name}"`, {
      run_id: runId,
    });
  }

  private free(d: TestDevice, actor: string, summary: string): void {
    this.publish('test_device.free', this.set(d, { owner_use: null }), actor, summary);
  }

  private reveal(name: string): string {
    if (!this.opts.vault) throw new HttpError(503, 'unavailable', 'this master has no secrets vault');
    return this.opts.vault.reveal(name);
  }

  private holderOf(d: TestDevice): string | null {
    return d.lock_run_id && this.opts.runActive(d.lock_run_id) ? d.lock_run_id : null;
  }

  private view(d: TestDevice): TestDeviceView {
    const holder = this.holderOf(d);
    const run = holder ? (this.opts.repos.runs.get(holder) as Run | undefined) : undefined;
    const task = run?.task_ids[0] ? this.opts.repos.tasks.get(run.task_ids[0]) : undefined;
    const node = this.nodeOf(d);
    return {
      ...d,
      node: node ? { id: node.id, name: node.name } : null,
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

  private allowed(d: TestDevice, projectId: string): boolean {
    return d.all_projects || d.allowed_projects.includes(projectId);
  }

  private load(id: string): TestDevice {
    const d = this.opts.repos.testDevices.get(id);
    if (!d) throw HttpError.notFound('test device not found');
    return d;
  }

  private resolve(ref: string): TestDevice {
    const want = ref.trim().toLowerCase();
    const d =
      this.opts.repos.testDevices.get(ref) ??
      this.opts.repos.testDevices.list().find((x) => x.name.toLowerCase() === want);
    if (!d) throw HttpError.notFound(`test device not found: ${ref.slice(0, 100)}`);
    return d;
  }

  /** A device as a run may name it: one of another project's does not exist for it. */
  private visible(ref: string, projectId: string): TestDevice {
    const d = this.resolve(ref);
    if (!this.allowed(d, projectId)) throw HttpError.notFound(`test device not found: ${ref.slice(0, 100)}`);
    return d;
  }

  private activeRun(runId: string): Run {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run || !this.opts.runActive(runId)) throw HttpError.conflict(`run ${runId} is not active`);
    return run;
  }

  /** One name, one device: no other test device (nor its session variable) and no node device has it. */
  private checkName(name: string, connection: TestDeviceConnection, self?: string): void {
    const env = testDeviceEnv(name);
    const taken = this.opts.repos.testDevices.list().find((d) => d.id !== self && testDeviceEnv(d.name) === env);
    const label = name.trim().toLowerCase();
    const onNode = this.opts.repos.nodes
      .list()
      .find((n) =>
        this.opts.repos.devices
          .list(n.id)
          .some((d) => d.id !== attachedDevice({ connection }) && d.label.trim().toLowerCase() === label),
      );
    if (taken || onNode) {
      const what = taken ? `test device "${taken.name}"` : `a device of node ${onNode!.name}`;
      throw HttpError.conflict(`the name "${name}" is taken by ${what}`, { reason: 'exists', field: 'name' });
    }
  }

  private credentialName(input: SecretInput | null, d: TestDevice, actor: string): string | null {
    const kind = CONNECTIONS[d.connection.type].credential;
    if (kind === null && input !== null) {
      throw HttpError.badRequest('credential: a device attached to a node has none', { field: 'credential' });
    }
    // One key for the device's life: it has to accept each key once, on its screen or by pairing.
    const value = input ?? (kind === 'adb_key' ? { value: newAdbKey() } : null);
    if (value === null) return null;
    if (!this.opts.inline) throw new HttpError(503, 'unavailable', 'this master has no secrets vault');
    return this.opts.inline.resolve(value, {
      kind: 'test_device',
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
    d: TestDevice,
    actor: string,
    summary: string,
    data: Record<string, string | string[] | null> = {},
  ): void {
    this.opts.events?.publish({ type, actor, summary, data: { test_device_id: d.id, name: d.name, ...data } });
  }
}
