// stdio MCP sidecars (task VM-1058): one memory-capped container per integration with the credential as a session
// secret, initialized once, ids mapped per caller, server requests refused, replaced on a changed spec, stopped when
// idle, restarted after an exit, and no credential in what goes back to the master.
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpSidecars, scrubSecrets, type McpSidecarSpec } from './mcp-sidecar.js';

const SECRET = 'sidecar-credential-0123456789';

const spec = (over: Partial<McpSidecarSpec> = {}): McpSidecarSpec => ({
  key: '01JINTEGRATION',
  name: 'sentry',
  command: 'npx',
  args: ['-y', 'mcp-server-x'],
  env: { REGION: 'eu' },
  secret_env: { MCP_TOKEN: SECRET },
  memory_mb: 256,
  idle_s: 600,
  ...over,
});

type Msg = { id?: number; method?: string; params?: { name?: string } };

/** A scripted stdio MCP server: answers initialize, tools/list and tools/call; one request goes back to the client. */
function server(opts: { initError?: boolean; askClient?: boolean } = {}) {
  return {
    hang: true,
    echo: (data: string): string[] => {
      const out: string[] = [];
      for (const line of data.split('\n').filter(Boolean)) {
        const m = JSON.parse(line) as Msg;
        if (m.id === undefined) continue;
        if (m.method === 'initialize') {
          out.push(
            JSON.stringify(
              opts.initError
                ? { jsonrpc: '2.0', id: m.id, error: { code: -1, message: `bad token ${SECRET}` } }
                : { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'x' } } },
            ),
          );
        } else if (m.method === 'tools/list') {
          out.push('server log line on stderr');
          out.push(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: {} }));
          out.push(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'search' }] } }));
        } else if (m.method === 'tools/call') {
          if (opts.askClient) out.push(JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'roots/list' }));
          out.push(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ text: m.params?.name }] } }));
        }
      }
      return out;
    },
  };
}

