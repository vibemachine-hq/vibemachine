// Outages of outside services (task VM-3123): a git server that takes connections and gives no answer holds only the
// projects on it; a run being set up stops without costing an attempt, a stall or a setup hold; one card, resolved on
// recovery, after which the scheduler goes on. Registries and package sources are judged when a setup error names one.
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import {
  ExtensionRegistry,
  integrationHealthKey,
  Redactor,
  type InboxCreate,
  type Project,
  type Run,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { freeTestPort } from '../../test/ports.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import type { HttpError } from '../errors.js';
import { EventBus } from '../events/index.js';
import { InboxService } from '../inbox/service.js';
import { IntegrationService } from '../integrations/service.js';
import { NodeRunDispatcher } from '../runs/dispatch.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { SetupHoldMonitor } from '../runs/setup-hold.js';
import { StallMonitor } from '../runs/stall.js';
import { Scheduler } from '../scheduler/service.js';
import { TaskService } from '../tasks/service.js';
import { probeService } from './probe.js';
import { PROBE_DOWN_EVERY_MS, PROBE_EVERY_MS, SERVICE_OUTAGE_KEY, ServiceOutages } from './service-outages.js';

const T0 = Date.parse('2026-12-29T21:00:00.000Z');
const NO_USER =
  "clone failed (workspace): fatal: could not read Username for 'http://master': terminal prompts disabled";
const STALL = 'clone failed (workspace): git clone stalled: no progress for 120 s';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});
/** A server that accepts connections; `answer` null = and says nothing. */
async function tcp(onSocket: (s: Socket) => void = () => undefined): Promise<number> {
  const open = new Set<Socket>();
  const server: Server = createServer((s) => {
    open.add(s);
    s.on('error', () => undefined);
    onSocket(s);
  });
  const port = await freeTestPort();
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  closers.push(
    () =>
      new Promise<void>((r) => {
        for (const s of open) s.destroy();
        server.close(() => r());
      }),
  );
  return port;
}

describe('probeService', () => {
  const probe = probeService(150);

  it('down: a server that accepts and stays silent (http and ssh), a refused connection, a gateway error', async () => {
    const silent = await tcp();
    expect((await probe(`http://127.0.0.1:${silent}/o/r.git/info/refs`)).error).toMatch(/^no answer within/);
    expect((await probe(`ssh://127.0.0.1:${silent}`)).error).toMatch(/^no answer within/);
    const free = await freeTestPort();
    expect((await probe(`http://127.0.0.1:${free}/`)).error).toBe('connection refused');
    const gateway = await tcp((s) => s.once('data', () => s.end('HTTP/1.1 503 Busy\r\ncontent-length: 0\r\n\r\n')));
    expect((await probe(`http://127.0.0.1:${gateway}/`)).error).toBe('HTTP 503');
  });

  it('up: any other answer, a login challenge too; an ssh banner', async () => {
    const http = await tcp((s) => s.once('data', () => s.end('HTTP/1.1 401 No\r\ncontent-length: 0\r\n\r\n')));
    expect(await probe(`http://127.0.0.1:${http}/o/r.git/info/refs`)).toEqual({ error: null });
    const ssh = await tcp((s) => s.write('SSH-2.0-test\r\n'));
    expect(await probe(`ssh://127.0.0.1:${ssh}`)).toEqual({ error: null });
  });
});

