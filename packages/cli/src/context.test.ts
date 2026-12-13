import { CALL_CONTEXT_HEADER, decodeCallContext } from '@vibem/shared/light';
import { describe, expect, it } from 'vitest';
import { Context } from './context.js';
import type { Command } from './command.js';
import type { CliIO } from './io.js';

describe('CLI call context', () => {
  it('sends --why on calls outside an agent run', async () => {
    let headers: Headers | undefined;
    const io = {
      env: {},
      fetch: async (_input: string, init?: RequestInit) => {
        headers = new Headers(init?.headers);
        return new Response(
          JSON.stringify({ layer: 'global', project_id: null, data: {}, version: 0, updated_at: null }),
          {
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    } as unknown as CliIO;
    const ctx = new Context(
      io,
      { api: 'http://example.test', token: undefined, project: undefined, configPath: '/tmp/config' },
      { path: ['config', 'set'], options: {}, write: true } as unknown as Command,
      { why: 'Document why this config changed.' },
      {},
    );
    await ctx.call('getConfig');
    expect(decodeCallContext(headers?.get(CALL_CONTEXT_HEADER) ?? undefined).why).toBe(
      'Document why this config changed.',
    );
  });
});
