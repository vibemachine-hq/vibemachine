/**
 * VM-2222: a WebSocket of an app preview (or of a run browser's DevTools, same function) whose browser side closes
 * while the tunnel to the run's port is still being opened leaves the tunnel stream open: the `close` handler finds no
 * tunnel socket yet, and when `tunnel.ws()` resolves nothing checks that the browser is gone.
 * Expected: the app's end is closed with the browser's, as `api/terminals.ts` does for a terminal ("if (closed) return
 * h.close()").
 */
import { EventEmitter } from 'node:events';
import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { MasterToNodeMessage } from '../../../../packages/shared/src/index.js';
import { previewProxy } from '../../../../packages/master/src/api/preview.js';
import { TunnelClient } from '../../../../packages/master/src/nodes/tunnel.js';

class BrowserSocket extends EventEmitter {
  readyState = 1;
  send(): void {}
  close(): void {}
}

/** A preview WebSocket through the master's real tunnel client; `sent` = the messages the node gets. */
function open() {
  const sent: MasterToNodeMessage[] = [];
  const tunnel = new TunnelClient((m) => void sent.push(m));
  const { targets, ws } = previewProxy();
  const request = { raw: { rawHeaders: [] }, headers: {}, protocol: 'http', host: 'master' } as unknown as FastifyRequest;
  targets.set(request, { runId: 'r1', port: 3000, prefix: '/p', path: '/', tunnel, sandbox: true });
  const browser = new BrowserSocket();
  ws(browser as never, request);
  const accept = async () => {
    const id = (sent[0] as { stream_id: string }).stream_id;
    tunnel.handle({ type: 'tunnel.response', stream_id: id, status: 101, headers: [] });
    await new Promise((r) => setImmediate(r));
  };
  const leave = () => {
    browser.readyState = 3;
    browser.emit('close', 1001);
  };
  return { tunnel, accept, leave, types: () => sent.map((m) => m.type) };
}

describe('a preview WebSocket', () => {
  it('control: closing after the app accepted it closes the app side', async () => {
    const p = open();
    await p.accept();
    p.leave();
    expect({ messages: p.types(), open: p.tunnel.size }).toEqual({ messages: ['tunnel.open', 'tunnel.end'], open: 0 });
  });

  it('closing before the app accepted it closes the app side too', async () => {
    const p = open();
    p.leave();
    await p.accept();
    expect({ messages: p.types(), open: p.tunnel.size }).toEqual({ messages: ['tunnel.open', 'tunnel.end'], open: 0 });
  });
});
