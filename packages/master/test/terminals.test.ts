// Workspace terminals on the master (task 481): git tokens named after the terminal, the session target the node
// fetches its git credentials with, and revocation when the terminal ends.
import type { NodeTerminal } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { GitReadProxy } from '../src/git/read-proxy.js';
import { TERMINAL_MISSING_MS, TerminalService } from '../src/terminals/service.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const ID = '01M8B000000000000000000001';

function setup(
  opts: {
    nodeFails?: boolean;
    closeKept?: boolean;
    listed?: NodeTerminal[];
    ended?: { id: string; pushed: { repo: string; branch: string; commits: number }[] }[];
    kept?: { id: string; pushed: { repo: string; branch: string; commits: number }[]; errors: string[] }[];
    merged?: unknown[];
    nodeSecretEnv?: (vars: { name: string; secret: string }[], projectId: string) => Record<string, string>;
    readProxy?: GitReadProxy;
    now?: () => number;
  } = {},
) {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'ready' } as never);
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.lan/shop/workspace.git',
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
  } as never);
  const calls: string[] = [];
  const events: { type: string; summary?: string }[] = [];
  const ref: { service?: TerminalService } = {};
  let seenTarget: unknown = null;
  let seenEnv: unknown = null;
  let sent: Record<string, unknown> | null = null;
  const nodes = {
    connectedNodes: () => [db.repos.nodes.get(node.id)!],
    protocolOf: () => 21,
    tunnel: () => {
      throw new Error('no tunnel');
    },
    terminal: async (_n: string, msg: { type: string; terminal?: Record<string, unknown>; id?: string }) => {
      calls.push(msg.type);
      if (msg.type === 'terminal.open') {
        sent = msg.terminal!;
        // The node asks for its git credentials while it prepares the checkout.
        seenTarget = ref.service!.sessionTarget(ID);
        seenEnv = ref.service!.sessionEnv(ID);
        if (opts.nodeFails) throw new Error('clone failed');
        const ws = msg.terminal!.workspace as { branch: string } | undefined;
        return {
          id: ID,
          kind: msg.terminal!.kind as NodeTerminal['kind'],
          run_id: (msg.terminal!.run_id as string | null) ?? null,
          project_id: project.id,
          container: 'cid',
          cols: 80,
          rows: 24,
          idle_minutes: 60,
          started_at: 'x',
          last_used_at: 'x',
          clients: 0,
          branch: ws?.branch ?? null,
        } satisfies NodeTerminal;
      }
      if (msg.type === 'terminal.close') {
        calls.push(`close ${msg.id}`);
        return {
          closed: true,
          pushed: [{ repo: 'workspace', branch: `vibem/term-${ID.toLowerCase()}`, commits: 2 }],
          errors: opts.closeKept ? ['lib: connection refused'] : [],
          ...(opts.closeKept ? { kept: true } : {}),
        };
      }
      return { terminals: opts.listed ?? [], ended: (opts.ended ?? []).splice(0), kept: (opts.kept ?? []).splice(0) };
    },
  };
  const git = {
    issue: async (_p: string, slug: string, repos: unknown[], token: string) => {
      calls.push(`issue ${slug} ${token} ${repos.length}`);
      return { VIBEM_GIT_TOKEN: 'read', VIBEM_GIT_PUSH_TOKEN: 'push' };
    },
    revoke: async (slug: string, token: string) => void calls.push(`revoke ${slug} ${token}`),
  };
  const service = new TerminalService({
    repos: db.repos,
    nodes: nodes as never,
    git,
    events: { publish: (e: { type: string; summary?: string }) => events.push(e) } as never,
    newId: () => ID,
    ...(opts.merged ? { merge: (t: unknown) => void opts.merged!.push(t) } : {}),
    ...(opts.nodeSecretEnv ? { nodeSecretEnv: opts.nodeSecretEnv } : {}),
    ...(opts.readProxy ? { readProxy: opts.readProxy } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  ref.service = service;
  return {
    service,
    project,
    node,
    calls,
    events,
    git,
    get seenTarget() {
      return seenTarget;
    },
    get seenEnv() {
      return seenEnv;
    },
    get sent() {
      return sent;
    },
  };
}

describe('workspace terminals on the master (task 481)', () => {
  it("a workspace terminal gets a read-only proxy token for its project's repos (VM-971), revoked when it closes", async () => {
    const readProxy = new GitReadProxy();
    const t = setup({ readProxy });
    await t.service.open({ kind: 'workspace', project: 'shop', memory_mb: 512 }, 'owner');
    expect(t.seenEnv).toMatchObject({
      VIBEM_GIT_TOKEN: 'read',
      VIBEM_GIT_READ_PROXY: '/git-proxy',
      VIBEM_GIT_READ_PROXY_SSH: '1',
    });
    const token = (t.seenEnv as Record<string, string>).VIBEM_GIT_READ_TOKEN!;
    // The grant names the terminal's project (a terminal is no run) and cannot push.
    expect(readProxy.access(token)).toEqual({ runId: ID, scope: 'project', projectId: t.project.id });
    await t.service.close(ID, 'owner');
    expect(readProxy.access(token)).toBeUndefined();
  });

  it('issues tokens, serves them to the node only while it prepares, revokes them when the terminal closes', async () => {
    const t = setup();
    const term = await t.service.open({ kind: 'workspace', project: 'shop', memory_mb: 512 }, 'owner');
    expect(term).toMatchObject({ kind: 'workspace', writable: true, branch: `vibem/term-${ID.toLowerCase()}` });
    expect(t.sent).toMatchObject({
      kind: 'workspace',
      workspace: { project_slug: 'shop', branch: `vibem/term-${ID.toLowerCase()}`, memory_mb: 512 },
    });
    expect((t.sent!.workspace as { repos: unknown[] }).repos).toHaveLength(1);
    expect(t.seenTarget).toEqual({ id: ID, project_id: t.project.id, node_id: t.node.id });
    expect(t.seenEnv).toEqual({ VIBEM_GIT_TOKEN: 'read', VIBEM_GIT_PUSH_TOKEN: 'push' });
    // Once open, the node gets nothing more.
    expect(t.service.sessionTarget(ID)).toBeNull();
    expect(t.service.sessionEnv(ID)).toEqual({});
    await t.service.close(ID, 'owner');
    expect(t.calls).toEqual([
      `issue shop vibem-term-${ID.toLowerCase()} 1`,
      'terminal.open',
      'terminal.close',
      `close ${ID}`,
      `revoke shop vibem-term-${ID.toLowerCase()}`,
    ]);
    expect(t.events.map((e) => e.summary)).toEqual([
      'workspace terminal requested on pi',
      `workspace terminal on vibem/term-${ID.toLowerCase()} on pi`,
      `terminal ${ID} ended; pushed vibem/term-${ID.toLowerCase()} of workspace (2 commits)`,
    ]);
  });

  it('a failed checkout revokes at once; one the node lost is revoked when the lists miss it for long', async () => {
    const failing = setup({ nodeFails: true });
    await expect(failing.service.open({ kind: 'workspace', project: 'shop' }, 'owner')).rejects.toThrow(/clone failed/);
    expect(failing.calls.at(-1)).toBe(`revoke shop vibem-term-${ID.toLowerCase()}`);
    db.close();
    db = memoryDb();
    let now = 0;
    const t = setup({ now: () => now });
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(await t.service.list()).toEqual([]);
    expect(t.calls.at(-1)).toBe('terminal.list');
    now = TERMINAL_MISSING_MS;
    await t.service.list();
    expect(t.calls.at(-1)).toBe(`revoke shop vibem-term-${ID.toLowerCase()}`);
    await expect(t.service.open({ kind: 'workspace', project: 'nope' }, 'owner')).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe('terminal networks and taken-over runs (tasks 490, 491)', () => {
  const nodeTerminal = (id: string, runId: string | null): NodeTerminal => ({
    id,
    kind: 'run',
    run_id: runId,
    project_id: null,
    container: 'c',
    cols: 80,
    rows: 24,
    idle_minutes: 60,
    started_at: 'x',
    last_used_at: 'x',
    clients: 0,
  });

  it("an owner's workspace terminal has full egress by default; terminal.network: project follows the project (task 513)", async () => {
    const t = setup();
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(t.sent!.network).toMatchObject({ policy: 'full', provider: expect.any(String) });
    db.repos.projects.update(t.project.id, {
      config_overrides: { network: { dev: { policy: 'allowlist', allow: ['registry.npmjs.org'] } } },
    } as never);
    // Owner 2026-11-28: full egress regardless of the project's policy.
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(t.sent!.network).toMatchObject({ policy: 'full' });
    // A run's terminal keeps following the project.
    const run = db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    db.repos.runs.update(run.id, { node_id: t.node.id } as never);
    await t.service.open({ kind: 'run', run: run.id }, 'owner');
    expect(t.sent!.network).toMatchObject({ policy: 'allowlist', allow: ['registry.npmjs.org'] });
    // terminal.network: project (task 491's behaviour) puts workspace terminals under the project's policy again.
    db.repos.projects.update(t.project.id, {
      config_overrides: {
        network: { dev: { policy: 'allowlist', allow: ['registry.npmjs.org'] } },
        terminal: { network: 'project' },
      },
    } as never);
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(t.sent!.network).toMatchObject({ policy: 'allowlist', allow: ['registry.npmjs.org'] });
  });

  it('a taken-over run asks the node for a session shell; a running one does not; its terminals close when it ends', async () => {
    const t = setup();
    const run = db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    db.repos.runs.update(run.id, { node_id: t.node.id } as never);
    const term = await t.service.open({ kind: 'run', run: run.id }, 'owner');
    expect(t.sent).toMatchObject({ kind: 'run', run_id: run.id, network: { policy: 'full' } });
    expect(t.sent!.session).toBeUndefined();
    expect(term.writable).toBe(false);
    db.repos.runs.update(run.id, { status: 'idle', takeover: true } as never);
    const taken = await t.service.open({ kind: 'run', run: run.id }, 'owner');
    expect(t.sent).toMatchObject({ session: true });
    expect(taken.writable).toBe(true);
  });

  it("closeRun closes only that run's terminals on its node", async () => {
    const listed: NodeTerminal[] = [];
    const t = setup({ listed });
    const run = db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'stopped',
    } as never);
    db.repos.runs.update(run.id, { node_id: t.node.id } as never);
    const OTHER = '01M8B000000000000000000002';
    listed.push(nodeTerminal(ID, run.id), nodeTerminal(OTHER, null));
    expect(await t.service.closeRun(run.id)).toEqual([ID]);
    expect(t.calls).toContain(`close ${ID}`);
    expect(t.calls).not.toContain(`close ${OTHER}`);
    expect(t.events.at(-1)).toMatchObject({ type: 'terminal.closed' });
    expect(await t.service.closeRun('01M8B0000000000000000000ZZ')).toEqual([]);
  });
});

describe('workspace terminal merge on end (task 495)', () => {
  const branch = `vibem/term-${ID.toLowerCase()}`;

  it('auto (default): a closed terminal with commits merges its branch; manual leaves it; no commits, no merge', async () => {
    const merged: unknown[] = [];
    const t = setup({ merged });
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    await t.service.close(ID, 'owner');
    expect(merged).toEqual([
      {
        id: ID,
        project_id: t.project.id,
        node_id: t.node.id,
        pushed: [{ repo: 'workspace', branch, commits: 2 }],
      },
    ]);
    expect(t.events.at(-1)?.summary).toMatch(/; merging$/);
    db.repos.projects.update(t.project.id, { config_overrides: { terminal: { merge: 'manual' } } } as never);
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    await t.service.close(ID, 'owner');
    expect(merged).toHaveLength(1);
    expect(t.events.at(-1)?.summary).not.toMatch(/merging/);
  });

  it('a terminal that ended on its own is merged when the node reports it with the next list', async () => {
    const merged: unknown[] = [];
    const ended = [{ id: ID, pushed: [{ repo: 'workspace', branch, commits: 1 }] }];
    const t = setup({ merged, ended });
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    await t.service.list();
    expect(merged).toHaveLength(1);
    expect(t.calls.at(-1)).toBe(`revoke shop vibem-term-${ID.toLowerCase()}`);
    // Reported once only.
    await t.service.list();
    expect(merged).toHaveLength(1);
  });
});

describe('workspace terminals with a provider account (task 496)', () => {
  it('sends a node login to the node; a vault account reaches the session env; unknown 404, not allowed 403', async () => {
    const t = setup();
    const login = db.repos.accounts.create({ name: 'claude-max', provider: 'claude', kind: 'subscription' } as never);
    await t.service.open({ kind: 'workspace', project: 'shop', account: 'claude-max' }, 'owner');
    expect((t.sent!.workspace as { account?: unknown }).account).toEqual({
      id: login.id,
      name: 'claude-max',
      provider: 'claude',
      node_login: true,
    });
    await expect(
      t.service.open({ kind: 'workspace', project: 'shop', account: 'nope' }, 'owner'),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    db.repos.accounts.create({
      name: 'locked',
      provider: 'codex',
      kind: 'subscription',
      allowed_projects: [other.id],
    } as never);
    await expect(
      t.service.open({ kind: 'workspace', project: 'shop', account: 'locked' }, 'owner'),
    ).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});

describe('node mounts and env in workspace terminals (task VM-222)', () => {
  it('sends the mounts and plain env of scope mode terminal; secret env goes with the session env, below git', async () => {
    const revealed: [string, string][] = [];
    const t = setup({
      nodeSecretEnv: (vars, projectId) => {
        for (const v of vars) revealed.push([v.secret, projectId]);
        return Object.fromEntries(vars.map((v) => [v.name, `value-of-${v.secret}`]));
      },
    });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    db.repos.nodes.update(t.node.id, {
      mounts: [
        { id: 'm1', source: '/srv/data', target: '/data', mode: 'ro', scope: { modes: ['terminal'] }, required: true },
        { id: 'm2', source: '/srv/models', target: '/models', mode: 'rw', scope: {}, required: false },
        { id: 'm3', source: '/srv/dev', target: '/dev-only', mode: 'ro', scope: { modes: ['dev'] }, required: false },
        {
          id: 'm4',
          source: '/srv/other',
          target: '/other',
          mode: 'ro',
          scope: { projects: [other.id] },
          required: false,
        },
      ],
      env: [
        { name: 'PLAIN', value: '1', scope: {} },
        { name: 'DEV_ONLY', value: 'x', scope: { modes: ['dev'] } },
        { name: 'API_KEY', secret: 'API_KEY', scope: { modes: ['terminal'], projects: ['shop'] } },
      ],
    } as never);
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    const ws = t.sent!.workspace as { node_mounts?: unknown; node_env?: unknown };
    expect(ws.node_mounts).toEqual([
      { source: '/srv/data', target: '/data', readonly: true, required: true },
      { source: '/srv/models', target: '/models', readonly: false, required: false },
    ]);
    expect(ws.node_env).toEqual({ PLAIN: '1' });
    expect(revealed).toEqual([['API_KEY', t.project.id]]);
    expect(t.seenEnv).toEqual({ API_KEY: 'value-of-API_KEY', VIBEM_GIT_TOKEN: 'read', VIBEM_GIT_PUSH_TOKEN: 'push' });
  });

  it('a node without matching mounts or env sends none', async () => {
    const t = setup();
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(t.sent!.workspace).not.toHaveProperty('node_mounts');
    expect(t.sent!.workspace).not.toHaveProperty('node_env');
  });

  it('a node that reported a required terminal mount missing takes no workspace terminal', async () => {
    const t = setup();
    db.repos.nodes.update(t.node.id, {
      mounts: [
        { id: 'm1', source: '/srv/data', target: '/data', mode: 'ro', scope: { modes: ['terminal'] }, required: true },
      ],
    } as never);
    db.repos.nodes.recordHeartbeat(t.node.id, {
      mount_sources: [{ source: '/srv/data', present: false, problem: 'does not exist' }],
    });
    await expect(t.service.open({ kind: 'workspace', project: 'shop' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/pi: required mount \/srv\/data missing \(does not exist\)/),
    });
    await expect(t.service.open({ kind: 'workspace', project: 'shop', node: 'pi' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      message: 'node pi: required mount /srv/data missing (does not exist)',
    });
    // A required mount of another mode does not hold terminals back.
    db.repos.nodes.update(t.node.id, {
      mounts: [
        { id: 'm1', source: '/srv/data', target: '/data', mode: 'ro', scope: { modes: ['dev'] }, required: true },
      ],
    } as never);
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(t.calls).toContain('terminal.open');
  });
});

describe('workspace terminals across restarts (task 498)', () => {
  const branch = `vibem/term-${ID.toLowerCase()}`;
  const OTHER = '01M8B000000000000000000002';
  const opened = (t: ReturnType<typeof setup>, id: string, nodeId = t.node.id) =>
    db.repos.events.append({
      type: 'terminal.opened',
      actor: 'owner',
      project_id: t.project.id,
      node_id: nodeId,
      data: { terminal_id: id, kind: 'workspace', branch: `vibem/term-${id.toLowerCase()}` },
    });

  it('a restarted master merges what a node reports ended from the audit trail; unknown or closed ones are ignored', async () => {
    const merged: unknown[] = [];
    const ended = [
      { id: ID, project_id: 'x', pushed: [{ repo: 'workspace', branch, commits: 1 }] },
      { id: OTHER, pushed: [{ repo: 'workspace', branch: 'vibem/term-other', commits: 3 }] },
    ];
    const t = setup({ merged, ended });
    // A fresh service (the master restarted): it never opened ID, the audit log did.
    opened(t, ID);
    await t.service.list();
    expect(merged).toEqual([
      { id: ID, project_id: t.project.id, node_id: t.node.id, pushed: [{ repo: 'workspace', branch, commits: 1 }] },
    ]);
    expect(t.events.map((e) => e.type)).toEqual(['terminal.closed']);
    expect(t.calls).toContain(`revoke shop vibem-term-${ID.toLowerCase()}`);
    expect(t.calls.join()).not.toContain('vibem-term-' + OTHER.toLowerCase());
  });

  it('adopt issues fresh tokens for a salvaged terminal, only to its node and only while it is open', async () => {
    const t = setup();
    const other = db.repos.nodes.create({ name: 'pi2', arch: 'arm64' } as never);
    opened(t, ID);
    await t.service.adopt(ID, other.id);
    expect(t.service.sessionTarget(ID)).toBeNull();
    await t.service.adopt(ID, t.node.id);
    expect(t.service.sessionTarget(ID)).toEqual({ id: ID, project_id: t.project.id, node_id: t.node.id });
    expect(t.service.sessionEnv(ID)).toEqual({ VIBEM_GIT_TOKEN: 'read', VIBEM_GIT_PUSH_TOKEN: 'push' });
    expect(t.calls).toEqual([`issue shop vibem-term-${ID.toLowerCase()} 1`]);
    // Already closed in the audit trail: nothing to adopt.
    opened(t, OTHER);
    db.repos.events.append({ type: 'terminal.closed', actor: 'owner', data: { terminal_id: OTHER } });
    await t.service.adopt(OTHER, t.node.id);
    expect(t.service.sessionTarget(OTHER)).toBeNull();
    // Never opened: nothing either.
    await t.service.adopt('01M8B000000000000000000003', t.node.id);
    expect(t.calls).toHaveLength(1);
  });

  it('a terminal whose salvage failed stays open for the next try; the owner hears of it once (VM-2274)', async () => {
    const merged: unknown[] = [];
    const report = { id: ID, pushed: [{ repo: 'workspace', branch, commits: 1 }], errors: ['index.lock exists'] };
    const kept = [report];
    const t = setup({ merged, kept });
    opened(t, ID);
    await t.service.adopt(ID, t.node.id);
    await t.service.list();
    // Not closed and not merged; its tokens are gone until the node asks again.
    expect(t.events.map((e) => e.type)).toEqual(['inbox.created']);
    expect(merged).toEqual([]);
    expect(t.calls).toContain(`revoke shop vibem-term-${ID.toLowerCase()}`);
    const items = () => db.repos.inbox.list({ project_id: t.project.id });
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ type: 'node', title: `Work of terminal ${ID} not saved yet` });
    expect(items()[0]!.context).toContain('index.lock exists');
    await t.service.adopt(ID, t.node.id);
    expect(t.service.sessionTarget(ID)).not.toBeNull();
    kept.push(report);
    await t.service.list();
    expect(items()).toHaveLength(1);
  });

  it('a close whose push failed does not end the terminal on the master (VM-2300)', async () => {
    const merged: unknown[] = [];
    const listed = [{ id: ID, kind: 'workspace', run_id: null }] as never;
    const t = setup({ merged, closeKept: true, listed });
    opened(t, ID);
    await t.service.close(ID, 'owner');
    expect(t.events.map((e) => e.type)).toEqual(['inbox.created']);
    expect(merged).toEqual([]);
    expect(db.repos.inbox.list({ project_id: t.project.id })[0]!.context).toContain('lib: connection refused');
    // The node's next try gets credentials.
    await t.service.adopt(ID, t.node.id);
    expect(t.service.sessionTarget(ID)).not.toBeNull();
  });

  it('a sweep while the salvage credentials are issued does not forget the terminal (VM-2300)', async () => {
    const t = setup();
    opened(t, ID);
    let issued!: (env: { VIBEM_GIT_TOKEN: string; VIBEM_GIT_PUSH_TOKEN: string }) => void;
    t.git.issue = () => new Promise((resolve) => (issued = resolve));
    const adopted = t.service.adopt(ID, t.node.id);
    await t.service.list();
    issued({ VIBEM_GIT_TOKEN: 'read', VIBEM_GIT_PUSH_TOKEN: 'push' });
    await adopted;
    expect(t.service.sessionTarget(ID)).not.toBeNull();
  });

  it('the sweeper lists the nodes so ended terminals are reported without anyone asking', async () => {
    const merged: unknown[] = [];
    const t = setup({ merged, ended: [{ id: ID, pushed: [{ repo: 'workspace', branch, commits: 1 }] }] });
    opened(t, ID);
    t.service.startSweeper(10);
    await new Promise((r) => setTimeout(r, 60));
    t.service.stopSweeper();
    expect(t.calls).toContain('terminal.list');
    expect(merged).toHaveLength(1);
  });
});