describe('ServiceOutages', () => {
  let mdb: MasterDatabase;
  let clock: number;
  let events: EventBus;
  let inbox: InboxService;
  let down: Set<string>;
  let probed: string[];
  let outages: ServiceOutages;
  let runs: RunService;
  let dispatcher: NodeRunDispatcher;
  let scheduler: Scheduler;
  let nodeId: string;
  let sent: string[];

  const now = () => clock;
  const newOutages = (probe = fakeProbe) =>
    new ServiceOutages({ repos: mdb.repos, events, probe, ownOrigin: 'http://master.example.com:3100', now });
  /** Down while `down` has the URL's host. */
  const fakeProbe = (url: string) => {
    probed.push(url);
    return Promise.resolve({ error: down.has(new URL(url).hostname) ? 'no answer within 15 s' : null });
  };

  beforeEach(() => {
    clock = T0;
    mdb = memoryDb(T0);
    events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction, now });
    const tasks = new TaskService({ db: mdb, events });
    inbox = new InboxService({ db: mdb, tasks, events });
    down = new Set();
    probed = [];
    sent = [];
    const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    mdb.repos.nodes.update(node.id, { status: 'ready', capacity: { ...node.capacity, max_runs: 9 } } as never);
    nodeId = node.id;
    mdb.repos.config.put({ cluster: { max_parallel_runs: 9 } } as never);
    outages = newOutages();
    build();
  });
  afterEach(() => mdb.close());

  /** The run services as app.ts wires them. */
  function build() {
    const createItem = (input: InboxCreate) => inbox.create(input, null, { kind: 'controller', actor: 'system' });
    const setupHold = new SetupHoldMonitor({ repos: mdb.repos, events, createItem });
    const stall = new StallMonitor({ repos: mdb.repos, events, createItem, now });
    const choose = (p: Project, config: never) =>
      selectMode({ repos: mdb.repos, tasks: new TaskService({ db: mdb }) }, p.id, config, null, clock);
    runs = new RunService({
      db: mdb,
      repos: mdb.repos,
      events,
      now,
      outages,
      connectedNodes: () => mdb.repos.nodes.list(),
      selectMode: choose as never,
      afterEnd: (run) => {
        stall.recordProgress(run);
        if (!setupHold.check(run).held) stall.check(run);
      },
    });
    dispatcher = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node: string, run: Run) => (sent.push(run.id), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens: new TokenService({ repos: mdb.repos }),
      events,
      redactor: new Redactor(),
      now,
    } as never);
    runs.setDispatcher(dispatcher);
    scheduler = new Scheduler({
      repos: mdb.repos,
      runs,
      selectMode: choose as never,
      now,
      serviceHold: (p) => outages.hold(p),
      setupHold: (p) => setupHold.heldBy(p)?.reason ?? null,
      cooldownUntil: (p) => stall.cooldownUntil(p),
    });
  }
  const project = (slug: string, remote: string) => {
    const p = mdb.repos.projects.create({ slug, name: slug } as never) as Project;
    mdb.repos.repos.create({ project_id: p.id, name: 'workspace', role: 'workspace', remote } as never);
    const task = mdb.repos.tasks.create({ project_id: p.id, title: `work of ${slug}` } as never);
    return { p, task };
  };
  const gitea = (url: string) =>
    mdb.repos.integrations.create({
      name: 'home',
      provider: 'gitea',
      kinds: ['git'],
      url,
      auth: { method: 'none', username: null, secret: null, extra: {} },
      settings: {},
      capabilities: [],
      allowed_projects: [],
      enabled: true,
      mcp: { enabled: false },
      health: { state: 'ok', failures: 0 },
      source: 'owner',
      migrated_table: null,
      migrated_key: null,
    } as never);
  const cards = () =>
    mdb.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key?.startsWith(SERVICE_OUTAGE_KEY));
  const wait = (id: string) => mdb.repos.tasks.get(id)!.run_wait?.reason ?? null;
  /** A run of the project in its clone, holding the task. */
  async function cloning(p: Project, taskId: string): Promise<Run> {
    mdb.repos.tasks.update(taskId, { status: 'in_progress' } as never);
    const run = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: nodeId,
      task_ids: [taskId],
    } as never) as Run;
    await dispatcher.start(run);
    return mdb.repos.runs.get(run.id) as Run;
  }
  const fail = (run: Run, reason: string) =>
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'failed',
      reason,
      exit_code: 1,
      oom: false,
      killed: false,
      at: new Date(clock).toISOString(),
    });
  const getRun = (id: string) => mdb.repos.runs.get(id) as Run;
  const settle = () => new Promise((r) => setImmediate(r));

  it('a real server that accepts and never answers holds its project only; it answers again: work goes on', async () => {
    let hung = true;
    const web = createHttpServer((_req, res) => void (hung ? undefined : res.writeHead(401).end()));
    const port = await freeTestPort();
    await new Promise<void>((r) => web.listen(port, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => (web.closeAllConnections(), web.close(() => r()))));
    const okPort = await tcp((s) => s.once('data', () => s.end('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n')));
    outages = newOutages(probeService(200));
    build();
    const row = gitea(`http://127.0.0.1:${port}`);
    const a = project('a', `http://127.0.0.1:${port}/o/a.git`);
    const b = project('b', `http://127.0.0.1:${okPort}/o/b.git`);

    await outages.tick();
    const why = 'Gitea home does not answer: runs wait until it is back';
    expect(outages.hold(a.p)).toBe(why);
    expect(outages.hold(b.p)).toBeNull();
    expect(wait(a.task.id)).toBe(why);
    expect(wait(b.task.id)).toBeNull();
    expect((await scheduler.tick()).started.map((x) => x.project)).toEqual(['b']);
    expect(scheduler.status().projects.find((p) => p.slug === 'a')).toMatchObject({ state: 'waiting', reason: why });
    const refused = await runs.start(a.p, { mode: 'dev' }, 'owner').catch((e: HttpError) => e);
    expect(refused).toMatchObject({ statusCode: 409, code: 'service_unavailable', message: why });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({
      title: 'Gitea home does not answer',
      dedup_key: `${SERVICE_OUTAGE_KEY}${row.id}`,
    });
    expect(cards()[0]!.context).toMatch(/no answer within .*Projects waiting: a\./s);

    hung = false;
    clock += PROBE_DOWN_EVERY_MS;
    await outages.tick();
    expect(outages.hold(a.p)).toBeNull();
    expect(cards()).toEqual([]);
    expect(wait(a.task.id)).toBeNull();
    expect((await scheduler.tick()).started.map((x) => x.project)).toEqual(['a']);
  });

  it('a clone address another than its integration says who gives it and names the setting (VM-3176)', async () => {
    outages = newOutages((url) =>
      Promise.resolve({ error: url.includes('forge.local') ? 'its host name could not be resolved' : null }),
    );
    build();
    gitea('http://192.0.2.10:3000');
    const { p } = project('a', 'http://forge.local:3000/o/a.git');
    const repo = mdb.repos.repos.list(p.id)[0]!;
    mdb.repos.repos.update(repo.id, { host: 'home', provider_access: true });
    await outages.tick();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.title).toBe('Git server forge.local:3000 does not answer');
    expect(cards()[0]!.context).toMatch(
      /integration home \(http:\/\/192\.0\.2\.10:3000\) gives this address.*ROOT_URL/,
    );
  });

  it('runs caught in the clone stop: no attempt, no stall, no setup hold; the reason names the server', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    await outages.tick();
    down.add('git.example.com');
    clock += PROBE_EVERY_MS;
    await outages.tick();
    for (const reason of [STALL, NO_USER, STALL, NO_USER]) {
      const run = await cloning(p, task.id);
      fail(run, reason);
      expect(getRun(run.id).status).toBe('stopped');
      expect(getRun(run.id).reason).toMatch(/^Git server git\.example\.com does not answer: /);
      expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', attempts: 0 });
    }
    expect(mdb.repos.inbox.list({ status: 'open' }).map((i) => i.title)).toEqual([
      'Git server git.example.com does not answer',
    ]);
    // An error of another kind stays the run's own.
    const other = await cloning(p, task.id);
    fail(other, 'secrets: missing secret X');
    expect(getRun(other.id).status).toBe('failed');
  });

  it('a clone that fails before the outage was seen has the server probed, and ends with its verdict', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    await outages.tick();
    // Down since the last probe: not known yet when the clone fails.
    down.add('git.example.com');
    const run = await cloning(p, task.id);
    fail(run, NO_USER);
    expect(getRun(run.id).status).toBe('queued');
    expect(outages.hold(p)).toMatch(/is being checked again$/);
    await settle();
    await runs.dispatchSetupRetries();
    expect(getRun(run.id).status).toBe('stopped');
    expect(mdb.repos.tasks.get(task.id)).toMatchObject({ status: 'ready', attempts: 0 });
    expect(sent).toEqual([run.id]);
  });

  it('a server that answers: a refused login fails the run after one retry, a missing repo at once', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    await outages.tick();
    const run = await cloning(p, task.id);
    fail(run, NO_USER);
    await settle();
    expect(outages.hold(p)).toBeNull();
    clock += 60_000;
    await runs.dispatchSetupRetries();
    expect(sent).toEqual([run.id, run.id]);
    fail(getRun(run.id), NO_USER);
    await settle();
    expect(getRun(run.id).status).toBe('failed');
    expect(mdb.repos.tasks.get(task.id)!.attempts).toBe(1);

    const gone = await cloning(p, task.id);
    fail(gone, "clone failed (workspace): remote: Repository not found. fatal: repository 'x' not found");
    expect(getRun(gone.id).status).toBe('failed');
    expect(cards()).toEqual([]);
  });

  it('one failed probe followed by a good one is no outage', async () => {
    const { p } = project('a', 'https://git.example.com/o/a.git');
    const answers = [{ error: 'connection refused' }, { error: null }];
    outages = newOutages(() => Promise.resolve(answers.shift()!));
    await outages.tick();
    expect(answers).toEqual([]);
    expect(outages.hold(p)).toBeNull();
    expect(mdb.repos.inbox.list({ status: 'open' })).toEqual([]);
  });

  it('probes what active projects use, without credentials; never the built-in server', async () => {
    project('a', 'https://user:pw@git.example.com/o/a.git'); // secret-scan: allow (fake)
    project('b', 'https://git.example.com/o/b.git');
    project('c', 'git@ssh.example.com:o/c.git');
    project('own', 'http://master.example.com:3100/git/own.git');
    mdb.repos.projects.update(project('off', 'https://off.example.com/o/x.git').p.id, { status: 'paused' } as never);
    await outages.tick();
    expect(probed.sort()).toEqual([
      'https://git.example.com/o/a.git/info/refs?service=git-upload-pack',
      'ssh://ssh.example.com:22',
    ]);
    await outages.tick();
    expect(probed).toHaveLength(2); // not due yet
  });

  it('http and ssh remotes of one integration share one card; its own "is failing" card gives way', async () => {
    const row = gitea('https://git.example.com');
    project('a', 'https://git.example.com/o/a.git');
    project('b', 'git@git.example.com:o/b.git');
    const health = mdb.repos.inbox.create({
      type: 'health',
      title: 'Integration home is failing',
      context: 'x',
      dedup_key: integrationHealthKey(row.id),
      created_by: 'system',
    } as never);
    down.add('git.example.com');
    await outages.tick();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.context).toMatch(/Projects waiting: a, b\./);
    expect(mdb.repos.inbox.get(health.id)!.status).toBe('resolved');
    expect(outages.covers(row)).toBe(true);
    // The integration's own check fails meanwhile: no second item.
    const integrations = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry(),
      events,
      outageReported: (r) => outages.covers(r),
      now,
    });
    const apply = (
      integrations as unknown as { applyHealth(r: unknown, o: unknown): { state: string } }
    ).applyHealth.bind(integrations);
    for (let i = 0; i < 5; i++) apply(mdb.repos.integrations.get(row.id), { ok: false, error: 'timeout' });
    expect(mdb.repos.integrations.get(row.id)!.health.state).toBe('failing');
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toHaveLength(1);
  });

  it('a restart keeps the outage and its card until a probe says otherwise', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    down.add('git.example.com');
    await outages.tick();
    const [card] = cards();
    outages = newOutages();
    expect(outages.hold(p)).toBeNull();
    outages.restore();
    expect(outages.hold(p)).toMatch(/does not answer/);
    down.clear();
    await outages.tick();
    expect(outages.hold(p)).toBeNull();
    expect(mdb.repos.inbox.get(card!.id)!.status).toBe('resolved');
    expect(wait(task.id)).toBeNull();
    // Recovered: nothing to take up at the next start.
    const later = newOutages();
    later.restore();
    expect(later.hold(p)).toBeNull();
  });

  it('a registry a setup error names holds the projects that ran into it; unknown hosts are never contacted', async () => {
    const a = project('a', 'https://git.example.com/o/a.git');
    const b = project('b', 'https://git.example.com/o/b.git');
    await outages.tick();
    down.add('ghcr.io');
    probed = [];
    const run = await cloning(a.p, a.task.id);
    fail(run, 'image: pulling ghcr.io/x/run failed: net/http: TLS handshake timeout (via evil.example.net)');
    await settle();
    expect(new Set(probed)).toEqual(new Set(['https://ghcr.io/v2/']));
    await runs.dispatchSetupRetries();
    expect(getRun(run.id).status).toBe('stopped');
    expect(outages.hold(a.p)).toBe('Container registry ghcr.io does not answer: runs wait until it is back');
    expect(outages.hold(b.p)).toBeNull();
    // The other project runs into it too: same card.
    const second = await cloning(b.p, b.task.id);
    fail(second, 'image: pulling ghcr.io/x/run failed: i/o timeout');
    expect(getRun(second.id).status).toBe('stopped');
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.context).toMatch(/Projects waiting: a, b\./);
    const restarted = newOutages();
    restarted.restore();
    expect(restarted.hold(b.p)).toMatch(/ghcr\.io/);

    down.clear();
    clock += PROBE_DOWN_EVERY_MS;
    await outages.tick();
    expect([outages.hold(a.p), outages.hold(b.p), cards().length]).toEqual([null, null, 0]);
  });

  it('a package source works the same; the owner may start a run anyway', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    down.add('registry.npmjs.org');
    const run = await cloning(p, task.id);
    fail(run, 'tools: npm error network request to https://registry.npmjs.org/x failed: connect ETIMEDOUT');
    await settle();
    await runs.dispatchSetupRetries();
    expect(outages.hold(p)).toMatch(/^Package source registry\.npmjs\.org does not answer/);
    const forced = await runs.start(p, { mode: 'dev', force: true } as never, 'owner');
    expect(forced.id).toBeTruthy();
  });

  it('an outage ends for a project moved off the server, and with the last active project there', async () => {
    const { p } = project('a', 'https://git.example.com/o/a.git');
    down.add('git.example.com');
    await outages.tick();
    expect(cards()).toHaveLength(1);
    const repo = mdb.repos.repos.list(p.id)[0]!;
    mdb.repos.repos.update(repo.id, { remote: 'https://new.example.com/o/a.git' } as never);
    await outages.tick();
    expect(outages.hold(p)).toBeNull();
    expect(cards()).toEqual([]);
  });

  it('a run started by hand in a paused project is spared too', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    mdb.repos.projects.update(p.id, { status: 'paused' } as never);
    down.add('git.example.com');
    await outages.tick();
    expect(probed).toEqual([]);
    const run = await cloning(p, task.id);
    fail(run, STALL);
    await settle();
    await outages.tick();
    await runs.dispatchSetupRetries();
    expect(getRun(run.id).status).toBe('stopped');
    expect(mdb.repos.tasks.get(task.id)!.attempts).toBe(0);
    down.clear();
    clock += PROBE_DOWN_EVERY_MS;
    await outages.tick();
    expect(cards()).toEqual([]);
  });

  it('a push cut by the outage is not taken for a refused credential', async () => {
    const { p, task } = project('a', 'https://git.example.com/o/a.git');
    const run = await cloning(p, task.id);
    mdb.repos.runs.update(run.id, { status: 'running', started_at: new Date(clock).toISOString() } as never);
    down.add('git.example.com');
    await outages.tick();
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: '',
      exit_code: 0,
      oom: false,
      killed: false,
      at: new Date(clock).toISOString(),
      work_kept: true,
      git_errors: ["workspace: git push failed: fatal: could not read Username for 'http://master'"],
    } as never);
    expect(getRun(run.id)).toMatchObject({ status: 'succeeded' });
    expect(getRun(run.id).stamps?.work_kept).toBeTruthy();
  });
});
