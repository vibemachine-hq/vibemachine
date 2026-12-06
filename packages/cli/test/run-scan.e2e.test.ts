// `vibem run log --tools|--errors|--grep|--tail` and `vibem run scan` (VM-811) against a real test master, on
// transcripts ingested from the adapters' recorded fixtures and a synthetic controller session.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTROLLER_LINES } from '../../shared/src/format/transcript-scan.test.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let ids: { claude: string; codex: string; controller: string; chat: string };
beforeAll(async () => {
  m = await startTestMaster();
  const node = m.db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = m.db.repos.projects.create({ slug: 'scan', name: 'Scan' });
  const at = '2026-12-06T10:00:00.000Z';
  const mk = (mode: string, provider: string, lines: string[]) => {
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode,
      node_id: node.id,
      provider,
      model: 'm',
      effort: 'low',
    } as never);
    // The transcript store redacts known secrets at ingestion, as for every run.
    m.app.transcripts!.ingest(
      node.id,
      run.id,
      lines.map((line, i) => ({ seq: i + 1, at, line, events: [] })),
    );
    return run.id;
  };
  const fixture = (p: string) =>
    readFileSync(new URL(`../../agent-adapters/test/fixtures/${p}`, import.meta.url), 'utf8')
      .split('\n')
      .filter(Boolean);
  ids = {
    claude: mk('dev', 'claude', fixture('claude/tool-call.jsonl')),
    codex: mk('dev', 'codex', fixture('codex/tool-call.jsonl')),
    controller: mk('controller', 'claude', CONTROLLER_LINES),
    chat: mk('chat', 'codex', fixture('codex/recorded-tool-call.jsonl')),
  };
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem run log filters (VM-811)', () => {
  it('--tools: one line per tool call from the raw lines (Claude and Codex)', async () => {
    const claude = await vibem(['run', 'log', ids.claude, '--tools']);
    expect(claude.code, claude.err.join('\n')).toBe(0);
    expect(claude.out).toEqual(['#2 Read  /workspace/note.txt  ok']);
    const codex = await vibem(['run', 'log', ids.codex, '--tools']);
    expect(codex.out).toEqual([
      expect.stringMatching(/^#\d+ Bash {2}cat note\.txt {2}ok$/),
      expect.stringMatching(/^#\d+ mcp__playwright__browser_navigate {2}http:\/\/localhost:3000 {2}ok$/),
      expect.stringMatching(/^#\d+ Edit {2}\/workspace\/answer\.txt {2}ok$/),
    ]);
    const json = JSON.parse((await vibem(['run', 'log', ids.codex, '--tools', '--json'])).out.join('\n')) as {
      provider: string;
      calls: { name: string; status: string }[];
    };
    expect(json.provider).toBe('codex');
    expect(json.calls.map((c) => `${c.name} ${c.status}`)).toEqual([
      'Bash ok',
      'mcp__playwright__browser_navigate ok',
      'Edit ok',
    ]);
  });

  it('--errors: failed calls with their first error line; secrets stay masked', async () => {
    const errors = await vibem(['run', 'log', ids.controller, '--errors']);
    expect(errors.code, errors.err.join('\n')).toBe(0);
    expect(errors.out).toEqual([
      expect.stringMatching(/^#\d+ Bash {2}vibem node show steamdeck {2}error: missing or unknown subcommand$/),
      expect.stringMatching(/^#\d+ Bash {2}vibem task ls --status ready,backlog {2}error: error: invalid value/),
      expect.stringMatching(/^#\d+ Bash {2}npm test {2}error: Error: expected 1 to be 2$/),
    ]);
    expect((await vibem(['run', 'log', ids.claude, '--errors'])).out).toEqual(['no failed tool calls']);
    const tools = (await vibem(['run', 'log', ids.controller, '--tools'])).out.join('\n');
    expect(tools).toMatch(/Bash {2}curl -s -H "Authorization: Bearer \S+" http:\/\/master\/api\/v1\/health {2}ok/);
    expect(tools).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('--grep and --tail filter the lines of any view', async () => {
    const grep = await vibem(['run', 'log', ids.controller, '--tools', '--grep', 'vibem (node|task) ls']);
    expect(grep.out).toHaveLength(4);
    expect((await vibem(['run', 'log', ids.controller, '--tools', '--tail', '2'])).out).toEqual([
      expect.stringContaining('curl -s'),
      expect.stringContaining('npm test'),
    ]);
    const raw = await vibem(['run', 'log', ids.claude, '--raw', '--grep', '"type":"result"', '--tail', '1']);
    expect(raw.out).toEqual([expect.stringMatching(/^#6 \{.*"type":"result"/)]);
    const json = JSON.parse(
      (await vibem(['run', 'log', ids.claude, '--raw', '--tail', '2', '--json'])).out.join('\n'),
    ) as {
      items: { seq: number }[];
    };
    expect(json.items.map((i) => i.seq)).toEqual([5, 6]);
    expect((await vibem(['run', 'log', ids.claude, '--grep', '('])).code).toBe(2);
    expect((await vibem(['run', 'log', ids.claude, '--tools', '--errors'])).code).toBe(2);
    expect((await vibem(['run', 'log', ids.claude, '--system', '--tail', '3'])).code).toBe(2);
  });
});

describe('vibem run scan (VM-811)', () => {
  it('scans the newest controller and chat runs by default, one run by id, --mode for others', async () => {
    const scan = await vibem(['run', 'scan']);
    expect(scan.code, scan.err.join('\n')).toBe(0);
    const text = scan.out.join('\n');
    expect(text).toContain(`${ids.controller}  controller  `);
    expect(text).toContain(`${ids.chat}  chat  `);
    expect(text).not.toContain(ids.claude);
    expect(text).toMatch(
      /12 tool calls \(Bash 9, with vibem 7; MCP 1; Skill 1\) {2}vibem errors 2 \(guessed 1\) {2}retries 2/,
    );
    expect(text).toMatch(/shell workarounds: .*poll-loop 1/);
    expect(text).toContain('total: 2 runs, 13 tool calls, 2 vibem errors, 2 retries');
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz');

    const one = JSON.parse((await vibem(['run', 'scan', ids.codex, '--json'])).out.join('\n')) as {
      runs: { id: string; provider: string; tools: Record<string, number> }[];
    };
    expect(one.runs).toHaveLength(1);
    expect(one.runs[0]).toMatchObject({ id: ids.codex, provider: 'codex', tools: { Bash: 1, Edit: 1 } });
    const dev = await vibem(['run', 'scan', '--mode', 'dev', '--project', 'scan', '--limit', '1']);
    expect(dev.out.filter((l) => /^\S{26} {2}dev/.test(l))).toHaveLength(1);
    expect((await vibem(['run', 'scan', '--mode', 'merge'])).out).toEqual(['no runs to scan']);
  });
});
