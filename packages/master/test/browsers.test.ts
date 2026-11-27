// Browser sessions on the master (task 165): node choice, routing by session, rebuild after a restart, the CDP JSON
// rewrite to the master's proxy.
import type { Node, NodeBrowserSession } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CDP_JSON, rewriteCdpJson } from '../src/api/browsers.js';
import { BrowserService } from '../src/browsers/service.js';
import type { MasterDatabase } from '../src/db/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function fakeNodes(nodes: Node[], protos: Record<string, number>) {
  const sessions = new Map<string, NodeBrowserSession[]>(nodes.map((n) => [n.id, []]));
  const calls: string[] = [];
  return {
    calls,
    sessions,
    nodes: {
      connectedNodes: () => nodes,
      protocolOf: (id: string) => protos[id] ?? null,
      browser: async (
        nodeId: string,
        msg: { type: string; session?: { id: string; project_id: string }; id?: string },
      ) => {
        calls.push(`${nodeId}:${msg.type}`);
        const list = sessions.get(nodeId)!;
        if (msg.type === 'browser.open') {
          const s = {
            ...msg.session!,
            persistent: false,
            memory_mb: 1024,
            idle_minutes: 30,
            started_at: 'x',
            last_used_at: 'x',
            browser: 'HeadlessChrome/146',
          } as NodeBrowserSession;
          list.push(s);
          return s;
        }
        if (msg.type === 'browser.close') {
          const i = list.findIndex((s) => s.id === msg.id);
          if (i >= 0) list.splice(i, 1);
          return { closed: i >= 0 };
        }
        return { sessions: list };
      },
    },
  };
}

describe('BrowserService (task 165)', () => {
  it('opens on the first node speaking protocol 15, routes closes, and finds sessions after a restart', async () => {
    const old = db.repos.nodes.create({ name: 'old', arch: 'arm64' } as never);
    const pi = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const fake = fakeNodes([old, pi], { [old.id]: 14, [pi.id]: 15 });
    let n = 0;
    const newId = () => `01M8B00000000000000000000${n++}`;
    const service = new BrowserService({ repos: db.repos, nodes: fake.nodes as never, newId });
    const s = await service.open('shop', {});
    expect(s).toMatchObject({ node_id: pi.id, node_name: 'pi', cdp_path: `/api/v1/browsers/${s.id}/cdp` });
    expect(fake.calls).toEqual([`${pi.id}:browser.open`]);
    // A fresh master (no memory of the session) asks the nodes.
    const fresh = new BrowserService({ repos: db.repos, nodes: fake.nodes as never, newId });
    expect(await fresh.nodeOf(s.id)).toBe(pi.id);
    expect((await fresh.list()).map((x) => x.id)).toEqual([s.id]);
    expect(await fresh.close(s.id)).toEqual({ ok: true });
    await expect(fresh.close(s.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.open('nope', {})).rejects.toMatchObject({ statusCode: 404 });
    // An explicit node that is too old fails on the node call (protocol check in NodeService.request).
    const none = new BrowserService({
      repos: db.repos,
      nodes: fakeNodes([old], { [old.id]: 14 }).nodes as never,
      newId,
    });
    await expect(none.open('shop', {})).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rewrites CDP WebSocket URLs to the master proxy', () => {
    const json = JSON.stringify({
      Browser: 'HeadlessChrome/146',
      webSocketDebuggerUrl: 'ws://172.17.0.9:9222/devtools/browser/abc',
      devtoolsFrontendUrl: '/devtools/inspector.html?ws=172.17.0.9:9222/devtools/page/P1',
    });
    const out = JSON.parse(rewriteCdpJson(json, 'https', 'vm.lan:3100', '/api/v1/browsers/B1/cdp'));
    expect(out.webSocketDebuggerUrl).toBe('wss://vm.lan:3100/api/v1/browsers/B1/cdp/devtools/browser/abc');
    expect(out.devtoolsFrontendUrl).toBe(
      '/devtools/inspector.html?ws=vm.lan:3100/api/v1/browsers/B1/cdp/devtools/page/P1',
    );
  });

  it('rewrites every CDP JSON endpoint that names WebSocket URLs, including /json/new and /json/activate (task 363)', () => {
    for (const p of ['/json', '/json/', '/json/version', '/json/list', '/json/new?about:blank', '/json/activate/P1']) {
      expect(CDP_JSON.test(p), p).toBe(true);
    }
    for (const p of ['/json/close/P1', '/devtools/page/P1', '/json/protocol']) expect(CDP_JSON.test(p), p).toBe(false);
  });
});
