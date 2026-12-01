// sessions.prune on a node (task VM-7): only the named sessions' files under the node's account dirs go.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneProviderSessions } from './provider-sessions.js';

const ACC = '01M8KQ957YANQMEDS7CFZMBCWB';
const RUN_A = '01M8SHDARA2M8E2ZXJHY04ZJF0';
const RUN_B = '01M8SHDARA2M8E2ZXJHY04ZJF1';
const RUN_C = '01M8SHDARA2M8E2ZXJHY04ZJF2';
const S1 = '6f1c2a9e-1111-4c3b-9a1d-0123456789ab';
const S2 = '6f1c2a9e-2222-4c3b-9a1d-0123456789ab';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibem-sessions-'));
});
afterEach(async () => rm(root, { recursive: true, force: true }));

async function touch(...parts: string[]): Promise<string> {
  const p = join(root, ...parts);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, '{}\n');
  return p;
}

describe('pruneProviderSessions', () => {
  it("deletes a Claude session's conversation, subagent dir and todos, and nothing else", async () => {
    const conv = await touch(ACC, 'claude', 'projects', '-vibem-ws', `${S1}.jsonl`);
    const sub = await touch(ACC, 'claude', 'projects', '-vibem-ws', S1, 'subagents', 'agent-1.jsonl');
    const todo = await touch(ACC, 'claude', 'todos', `${S1}-agent-${S1}.json`);
    const keep = [
      await touch(ACC, 'claude', 'projects', '-vibem-ws', `${S2}.jsonl`),
      await touch(ACC, 'claude', 'todos', `${S2}-agent-${S2}.json`),
      await touch(ACC, 'claude', '.credentials.json'),
      await touch(ACC, 'claude', 'projects', '-vibem-ws', `${S1}.jsonl.bak`),
    ];
    const r = await pruneProviderSessions(root, [
      { run_id: RUN_A, account_id: ACC, provider: 'claude', session_id: S1 },
    ]);
    expect(r).toEqual({ pruned: [RUN_A], files: 3, errors: [] });
    for (const p of [conv, todo, dirname(dirname(sub))]) expect(existsSync(p)).toBe(false);
    for (const p of keep) expect(existsSync(p)).toBe(true);
  });

  it("deletes a Codex session's rollouts (also archived) and reports runs without files or account as pruned", async () => {
    const live = await touch(ACC, 'codex', 'sessions', '2026', '12', '01', `rollout-2026-12-01T10-00-00-${S1}.jsonl`);
    const archived = await touch(ACC, 'codex', 'archived_sessions', `rollout-2026-11-30T10-00-00-${S1}.jsonl`);
    const other = await touch(ACC, 'codex', 'sessions', '2026', '12', '01', `rollout-2026-12-01T11-00-00-${S2}.jsonl`);
    const auth = await touch(ACC, 'codex', 'auth.json');
    const r = await pruneProviderSessions(root, [
      { run_id: RUN_A, account_id: ACC, provider: 'codex', session_id: S1 },
      { run_id: RUN_B, account_id: null, provider: 'claude', session_id: S2 },
      { run_id: RUN_C, account_id: '01M8KQ957YANQMEDS7CFZMBCWC', provider: 'claude', session_id: S2 },
    ]);
    expect(r).toEqual({ pruned: [RUN_A, RUN_B, RUN_C], files: 2, errors: [] });
    expect(existsSync(live)).toBe(false);
    expect(existsSync(archived)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(auth)).toBe(true);
  });

  it('refuses ids that could leave the account dir', async () => {
    const outside = await touch('secret.jsonl');
    const r = await pruneProviderSessions(join(root, 'accounts'), [
      { run_id: RUN_A, account_id: '../..', provider: 'claude', session_id: S1 },
      { run_id: RUN_B, account_id: ACC, provider: 'claude', session_id: '../secret' },
    ]);
    expect(r.pruned).toEqual([]);
    expect(r.errors).toHaveLength(2);
    expect(existsSync(outside)).toBe(true);
  });
});
