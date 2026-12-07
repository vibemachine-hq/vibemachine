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
    // The same servers as `-c` overrides (task 292): no file in the account's CODEX_HOME.
    expect(r.overrides).toEqual([
      'mcp_servers.context7={ command = "context7-mcp", args = [] }',
      'mcp_servers.gitea={ command = "gitea-mcp", args = ["-t", "stdio"], env_vars = ["GITEA_HOST", "GITEA_ACCESS_TOKEN"] }',
      'mcp_servers.deepwiki={ url = "https://mcp.deepwiki.com/mcp" }',
      'mcp_servers.fetch={ command = "mcp-server-fetch", args = [] }',
    ]);
    expect(renderMcpConfig('claude', servers, runEnv).overrides).toEqual([]);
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

describe('renderMcpConfig: user servers (task 136)', () => {
  const user: McpServerSpec[] = [
    {
      name: 'sentry',
      transport: 'stdio',
      command: 'sentry-mcp',
      args: [],
      env: { SENTRY_TOKEN: '{{secret:SENTRY_TOKEN}}' },
      providers: both,
      tool_allowlist: ['list_issues', 'get_issue'],
    },
    {
      name: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      args: [],
      env: {},
      headers: { Authorization: 'Bearer {{secret:LINEAR_KEY}}', 'X-Team': 'core', 'X-Org': '{{secret:LINEAR_ORG}}' },
      providers: both,
    },
  ];
  const env = { SENTRY_TOKEN: 'sntrys-value-1', LINEAR_KEY: 'lin-api-value-2', LINEAR_ORG: 'org-3' };

  it('claude: secret refs become ${NAME} in the file, values only in env; headers kept; allowlist as allowed_tools', () => {
    const r = renderMcpConfig('claude', user, env);
    expect(r.servers).toEqual(['sentry', 'linear']);
    expect(JSON.parse(r.content).mcpServers).toEqual({
      sentry: { type: 'stdio', command: 'sentry-mcp', args: [], env: { SENTRY_TOKEN: '${SENTRY_TOKEN}' } },
      linear: {
        type: 'http',
        url: 'https://mcp.linear.app/mcp',
        headers: { Authorization: 'Bearer ${LINEAR_KEY}', 'X-Team': 'core', 'X-Org': '${LINEAR_ORG}' },
      },
    });
    for (const v of Object.values(env)) expect(r.content).not.toContain(v);
    expect(r.env).toEqual(env);
    expect(r.allowed_tools).toEqual(['mcp__sentry__list_issues', 'mcp__sentry__get_issue']);
  });

  it('codex: bearer_token_env_var, env_http_headers, http_headers and enabled_tools', () => {
    const r = renderMcpConfig('codex', user, env);
    expect(r.content).toContain('[mcp_servers.sentry]\ncommand = "sentry-mcp"\nargs = []\nenv_vars = ["SENTRY_TOKEN"]');
    expect(r.content).toContain('enabled_tools = ["list_issues", "get_issue"]');
    expect(r.content).toContain('bearer_token_env_var = "LINEAR_KEY"');
    expect(r.content).toContain('http_headers = { "X-Team" = "core" }');
    expect(r.content).toContain('env_http_headers = { "X-Org" = "LINEAR_ORG" }');
    for (const v of Object.values(env)) expect(r.content).not.toContain(v);
    expect(r.allowed_tools).toEqual([]);
    expect(r.overrides.find((o) => o.startsWith('mcp_servers.linear='))).toContain(
      'bearer_token_env_var = "LINEAR_KEY"',
    );
    expect(r.overrides.join('\n')).toContain('enabled_tools = ["list_issues", "get_issue"]');
    for (const v of Object.values(env)) expect(r.overrides.join('\n')).not.toContain(v);
  });

  it('opencode (VM-1154): inline mcp/tools objects, {env:X} references, allowlist as tools globs', () => {
    const r = renderMcpConfig('opencode', [...user, { ...servers[3]!, providers: ['codex'] }], env);
    // `providers` picks between Claude and Codex: opencode takes every server.
    expect(r.servers).toEqual(['sentry', 'linear', 'fetch']);
    expect(r.format).toBe('json');
    expect(r.opencode).toEqual({
      mcp: {
        sentry: {
          type: 'local',
          command: ['sentry-mcp'],
          environment: { SENTRY_TOKEN: '{env:SENTRY_TOKEN}' },
          enabled: true,
        },
        linear: {
          type: 'remote',
          url: 'https://mcp.linear.app/mcp',
          headers: { Authorization: 'Bearer {env:LINEAR_KEY}', 'X-Team': 'core', 'X-Org': '{env:LINEAR_ORG}' },
          enabled: true,
        },
        fetch: { type: 'local', command: ['mcp-server-fetch'], enabled: true },
      },
      // The last matching key wins: everything of sentry off, then its allowed tools on.
      tools: { 'sentry_*': false, sentry_list_issues: true, sentry_get_issue: true },
    });
    expect(Object.keys(r.opencode!.tools)).toEqual(['sentry_*', 'sentry_list_issues', 'sentry_get_issue']);
    expect(JSON.parse(r.content)).toEqual(r.opencode);
    for (const v of Object.values(env)) expect(r.content).not.toContain(v);
    expect(r.env).toEqual(env);
    expect(r.allowed_tools).toEqual([]);
    expect(r.overrides).toEqual([]);
    expect(renderMcpConfig('claude', user, env).opencode).toBeNull();
    // A missing secret skips the server as for the other CLIs.
    expect(renderMcpConfig('opencode', user, { SENTRY_TOKEN: 'x' }).skipped).toEqual([
      { name: 'linear', reason: 'needs LINEAR_KEY in the run env' },
    ]);
  });

  it('skips a server whose secret is missing, mixed references Codex cannot express and bad headers', () => {
    expect(renderMcpConfig('claude', user, { SENTRY_TOKEN: 'x' }).skipped).toEqual([
      { name: 'linear', reason: 'needs LINEAR_KEY in the run env' },
    ]);
    const mixed: McpServerSpec = { ...user[1]!, headers: { 'X-Key': 'key=${LINEAR_KEY}' } };
    expect(renderMcpConfig('codex', [mixed], env).skipped[0]?.reason).toMatch(/codex cannot use header X-Key/);
    expect(renderMcpConfig('claude', [mixed], env).servers).toEqual(['linear']);
    const bad: McpServerSpec = { ...user[1]!, headers: { 'X-A': 'a\r\nInjected: 1' } };
    expect(renderMcpConfig('claude', [bad], env).skipped[0]?.reason).toBe('invalid header X-A');
  });
});
