// VM-2479: a master TerminalService wired to a real node TerminalManager (fake Docker engine, scripted workspace shell).
import { Duplex, PassThrough } from 'node:stream';
import { VIBEM_LABELS, type NodeTerminalOpenMessage } from '@vibem/shared';
import type { MasterDatabase } from '../src/db/index.js';
import { TerminalService } from '../src/terminals/service.js';
import { TerminalManager } from '../../node/src/terminals.js';
import type { WorkspaceShellEnd } from '../../node/src/runs.js';

export const TERM = '01M8B000000000000000000001';
export const BRANCH = `vibem/term-${TERM.toLowerCase()}`;
export const tick = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

/** `end`: how the node's commit + push of the closing workspace terminal turns out. */
export function terminalWorld(db: MasterDatabase, end: () => Promise<WorkspaceShellEnd>) {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'ready' } as never);
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const labels = {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.kind]: 'terminal',
    [VIBEM_LABELS.project]: project.id,
  };
  const exits: (() => void)[] = [];
  let closing: Promise<WorkspaceShellEnd> | undefined;
  const manager = new TerminalManager({
    reapEveryMs: 0,
    engine: {
      json: async () => ({ Id: 'box', Name: '/box', State: { Running: true }, Config: { Labels: labels } }),
      execTty: async () => {
        const out = new PassThrough();
        exits.push(() => out.end());
        return { execId: 'e1', socket: Duplex.from({ readable: out, writable: new PassThrough() } as never) };
      },
      resizeExec: async () => undefined,
      exec: async () => '',
    } as never,
    shells: async () =>
      ({ container: 'box', user: '1000:1000', dir: '/ws', close: () => (closing ??= end()) }) as never,
  });
  const merged: { id: string; pushed: readonly WorkspaceShellEnd['pushed'][number][] }[] = [];
  const events: { type: string; actor?: string; data?: { pushed?: unknown[] } }[] = [];
  const revoked: string[] = [];
  /** Lets a test stand in for the node channel's timeout (NodeService.terminal), a lost answer, an older master. */
  const channel = {
    closeTimeout: undefined as Promise<never> | undefined,
    holdClose: undefined as Promise<void> | undefined,
    loseLists: 0,
    old: false,
  };
  const clock = { now: Date.parse('2026-12-23T10:00:00Z') };
  /** A new master process: same database, node and git server, nothing in memory. */
  const master = () =>
    new TerminalService({
      repos: db.repos,
      nodes: {
        connectedNodes: () => [db.repos.nodes.get(node.id)!],
        protocolOf: () => 99,
        // What packages/node/src/agent.ts answers to the three commands.
        terminal: async (
          _n: string,
          msg: { type: string; id?: string; ack?: string[]; terminal?: NodeTerminalOpenMessage['terminal'] },
        ) => {
          if (msg.type === 'terminal.open') return manager.open(msg.terminal!);
          if (msg.type === 'terminal.close') {
            const res = manager.close(msg.id!).then((r) => (channel.holdClose ?? Promise.resolve()).then(() => r));
            return channel.closeTimeout ? Promise.race([res, channel.closeTimeout]) : res;
          }
          const answer = { terminals: manager.list(), ...manager.takeReports(channel.old ? undefined : msg.ack) };
          if (channel.loseLists-- > 0) throw new Error('the connection dropped');
          return answer;
        },
        tunnel: () => {
          throw new Error('no tunnel in this test');
        },
      } as never,
      git: {
        issue: async () => ({ VIBEM_GIT_PUSH_TOKEN: 'push' }), // secret-scan: allow (fake)
        revoke: async (_slug, token) => void revoked.push(token),
      },
      events: {
        publish: (e: { type: string; actor?: string; data?: { pushed?: unknown[] } }) => {
          events.push(e);
          db.repos.events.append({ actor: 'system', ...e } as never);
        },
      } as never,
      merge: (t) => void merged.push({ id: t.id, pushed: t.pushed }),
      newId: () => TERM,
      now: () => clock.now,
    });
  const service = master();
  return {
    service,
    restartMaster: master,
    manager,
    project,
    node,
    merged,
    events,
    revoked,
    channel,
    clock,
    exitShell: () => exits.at(-1)!(),
  };
}
