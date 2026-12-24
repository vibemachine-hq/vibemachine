import { EventEmitter } from 'node:events';
import type { MasterToNodeMessage } from '@vibem/shared';
import type { FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { LiveLogins, type Principal } from '../auth/index.js';

import { TunnelClient } from '../nodes/tunnel.js';
import { previewProxy } from './preview.js';

class BrowserSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  send(): void {}
  close(): void {}
}

let logins: LiveLogins;
beforeEach(() => {
  logins = new LiveLogins({
    auth: { sessionActive: () => true, onSessionsEnded: () => () => {} },
    tokens: { active: () => true },
  });
});
afterEach(() => logins.stop());

/** A preview WebSocket through the master's real tunnel client; `sent` = the messages the node gets. */
function open() {
  const sent: MasterToNodeMessage[] = [];
  const tunnel = new TunnelClient((m) => void sent.push(m));
  const { targets, ws } = previewProxy(logins);
  const request = {
    raw: { rawHeaders: [] },
    headers: {},
    protocol: 'http',
    host: 'master',
  } as unknown as FastifyRequest;
  const login = { via: 'trusted' } as Principal;
  targets.set(request, { runId: 'r1', port: 3000, prefix: '/p', path: '/', tunnel, sandbox: true, login });
  const browser = new BrowserSocket();
  ws(browser as unknown as WebSocket, request);
  return {
    accept: async () => {
      const { stream_id } = sent[0] as { stream_id: string };
      tunnel.handle({ type: 'tunnel.response', stream_id, status: 101, headers: [] });
      await new Promise((r) => setImmediate(r));
    },
    type: (text: string) => browser.emit('message', Buffer.from(text), false),
    leave: (code: number) => {
      browser.readyState = 3;
      browser.emit('close', code);
    },
    state: () => ({ open: tunnel.size, sent: sent.map((m) => [m.type, 'code' in m ? m.code : undefined]) }),
  };
}

describe('a preview WebSocket ends on the app side with the browser (VM-2323)', () => {
  const ended = (code: number) => ({
    open: 0,
    sent: [
      ['tunnel.open', undefined],
      ['tunnel.end', code],
    ],
  });

  it('when the browser leaves after the app accepted it', async () => {
    const p = open();
    await p.accept();
    p.leave(1001);
    expect(p.state()).toEqual(ended(1001));
  });

  it.each([
    [1001, 1001],
    [1006, 1000], // no close frame: not a code that can be sent
  ])('when the browser leaves (%i) before the app accepted it: nothing queued is sent', async (code, sentCode) => {
    const p = open();
    p.type('hello');
    p.leave(code);
    await p.accept();
    expect(p.state()).toEqual(ended(sentCode));
  });
});
