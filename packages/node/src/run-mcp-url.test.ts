// "MCP for agents" (task VM-821): the master sends integration MCP servers with a `${VIBEM_API}` URL prefix; the node
// puts the master URL as the run reaches it there, and the session token stays a header reference.
import { describe, expect, it } from 'vitest';
import { masterRelativeUrl, runMcpConfig } from './runs.js';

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
