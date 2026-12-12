// CLI MCP commands (task 40): catalog list/show and the servers a project's mode gets.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string> = {}, stdin?: string) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem mcp', () => {
  it('ls, show, and ls --mode for a project', async () => {
    const ls = await vibem(['mcp', 'ls']);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out).toContain('fetch  stdio  mcp-server-fetch  codex only  built-in');
    expect(ls.out).toContain('deepwiki  http  https://mcp.deepwiki.com/mcp  built-in');
    const show = await vibem(['mcp', 'show', 'gitea']);
    expect(show.out).toContain('env: GITEA_HOST=${VIBEM_GITEA_URL}, GITEA_ACCESS_TOKEN=${VIBEM_GIT_TOKEN}');
    m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const dev = await vibem(['mcp', 'ls', '--mode', 'dev'], { VIBEM_PROJECT: 'demo' });
    expect(dev.out.map((l) => l.split('  ')[0])).toEqual([
      'context7',
      'context: ~0 tokens of tool schemas per session (not checked yet: context7)',
      "gitea left out of the default list: the repo host is fake; its integration's MCP toggle adds its own server",
    ]);
    // Task 137: checks need a connected node.
    const check = await vibem(['mcp', 'check', 'gitea']);
    expect(check.code).toBe(1);
    expect(check.err.join('\n')).toMatch(/no node is connected/);
    expect((await vibem(['mcp', 'ls', '--mode', 'merge', '--project', 'demo'])).out).toEqual([
      '(no MCP servers for merge)',
    ]);
    expect((await vibem(['mcp', 'ls', '--mode', 'nightly', '--project', 'demo'])).code).toBe(2);
    expect((await vibem(['mcp', 'ls', '--provider', 'codex'])).code).toBe(2);
    expect((await vibem(['mcp', 'show', 'nope'])).code).toBe(1);
  });

  it('add, set, rm and import (task 136)', async () => {
    const add = await vibem([
      'mcp',
      'add',
      'docs',
      '--url',
      'https://docs.example.com/mcp',
      '--header',
      'X-Team=core',
      '--allow-tool',
      'search',
      '--modes',
      'dev',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out).toEqual(['added docs (http)']);
    const show = await vibem(['mcp', 'show', 'docs']);
    expect(show.out).toContain('headers: X-Team: core');
    // Each field once (task 255).
    expect(show.out.filter((l) => l.startsWith('providers:'))).toHaveLength(1);
    expect(show.out.filter((l) => l.startsWith('default modes:'))).toHaveLength(1);
    // --arg takes values starting with '-' (npx -y …), and stays in order (task 255).
    const npx = await vibem([
      'mcp',
      'add',
      'npxy',
      '--command',
      'npx',
      '--arg',
      '-y',
      '--arg',
      '@scope/pkg',
      '--arg',
      '--stdio',
    ]);
    expect(npx.code, npx.err.join('\n')).toBe(0);
    expect((await vibem(['mcp', 'show', 'npxy'])).out).toContain('command: npx -y @scope/pkg --stdio');
    expect((await vibem(['mcp', 'rm', 'npxy'])).code).toBe(0);
    expect(show.out).toContain('tools: search');
    // A literal secret is refused with the reason.
    const leak = await vibem(['mcp', 'set', 'docs', '--header', 'Authorization=Bearer abcdefghijklmnop']);
    expect(leak.code).toBe(1);
    expect(leak.err.join('\n')).toMatch(/looks like a secret: store it in the vault/);
    expect((await vibem(['mcp', 'set', 'docs', '--disable', '--if-version', '1'])).out).toEqual([
      'docs: version 2 (disabled)',
    ]);
    expect((await vibem(['mcp', 'ls'])).out).toContain('docs  http  https://docs.example.com/mcp  disabled');
    expect((await vibem(['mcp', 'set', 'docs'])).code).toBe(2);
    expect((await vibem(['mcp', 'add', 'x', '--install', 'npx-bad'])).code).toBe(2);
    expect((await vibem(['mcp', 'rm', 'docs'])).out).toEqual(['removed docs']);
    expect((await vibem(['mcp', 'rm', 'gitea'])).code).toBe(1);

    const json = JSON.stringify({
      mcpServers: { tracker: { command: 'tracker-mcp', env: { TRACKER_TOKEN: 'trk_live_0123456789' } } },
    });
    const preview = await vibem(['mcp', 'import', '-'], {}, json);
    expect(preview.out).toEqual([
      'would add  tracker  stdio',
      'secret  tracker  env.TRACKER_TOKEN -> MCP_TRACKER_TRACKER_TOKEN (not stored yet)',
      'dry run: nothing stored; repeat with --apply to import',
    ]);
    expect(preview.out.join('\n')).not.toContain('trk_live_0123456789');
    const applied = await vibem(['mcp', 'import', '-', '--apply'], {}, json);
    expect(applied.out[0]).toBe('added  tracker  stdio');
    expect((await vibem(['mcp', 'show', 'tracker'])).out).toContain(
      'env: TRACKER_TOKEN={{secret:MCP_TRACKER_TRACKER_TOKEN}}',
    );
  });

  it('set --name renames; the old name still resolves with a hint; built-ins keep theirs (VM-104)', async () => {
    expect((await vibem(['mcp', 'add', 'docs-a', '--url', 'https://docs.example.com/mcp'])).code).toBe(0);
    const r = await vibem(['mcp', 'set', 'docs-a', '--name', 'docs-b']);
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out.join('\n')).toMatch(/renamed docs-a → docs-b; docs-b: version \d+/);
    const old = await vibem(['mcp', 'show', 'docs-a']);
    expect(old.code).toBe(0);
    expect(old.out.join('\n')).toMatch(/mcp:\s+docs-b/);
    expect(old.err.join('\n')).toMatch(/MCP server docs-a was renamed to docs-b/);
    const builtin = await vibem(['mcp', 'set', 'context7', '--name', 'c7']);
    expect(builtin.code).not.toBe(0);
    expect(builtin.err.join('\n')).toMatch(/keeps its name/);
  });
});
