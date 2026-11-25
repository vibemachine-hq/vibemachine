// MCP config rendering (task 40): exactly the enabled servers, per provider, secrets only via env.
import { describe, expect, it } from 'vitest';
import { renderMcpConfig, type McpServerSpec } from './mcp.js';

const both = ['claude', 'codex'];
const servers: McpServerSpec[] = [
  { name: 'context7', transport: 'stdio', command: 'context7-mcp', args: [], env: {}, providers: both },
  {
    name: 'gitea',
    transport: 'stdio',
    command: 'gitea-mcp',
    args: ['-t', 'stdio'],
    env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
    providers: both,
  },
  { name: 'deepwiki', transport: 'http', url: 'https://mcp.deepwiki.com/mcp', args: [], env: {}, providers: both },
  { name: 'fetch', transport: 'stdio', command: 'mcp-server-fetch', args: [], env: {}, providers: ['codex'] },
  { name: 'legacy', transport: 'sse', url: 'https://example.com/sse', args: [], env: {}, providers: both },
];
const runEnv = { VIBEM_GITEA_URL: 'http://gitea:3000', VIBEM_GIT_TOKEN: 'tok-secret-123' };

describe('renderMcpConfig', () => {
  it('claude: .mcp.json with the enabled servers; secret values only in the returned env', () => {
    const r = renderMcpConfig('claude', servers, runEnv);
    expect(r.format).toBe('json');
    expect(r.servers).toEqual(['context7', 'gitea', 'deepwiki', 'legacy']);
    expect(r.skipped).toEqual([{ name: 'fetch', reason: 'not for claude' }]);
    expect(JSON.parse(r.content)).toEqual({
      mcpServers: {
        context7: { type: 'stdio', command: 'context7-mcp', args: [], env: {} },
        gitea: {
          type: 'stdio',
          command: 'gitea-mcp',
          args: ['-t', 'stdio'],
          env: { GITEA_HOST: '${GITEA_HOST}', GITEA_ACCESS_TOKEN: '${GITEA_ACCESS_TOKEN}' },
        },
        deepwiki: { type: 'http', url: 'https://mcp.deepwiki.com/mcp' },
        legacy: { type: 'sse', url: 'https://example.com/sse' },
      },
    });
    expect(r.content).not.toContain('tok-secret-123');
    expect(r.env).toEqual({ GITEA_HOST: 'http://gitea:3000', GITEA_ACCESS_TOKEN: 'tok-secret-123' });
  });

  it('codex: config.toml [mcp_servers.*] with env_vars; sse and claude-only servers skipped', () => {
    const r = renderMcpConfig('codex', servers, runEnv);
    expect(r.format).toBe('toml');
    expect(r.servers).toEqual(['context7', 'gitea', 'deepwiki', 'fetch']);
    expect(r.skipped).toEqual([{ name: 'legacy', reason: 'codex supports stdio and streamable http only' }]);
    expect(r.content).toBe(
      [
        '# VibeMachine: MCP servers of this run (generated; secrets come from the env, see env_vars).',
        '',
        '[mcp_servers.context7]',
        'command = "context7-mcp"',
        'args = []',
        '',
        '[mcp_servers.gitea]',
        'command = "gitea-mcp"',
        'args = ["-t", "stdio"]',
        'env_vars = ["GITEA_HOST", "GITEA_ACCESS_TOKEN"]',
        '',
        '[mcp_servers.deepwiki]',
        'url = "https://mcp.deepwiki.com/mcp"',
        '',
        '[mcp_servers.fetch]',
        'command = "mcp-server-fetch"',
        'args = []',
        '',
      ].join('\n'),
    );
    expect(r.content).not.toContain('tok-secret-123');
  });

  it('skips servers whose env references are missing, references outside env, bad names and env clashes', () => {
    const r = renderMcpConfig(
      'claude',
      [
        servers[1]!,
        { name: 'bad name', transport: 'stdio', command: 'x', args: [], env: {}, providers: both },
        { name: 'argref', transport: 'stdio', command: 'x', args: ['--token', '${T}'], env: {}, providers: both },
        { name: 'a', transport: 'stdio', command: 'a', args: [], env: { K: 'one' }, providers: both },
        { name: 'b', transport: 'stdio', command: 'b', args: [], env: { K: 'two' }, providers: both },
        { name: 'nocmd', transport: 'stdio', args: [], env: {}, providers: both },
      ],
      { VIBEM_GITEA_URL: 'http://gitea:3000' },
    );
    expect(r.servers).toEqual(['a']);
    expect(r.skipped).toEqual([
      { name: 'gitea', reason: 'needs VIBEM_GIT_TOKEN in the run env' },
      { name: 'bad name', reason: 'invalid server name' },
      { name: 'argref', reason: 'references are only allowed in env' },
      { name: 'b', reason: 'env K conflicts with another server' },
      { name: 'nocmd', reason: 'stdio server without command' },
    ]);
  });

  it('renders an empty config when nothing is enabled', () => {
    expect(JSON.parse(renderMcpConfig('claude', [], {}).content)).toEqual({ mcpServers: {} });
    expect(renderMcpConfig('codex', [], {}).servers).toEqual([]);
  });
});
