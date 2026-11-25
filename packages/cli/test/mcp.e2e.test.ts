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

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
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
    expect(dev.out.map((l) => l.split('  ')[0])).toEqual(['context7', 'gitea']);
    expect((await vibem(['mcp', 'ls', '--mode', 'merge', '--project', 'demo'])).out).toEqual([
      '(no MCP servers for merge)',
    ]);
    expect((await vibem(['mcp', 'ls', '--mode', 'nightly', '--project', 'demo'])).code).toBe(2);
    expect((await vibem(['mcp', 'ls', '--provider', 'codex'])).code).toBe(2);
    expect((await vibem(['mcp', 'show', 'nope'])).code).toBe(1);
  });
});