describe('MCP sidecars (VM-1058)', () => {
  afterEach(() => vi.useRealTimers());

  it('starts one capped container with the credential as a secret and initializes it once', async () => {
    const runtime = new FakeRuntime().script(server());
    const sidecars = new McpSidecars({ runtime, image: () => 'vibemachine-run:test', nodeId: 'N1' });
    const init = await sidecars.send(spec(), { jsonrpc: '2.0', id: 'a-1', method: 'initialize', params: {} }, 5000);
    expect(init).toEqual({
      jsonrpc: '2.0',
      id: 'a-1',
      result: { protocolVersion: '2025-06-18', serverInfo: { name: 'x' } },
    });
    expect(await sidecars.send(spec(), { jsonrpc: '2.0', method: 'notifications/initialized' }, 5000)).toBeNull();
    // A second caller with the same id space: its own ids come back.
    const [a, b] = await Promise.all([
      sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 5000),
      sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search' } }, 5000),
    ]);
    expect(a).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'search' }] } });
    expect(b).toEqual({ jsonrpc: '2.0', id: 1, result: { content: [{ text: 'search' }] } });
    // A second initialize is answered from the first one, not sent again.
    await sidecars.send(spec(), { jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }, 5000);

    expect(runtime.started).toHaveLength(1);
    const started = runtime.started[0]!;
    expect(started.image).toBe('vibemachine-run:test');
    expect(started.argv).toEqual(['npx', '-y', 'mcp-server-x']);
    expect(started.env).toEqual({ REGION: 'eu' });
    expect(JSON.stringify(started.env)).not.toContain(SECRET);
    expect(started.secretEnv).toEqual({ MCP_TOKEN: SECRET });
    expect(started.stdinOpen).toBe(true);
    expect(started.limits).toMatchObject({ memoryMb: 256 });
    expect(started.labels).toMatchObject({
      'vibem.kind': 'mcp_sidecar',
      'vibem.node': 'N1',
      'vibem.mcp_sidecar': '01JINTEGRATION',
    });
    const written = runtime.input.get('fake-1')!.data.map((d) => JSON.parse(d) as Msg);
    expect(written.filter((m) => m.method === 'initialize')).toHaveLength(1);
    expect(written.filter((m) => m.method === 'notifications/initialized')).toHaveLength(1);
    expect(new Set(written.filter((m) => m.id !== undefined).map((m) => m.id)).size).toBe(
      written.filter((m) => m.id !== undefined).length,
    );
  });

  it('refuses requests the server sends to the client', async () => {
    const runtime = new FakeRuntime().script(server({ askClient: true }));
    const sidecars = new McpSidecars({ runtime, image: () => 'img' });
    await sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x' } }, 5000);
    const written = runtime.input.get('fake-1')!.data.map((d) => JSON.parse(d) as Msg & { error?: { code: number } });
    expect(written.find((m) => (m as { id?: unknown }).id === 'srv-1')?.error?.code).toBe(-32601);
  });

  it('replaces the container when the spec changes (a rotated credential)', async () => {
    const runtime = new FakeRuntime().script(server()).script(server());
    const sidecars = new McpSidecars({ runtime, image: () => 'img' });
    await sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 5000);
    await sidecars.send(spec({ idle_s: 30 }), { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 5000);
    expect(runtime.started).toHaveLength(1);
    await sidecars.send(
      spec({ secret_env: { MCP_TOKEN: 'rotated-credential-99' } }),
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      5000,
    );
    expect(runtime.started).toHaveLength(2);
    expect((await runtime.list()).map((i) => i.state)).toEqual(['exited', 'running']);
  });

  it('starts again after the server exited and stops idle or on request', async () => {
    const runtime = new FakeRuntime().script(server()).script(server());
    const sidecars = new McpSidecars({ runtime, image: () => 'img' });
    await sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 5000);
    runtime.exit(1, 'fake-1');
    await vi.waitFor(() => expect(sidecars.keys()).toEqual([]));
    await sidecars.send(spec(), { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 5000);
    expect(runtime.started).toHaveLength(2);
    expect(await sidecars.stop('01JINTEGRATION')).toBe(true);
    expect(await sidecars.stop('01JINTEGRATION')).toBe(false);
    expect((await runtime.list()).every((i) => i.state === 'exited')).toBe(true);

    vi.useFakeTimers();
    const idle = new McpSidecars({ runtime: new FakeRuntime().script(server()), image: () => 'img' });
    await idle.send(spec({ idle_s: 10 }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 5000);
    expect(idle.keys()).toEqual(['01JINTEGRATION']);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(idle.keys()).toEqual([]);
  });

  it('reports a failed start without the credential and frees the key', async () => {
    const runtime = new FakeRuntime().script(server({ initError: true }));
    const sidecars = new McpSidecars({ runtime, image: () => 'img' });
    const err = await sidecars
      .send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 5000)
      .catch((e: Error) => e);
    expect(String(err)).toContain('initialize failed');
    expect(String(err)).not.toContain(SECRET);
    expect(sidecars.keys()).toEqual([]);
  });

  it('times out a request the server never answers', async () => {
    const runtime = new FakeRuntime().script({
      hang: true,
      echo: (d) => {
        const m = JSON.parse(d) as Msg;
        return m.method === 'initialize' ? [JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })] : [];
      },
    });
    const sidecars = new McpSidecars({ runtime, image: () => 'img' });
    await expect(sidecars.send(spec(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 50)).rejects.toThrow(
      /did not answer tools\/list in time/,
    );
  });

  it('scrubs secret values', () => {
    expect(scrubSecrets(`token ${SECRET} end`, { T: SECRET, S: 'abc' })).toBe('token *** end');
    // A value that contains another is replaced whole, in any order (VM-2452).
    expect(scrubSecrets(`a-${SECRET}-b`, { T: SECRET, L: `a-${SECRET}-b` })).toBe('***');
  });
});
