// "MCP for agents" (task VM-821): the master sends integration MCP servers with a `${VIBEM_API}` URL prefix; the node
// puts the master URL as the run reaches it there, and the session token stays a header reference.
import { describe, expect, it } from 'vitest';
import { masterRelativeUrl, mcpSkippedDetail, runMcpConfig } from './runs.js';

describe('master-relative MCP URLs (VM-821)', () => {
  it('replaces a leading ${VIBEM_API} with the run env value; other URLs stay', () => {
    const env = { VIBEM_API: 'http://master.example.com:3100/' };
    expect(masterRelativeUrl('${VIBEM_API}/api/v1/integrations/X/mcp', env)).toBe(
      'http://master.example.com:3100/api/v1/integrations/X/mcp',
    );
    expect(masterRelativeUrl('https://mcp.example.com/mcp', env)).toBe('https://mcp.example.com/mcp');
    expect(masterRelativeUrl(null, env)).toBeNull();
    expect(masterRelativeUrl('${VIBEM_API}/x', {})).toBe('${VIBEM_API}/x');
  });

  it('renders the integration server for the provider with the master URL and the token reference', () => {
    const rendered = runMcpConfig(
      {
        provider: 'claude',
        mcp_servers: [
          {
            name: 'integration-hub',
            transport: 'http',
            command: null,
            args: [],
            url: '${VIBEM_API}/api/v1/integrations/01JZ0000000000000000000000/mcp',
            env: {},
            headers: { Authorization: 'Bearer ${VIBEM_TOKEN}' },
            tool_allowlist: [],
          },
        ],
      },
      { VIBEM_API: 'http://master.example.com:3100', VIBEM_TOKEN: 'run-token' },
    );
    expect(rendered?.skipped ?? []).toEqual([]);
    const text = JSON.stringify(rendered);
    expect(text).toContain('http://master.example.com:3100/api/v1/integrations/01JZ0000000000000000000000/mcp');
    expect(text).not.toContain('${VIBEM_API}');
  });
});

describe('MCP servers left out of a session (VM-2193)', () => {
  it('a server whose secret is missing is skipped and named in the run-log warning with the fix', () => {
    const rendered = runMcpConfig(
      {
        provider: 'claude',
        mcp_servers: [
          {
            name: 'sentry',
            transport: 'http',
            command: null,
            args: [],
            url: 'https://mcp.example.com/mcp',
            env: {},
            headers: { Authorization: 'Bearer {{secret:SENTRY_TOKEN}}' },
            providers: [],
          },
        ],
      } as never,
      {},
    );
    expect(rendered?.servers).toEqual([]);
    const detail = mcpSkippedDetail(rendered!.skipped);
    expect(detail).toBe(
      'MCP server left out of this session: sentry (needs SENTRY_TOKEN in the run env) — add the secret in ' +
        'Settings › Secrets or fix the server’s env/headers in Integrations › MCP',
    );
  });

  it('nothing skipped: no warning; other reasons without the secret hint', () => {
    expect(mcpSkippedDetail([])).toBeNull();
    expect(
      mcpSkippedDetail([
        { name: 'a', reason: 'env X conflicts with another server' },
        { name: 'b', reason: 'invalid header X-A' },
      ]),
    ).toBe('MCP servers left out of this session: a (env X conflicts with another server); b (invalid header X-A)');
  });
});
