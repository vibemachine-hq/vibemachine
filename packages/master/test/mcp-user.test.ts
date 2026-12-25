// Owner-defined MCP servers (task 136): CRUD with validation, project-only entries, secret references (never plain
// secrets in the catalog), import of Claude .mcp.json and Codex config.toml with secrets moved to the vault, and the
// session env a run's MCP servers need.
import type { McpImportResult, McpServer, ProjectMcp, Secret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { McpService, parseMcpImport } from '../src/mcp/index.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { randomBytes } from 'node:crypto';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let vault: SecretVault;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  // As in the real master: the vault's values are taken out of request bodies.
  const redactor = new Redactor();
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32), redactor });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    redactor,
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}`, ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, text: res.body };
}

const sentry = {
  name: 'sentry',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@sentry/mcp-server@0.20.0'],
  install: { kind: 'npx', package: '@sentry/mcp-server', version: '0.20.0' },
  env: { SENTRY_ACCESS_TOKEN: '{{secret:SENTRY_TOKEN}}', SENTRY_HOST: 'sentry.example.com' },
  default_modes: ['dev'],
  tool_allowlist: ['list_issues'],
  notes: 'read-only token',
};

describe('owner-defined MCP servers (task 136)', () => {
  it('creates, patches (If-Match) and deletes; built-ins can be disabled but not changed or removed', async () => {
    // The referenced secret must exist.
    const missing = await call<{ error: { message: string } }>('POST', '/mcp', sentry);
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toMatch(/secret SENTRY_TOKEN is not in the vault/);
    vault.put({ name: 'SENTRY_TOKEN', value: 'sntrys_value_123456', project_ids: [] });
    const created = await call<McpServer>('POST', '/mcp', sentry);
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      name: 'sentry',
      scope: 'global',
      project_id: null,
      builtin: false,
      enabled: true,
      version: 1,
      install: { kind: 'npx', version: '0.20.0' },
      tool_allowlist: ['list_issues'],
    });
    expect(created.text).not.toContain('sntrys_value_123456');
    expect((await call('POST', '/mcp', sentry)).status).toBe(409);

    const stale = await call('PATCH', '/mcp/sentry', { enabled: false }, { 'if-match': '"7"' });
    expect(stale.status).toBe(409);
    const patched = await call<McpServer>('PATCH', '/mcp/sentry', { enabled: false }, { 'if-match': '"1"' });
    expect(patched.body).toMatchObject({ enabled: false, version: 2 });

    expect((await call('PATCH', '/mcp/context7', { enabled: false })).status).toBe(200);
    const fixed = await call<{ error: { message: string } }>('PATCH', '/mcp/context7', { command: 'other' });
    expect(fixed.status).toBe(400);
    expect(fixed.body.error.message).toMatch(/command of a built-in/);
    expect((await call('DELETE', '/mcp/context7')).status).toBe(409);
    expect((await call('DELETE', '/mcp/sentry')).status).toBe(200);
    expect((await call('GET', '/mcp/sentry')).status).toBe(404);
  });

  it('refuses plain secrets and transport mismatches with every problem listed', async () => {
    const res = await call<{ error: { message: string } }>('POST', '/mcp', {
      name: 'leaky',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      command: 'x',
      headers: { Authorization: 'Bearer abcdefghijklmnop', 'X-Plain': 'ok' },
      env: { GITHUB: 'ghp_abcdefghijklmnopqrstuvwxyz0123' },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/http servers have no command or args/);
    expect(res.body.error.message).toMatch(/headers.Authorization looks like a secret/);
    expect(res.body.error.message).toMatch(/env.GITHUB looks like a secret/);
    expect(res.text).not.toContain('abcdefghijklmnop');
    const stdio = await call<{ error: { message: string } }>('POST', '/mcp', { name: 'nocmd', transport: 'stdio' });
    expect(stdio.body.error.message).toMatch(/stdio servers need a command/);
    expect((await call('POST', '/mcp', { name: 'Bad Name', transport: 'stdio', command: 'x' })).status).toBe(400);
    const unpinned = await call<{ error: { message: string } }>('POST', '/mcp', {
      name: 'unpinned',
      transport: 'stdio',
      command: 'npx',
      install: { kind: 'npx', package: 'x-mcp' },
    });
    expect(unpinned.body.error.message).toMatch(/pinned version/);
    // Binary installs (task 291): https URL templates and a sha256 or checksums file are required.
    const unverified = await call<{ error: { message: string } }>('POST', '/mcp', {
      name: 'bin',
      transport: 'stdio',
      command: 'bin-mcp',
      install: { kind: 'binary', package: 'http://example.com/{version}/bin_{arch}', version: '1.0.0' },
    });
    expect(unverified.status).toBe(400);
    expect(unverified.body.error.message).toMatch(/package must be an https URL template/);
    expect(unverified.body.error.message).toMatch(/needs sha256 \(per arch\) or a checksums URL/);
    const ok = await call<{ install: unknown }>('POST', '/mcp', {
      name: 'bin',
      transport: 'stdio',
      command: 'bin-mcp',
      install: {
        kind: 'binary',
        package: 'https://example.com/v{version}/bin_{arch}.tar.gz',
        version: '1.0.0',
        arch: { amd64: 'x86_64' },
        sha256: { arm64: 'a'.repeat(64) },
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.install).toMatchObject({
      kind: 'binary',
      arch: { amd64: 'x86_64' },
      sha256: { arm64: 'a'.repeat(64) },
    });
  });

  it('project-only entries and disabled entries are reported as disabled; other projects never get them', async () => {
    const alpha = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    db.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const own = await call<McpServer>('POST', '/mcp', {
      name: 'alpha-db',
      transport: 'stdio',
      command: 'postgres-mcp',
      project: 'alpha',
    });
    expect(own.body).toMatchObject({ scope: 'project', project_id: alpha.id });
    for (const slug of ['alpha', 'beta']) {
      await call('PATCH', `/projects/${slug}/config`, { mcp: { dev: ['context7', 'alpha-db'] } });
    }
    const a = await call<ProjectMcp>('GET', '/projects/alpha/mcp?mode=dev');
    expect(a.body.servers.map((s) => s.name)).toEqual(['context7', 'alpha-db']);
    const b = await call<ProjectMcp>('GET', '/projects/beta/mcp?mode=dev');
    expect(b.body.servers.map((s) => s.name)).toEqual(['context7']);
    expect(b.body.disabled).toEqual(['alpha-db']);
    await call('PATCH', '/mcp/context7', { enabled: false });
    expect((await call<ProjectMcp>('GET', '/projects/alpha/mcp?mode=dev')).body.disabled).toEqual(['context7']);
    const filtered = await call<{ items: McpServer[] }>(
      'GET',
      `/mcp?filter[scope]=project&filter[project_id]=${alpha.id}`,
    );
    expect(filtered.body.items.map((m) => m.name)).toEqual(['alpha-db']);
  });

  it('a run gets exactly the vault secrets its MCP servers reference', async () => {
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    vault.put({ name: 'SENTRY_TOKEN', value: 'sntrys_value_123456', project_ids: [] });
    vault.put({ name: 'UNUSED', value: 'unused-value-1234', project_ids: [] });
    await call('POST', '/mcp', sentry);
    await call('PATCH', '/projects/demo/config', { mcp: { dev: ['sentry'], test: [] } });
    const mcp = new McpService({ repos: db.repos, vault });
    expect(mcp.sessionSecrets({ project_id: project.id, mode: 'dev', provider: 'claude' })).toEqual({
      SENTRY_TOKEN: 'sntrys_value_123456',
    });
    expect(mcp.sessionSecrets({ project_id: project.id, mode: 'test', provider: 'claude' })).toEqual({});
    expect(mcp.sessionSecrets({ project_id: project.id, mode: 'controller', provider: 'claude' })).toEqual({});
  });
});

describe('MCP import (task 136)', () => {
  const claudeJson = JSON.stringify({
    mcpServers: {
      Sentry: {
        command: 'npx',
        args: ['-y', '@sentry/mcp-server'],
        env: { SENTRY_ACCESS_TOKEN: 'sntrys_literal_secret_value', SENTRY_HOST: 'sentry.io' },
      },
      linear: {
        type: 'http',
        url: 'https://mcp.linear.app/mcp',
        headers: { Authorization: 'Bearer lin_api_abcdef123' },
      },
      context7: { command: 'context7-mcp' },
      weird: { type: 'websocket', url: 'wss://x' },
    },
  });

  it('dry run previews: secrets replaced by vault references, nothing stored; then the real import stores them', async () => {
    const preview = await call<McpImportResult>('POST', '/mcp/import', { text: claudeJson });
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('sntrys_literal_secret_value');
    expect(preview.text).not.toContain('lin_api_abcdef123');
    expect(preview.body).toMatchObject({ format: 'claude', dry_run: true, created: [] });
    expect(preview.body.servers.map((s) => s.name)).toEqual(['sentry', 'linear']);
    expect(preview.body.servers[0]!.env).toEqual({
      SENTRY_ACCESS_TOKEN: '{{secret:MCP_SENTRY_SENTRY_ACCESS_TOKEN}}',
      SENTRY_HOST: 'sentry.io',
    });
    expect(preview.body.servers[1]!.headers).toEqual({ Authorization: 'Bearer {{secret:MCP_LINEAR_AUTHORIZATION}}' });
    expect(preview.body.secrets).toEqual([
      { server: 'sentry', field: 'env.SENTRY_ACCESS_TOKEN', secret: 'MCP_SENTRY_SENTRY_ACCESS_TOKEN' },
      { server: 'linear', field: 'headers.Authorization', secret: 'MCP_LINEAR_AUTHORIZATION' },
    ]);
    expect(preview.body.skipped).toEqual([
      { name: 'weird', reason: 'unsupported type websocket' },
      { name: 'context7', reason: 'a built-in server has this name' },
    ]);
    expect(vault.list()).toEqual([]);
    expect((await call('GET', '/mcp/sentry')).status).toBe(404);

    const done = await call<McpImportResult>('POST', '/mcp/import', { text: claudeJson, dry_run: false });
    expect(done.body.created).toEqual(['sentry', 'linear']);
    expect(vault.reveal('MCP_SENTRY_SENTRY_ACCESS_TOKEN')).toBe('sntrys_literal_secret_value');
    expect(vault.reveal('MCP_LINEAR_AUTHORIZATION')).toBe('lin_api_abcdef123');
    const secrets = await call<{ items: Secret[] }>('GET', '/secrets');
    expect(secrets.text).not.toContain('lin_api_abcdef123');
    const again = await call<McpImportResult>('POST', '/mcp/import', { text: claudeJson, dry_run: false });
    expect(again.body.created).toEqual([]);
    expect(again.body.skipped.map((s) => s.reason)).toContain('exists (import with replace to overwrite)');
    const replaced = await call<McpImportResult>('POST', '/mcp/import', {
      text: claudeJson,
      dry_run: false,
      replace: true,
    });
    expect(replaced.body.created).toEqual(['sentry', 'linear']);
  });

  describe('stored secrets (VM-2321)', () => {
    const SECRET = 'MCP_TRACKER_TRACKER_TOKEN';
    const snippet = (token: string, more: Record<string, unknown> = {}) =>
      JSON.stringify({ mcpServers: { tracker: { command: 'tracker-mcp', env: { TRACKER_TOKEN: token } }, ...more } });
    const docs = { docs: { command: 'docs-mcp', env: { DOCS_TOKEN: 'fake-docs-credential-0001' } } }; // secret-scan: allow (fake)
    const load = async (text: string, opts: Record<string, unknown> = {}) => {
      const res = await call<McpImportResult>('POST', '/mcp/import', { text, dry_run: false, ...opts });
      expect(res.status, res.text).toBe(200);
      return res.body;
    };
    const tokenOf = async (name: string) =>
      Object.values((await call<McpServer>('GET', `/mcp/${name}`)).body.env ?? {})[0];

    it('a skipped server keeps its credential and its projects, and is not listed as moving a secret', async () => {
      const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
      await load(snippet('fake-real-credential-0001'), { project: 'shop' });
      const again = await load(
        snippet('YOUR_TRACKER_TOKEN', { ...docs, broken: { command: '', env: { A_TOKEN: 'x1' } } }),
      );
      expect(again.created).toEqual(['docs']);
      expect(again.skipped.map((s) => s.name)).toEqual(['tracker', 'broken']);
      expect(again.secrets).toEqual([{ server: 'docs', field: 'env.DOCS_TOKEN', secret: 'MCP_DOCS_DOCS_TOKEN' }]);
      expect(vault.reveal(SECRET)).toBe('fake-real-credential-0001');
      expect(vault.list().map((s) => [s.name, s.project_ids])).toEqual([
        ['MCP_DOCS_DOCS_TOKEN', []],
        [SECRET, [shop]],
      ]);
    });

    it('replace rotates the secret the import created; it keeps its projects', async () => {
      const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
      await load(snippet('fake-real-credential-0001'), { project: 'shop' });
      const next = await load(snippet('fake-real-credential-0002'), { replace: true });
      expect(next.secrets.map((s) => s.secret)).toEqual([SECRET]);
      expect(vault.reveal(SECRET)).toBe('fake-real-credential-0002');
      expect(vault.list().map((s) => [s.name, s.project_ids])).toEqual([[SECRET, [shop]]]);
    });

    it('a secret made by hand is never overwritten: preview and import name a new one', async () => {
      const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
      vault.put({ name: SECRET, value: 'fake-made-by-hand-0001', project_ids: [shop] }); // secret-scan: allow (fake)
      const text = snippet('fake-from-snippet-0001');
      const preview = await load(text, { dry_run: true });
      expect(preview.secrets.map((s) => s.secret)).toEqual([`${SECRET}_2`]);
      expect(vault.list()).toHaveLength(1);
      const done = await load(text);
      expect({ servers: done.servers, secrets: done.secrets }).toEqual({
        servers: preview.servers,
        secrets: preview.secrets,
      });
      expect(await tokenOf('tracker')).toBe(`{{secret:${SECRET}_2}}`);
      expect(vault.reveal(SECRET)).toBe('fake-made-by-hand-0001');
      expect(vault.get(SECRET)!.project_ids).toEqual([shop]);
      expect(vault.reveal(`${SECRET}_2`)).toBe('fake-from-snippet-0001');
    });

    it('two keys and two servers never share a new name; a server named twice counts once', async () => {
      const text = JSON.stringify({
        a: { url: 'https://a.example.com/mcp', headers: { 'X-Token': 'fake-a-1', X_Token: 'fake-a-2' } },
        'a-x': { command: 'x', env: { TOKEN: 'fake-a-3' } },
        A: { command: 'y' },
      });
      const preview = await load(text, { dry_run: true });
      expect(preview.secrets.map((s) => s.secret)).toEqual(['MCP_A_X_TOKEN', 'MCP_A_X_TOKEN_2', 'MCP_A_X_TOKEN_3']);
      expect(preview.skipped).toEqual([{ name: 'a', reason: 'named twice in the snippet (the first one counts)' }]);
      const done = await load(text);
      expect(done.secrets).toEqual(preview.secrets);
      expect(done.secrets.map((s) => vault.reveal(s.secret))).toEqual(['fake-a-1', 'fake-a-2', 'fake-a-3']);
    });

    it('only the owner stores values: a global controller gets 403 and nothing is imported; without values it may', async () => {
      const ctl = new TokenService({ repos: db.repos }).create({ scope: 'controller:global' }).secret;
      const asCtl = async (text: string) => {
        const auth = { authorization: `Bearer ${ctl}` };
        const body = { text, dry_run: false };
        const first = await call<{ error?: { details?: { inbox_item_id?: string } } }>(
          'POST',
          '/mcp/import',
          body,
          auth,
        );
        const id = first.body.error?.details?.inbox_item_id;
        if (!id) return first.status;
        await call('POST', `/inbox/${id}/answer`, { option: 'approve' });
        return (await call('POST', '/mcp/import', body, { ...auth, 'x-vibem-confirm': id })).status;
      };
      const plain = { plain: { command: 'plain-mcp', env: { HOST: 'example.com' } } };
      expect(await asCtl(JSON.stringify({ ...plain, ...docs }))).toBe(403);
      expect(vault.list()).toEqual([]);
      expect((await call('GET', '/mcp/plain')).status).toBe(404);
      expect(await asCtl(JSON.stringify(plain))).toBe(200);
      expect((await call('GET', '/mcp/plain')).status).toBe(200);
    });
  });

  describe('values the vault already knows (VM-2870)', () => {
    const KNOWN = 'fake-known-credential-0001'; // secret-scan: allow (fake)
    const NAME = 'MCP_TRACKER_TRACKER_TOKEN';
    const load = (servers: object | string, opts: object = {}, headers: Record<string, string> = {}) =>
      call<McpImportResult>(
        'POST',
        '/mcp/import',
        {
          text: typeof servers === 'string' ? servers : JSON.stringify({ mcpServers: servers }),
          dry_run: false,
          ...opts,
        },
        headers,
      );
    const tracker = { tracker: { command: 'tracker-mcp', env: { TRACKER_TOKEN: KNOWN } } };

    it('the same snippet again with replace keeps the credential', async () => {
      expect((await load(tracker)).body.created).toEqual(['tracker']);
      const again = await load(tracker, { replace: true });
      expect(again.body.created).toEqual(['tracker']);
      expect(again.text).not.toContain(KNOWN);
      expect(vault.reveal(NAME)).toBe(KNOWN);
      const toml = `[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\nhttp_headers = { X-Team = "${KNOWN}" }\n`;
      expect((await load(toml)).body.secrets).toEqual([
        { server: 'docs', field: 'headers.X-Team', secret: 'MCP_DOCS_X_TEAM' },
      ]);
      expect(vault.reveal('MCP_DOCS_X_TEAM')).toBe(KNOWN);
    });

    it('is a secret under any key, and nowhere else in the catalog or the answer', async () => {
      vault.put({ name: 'OTHER', value: KNOWN, project_ids: [] });
      const res = await load({
        a: { command: 'a-mcp', env: { WORKSPACE: KNOWN } },
        b: { type: 'http', url: `https://b.example.com/${KNOWN}` },
        [`${KNOWN} x`]: { command: 'c' },
        d: { type: KNOWN },
        e: { command: 'e-mcp', env: { MIXED: '${HOST}/' + KNOWN } },
      });
      expect(res.text).not.toContain(KNOWN);
      expect(res.body.created).toEqual(['a']);
      expect(res.body.servers[0]).toMatchObject({ env: { WORKSPACE: '{{secret:MCP_A_WORKSPACE}}' } });
      expect(vault.reveal('MCP_A_WORKSPACE')).toBe(KNOWN);
      expect(res.body.skipped.map((s) => s.name)).toEqual(['[REDACTED] x', 'd', 'b', 'e']);
      expect(res.body.skipped[3]!.reason).toMatch(/^env\.MIXED would hold \[REDACTED\]/);
      expect((await call('GET', '/mcp')).text).not.toContain(KNOWN);
    });

    it('a server that would hold [REDACTED] in its url, args, command, tools or a key is skipped (VM-2903)', async () => {
      vault.put({ name: 'OTHER', value: KNOWN, project_ids: [] });
      const servers = {
        url: { type: 'http', url: `https://mcp.example.com/${KNOWN}` },
        args: { command: 'x', args: ['--key', KNOWN], env: { MIXED: '${HOST}/' + KNOWN } },
        command: { command: `/opt/${KNOWN}/x` },
        env: { command: 'x', env: { [KNOWN]: '1' } },
        fine: { command: 'x', args: ['--stdio'] },
      };
      for (const dry_run of [true, false]) {
        const res = await load(servers, { dry_run });
        expect(res.text).not.toContain(KNOWN);
        expect(res.body.servers.map((s) => s.name)).toEqual(['fine']);
        const why = 'would hold [REDACTED]: a stored secret works only as an env or header value';
        expect(res.body.skipped).toEqual([
          { name: 'url', reason: `url ${why}` },
          { name: 'args', reason: expect.stringMatching(/^env\.MIXED would hold .*; args would hold /) },
          { name: 'command', reason: `command ${why}` },
          { name: 'env', reason: `an env name ${why}` },
        ]);
      }
      const toml = `[mcp_servers.tools]\ncommand = "x"\nenabled_tools = ["${KNOWN}"]\n`;
      expect((await load(toml)).body.skipped[0]!.reason).toMatch(/^tool_allowlist would hold/);
      expect((await call('GET', '/mcp')).text).not.toContain('[REDACTED]');
    });

    it('a snippet that does not parse does not quote it', async () => {
      vault.put({ name: 'OTHER', value: KNOWN, project_ids: [] });
      for (const text of [`{"mcpServers": ${KNOWN}}`, `[mcp_servers.x]\ncommand = ${KNOWN}\n`]) {
        const res = await load(text);
        expect(res.status).toBe(400);
        expect(res.text).not.toContain(KNOWN.slice(0, 10));
      }
    });

    it('a controller’s call shows and stores it nowhere', async () => {
      vault.put({ name: 'OTHER', value: KNOWN, project_ids: [] });
      const ctl = new TokenService({ repos: db.repos }).create({ scope: 'controller:global' }).secret;
      const res = await load(tracker, {}, { authorization: `Bearer ${ctl}` });
      expect(res.text).not.toContain(KNOWN);
      expect(JSON.stringify(db.repos.inbox.list({}))).not.toContain(KNOWN);
      expect(vault.list().map((s) => s.name)).toEqual(['OTHER']);
    });
  });

  it('parses Codex config.toml blocks (env tables, env_vars, bearer token var, enabled_tools)', () => {
    const toml = `
model = "gpt-5"   # other settings are ignored

[mcp_servers.github]
command = "github-mcp"
args = [
  "stdio", # comment inside an array
  "--read-only",
]
env_vars = ["GH_HOST"]
enabled_tools = ['list_issues', "get_issue"]

[mcp_servers.github.env]
GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123"

[mcp_servers."docs-search"]
url = "https://docs.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"
http_headers = { "X-Team" = "core" }

[mcp_servers.off]
command = "x"
enabled = false

[profiles.fast]
model = "o4-mini"
`;
    const parsed = parseMcpImport(toml);
    expect(parsed.format).toBe('codex');
    expect(parsed.servers).toEqual([
      {
        name: 'github',
        transport: 'stdio',
        command: 'github-mcp',
        args: ['stdio', '--read-only'],
        env: { GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwxyz0123', GH_HOST: '${GH_HOST}' },
        tool_allowlist: ['list_issues', 'get_issue'],
      },
      {
        name: 'docs-search',
        transport: 'http',
        url: 'https://docs.example.com/mcp',
        headers: { 'X-Team': 'core', Authorization: 'Bearer ${DOCS_TOKEN}' },
      },
    ]);
    expect(parsed.skipped).toEqual([{ name: 'off', reason: 'disabled in the source config' }]);
    expect(() => parseMcpImport('[mcp_servers.x]\ncommand = """multi"""')).toThrow(/line 2: multi-line strings/);
    expect(() => parseMcpImport('{not json')).toThrow(/not valid JSON/);
    expect(() => parseMcpImport('a = 1')).toThrow(/no \[mcp_servers/);
  });

  it('a ${VAR} naming a vault secret becomes a vault reference on import', async () => {
    vault.put({ name: 'DOCS_TOKEN', value: 'docs-token-value-1', project_ids: [] });
    const res = await call<McpImportResult>('POST', '/mcp/import', {
      text: '[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\nbearer_token_env_var = "DOCS_TOKEN"\n',
    });
    expect(res.body.servers[0]!.headers).toEqual({ Authorization: 'Bearer {{secret:DOCS_TOKEN}}' });
    expect(res.body.secrets).toEqual([]);
  });
});
