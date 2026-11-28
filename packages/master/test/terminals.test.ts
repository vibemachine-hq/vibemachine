// Workspace terminals on the master (task 481): git tokens named after the terminal, the session target the node
// fetches its git credentials with, and revocation when the terminal ends.
import type { NodeTerminal } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { TerminalService } from '../src/terminals/service.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const ID = '01M8B000000000000000000001';

function setup(opts: { nodeFails?: boolean } = {}) {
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
        const ws = msg.terminal!.workspace as { branch: string };
        return {
          id: ID,
          kind: 'workspace',
          run_id: null,
          project_id: project.id,
          container: 'cid',
          cols: 80,
          rows: 24,
          idle_minutes: 60,
          started_at: 'x',
          last_used_at: 'x',
          clients: 0,
          branch: ws.branch,
        } satisfies NodeTerminal;
      }
      if (msg.type === 'terminal.close') {
        return {
          closed: true,
          pushed: [{ repo: 'workspace', branch: `vibem/term-${ID.toLowerCase()}`, commits: 2 }],
          errors: [],
        };
      }
      return { terminals: [] };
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
  });
  ref.service = service;
  return {
    service,
    project,
    node,
    calls,
    events,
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
      `revoke shop vibem-term-${ID.toLowerCase()}`,
    ]);
    expect(t.events.map((e) => e.summary)).toEqual([
      `workspace terminal on vibem/term-${ID.toLowerCase()} on pi`,
      `terminal ${ID} closed; pushed vibem/term-${ID.toLowerCase()} of workspace (2 commits)`,
    ]);
  });

  it('a failed checkout revokes at once; a shell that exited on its own is revoked when the list misses it', async () => {
    const failing = setup({ nodeFails: true });
    await expect(failing.service.open({ kind: 'workspace', project: 'shop' }, 'owner')).rejects.toThrow(/clone failed/);
    expect(failing.calls.at(-1)).toBe(`revoke shop vibem-term-${ID.toLowerCase()}`);
    db.close();
    db = memoryDb();
    const t = setup();
    await t.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
    expect(await t.service.list()).toEqual([]);
    expect(t.calls.at(-1)).toBe(`revoke shop vibem-term-${ID.toLowerCase()}`);
    await expect(t.service.open({ kind: 'workspace', project: 'nope' }, 'owner')).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});
