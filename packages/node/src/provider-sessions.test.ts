// sessions.prune on a node (task VM-7): only the named sessions' files under the node's account dirs go.
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import { pruneProviderSessions } from './provider-sessions.js';
import { copyProviderSession } from './session-copy.js';

const ACC = '01M8KQ957YANQMEDS7CFZMBCWB';
const OTHER = '01M8KQ957YANQMEDS7CFZMBCWD';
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

  it.each([
    ['claude', ['projects', '-workspace', `${S1}.jsonl`], ['file-history', S1, 'a@v1']],
    ['codex', ['sessions', '2026', '12', '22', `rollout-2026-12-22T10-00-00-${S1}.jsonl`], []],
  ] as const)(
    '%s: a session that moved to another account goes from both dirs (VM-2333)',
    async (provider, conv, more) => {
      const paths = [
        await touch(ACC, provider, ...conv),
        ...(more.length ? [await touch(ACC, provider, ...more)] : []),
      ];
      const other = await touch(OTHER, provider, 'projects', '-workspace', `${S2}.jsonl`);
      const copied = await copyProviderSession(join(root, ACC, provider), join(root, OTHER, provider), S1);
      expect(copied).toHaveLength(paths.length);
      const moved = paths.map((p) => p.replace(ACC, OTHER));
      for (const p of moved) expect(existsSync(p)).toBe(true);
      const r = await pruneProviderSessions(root, [{ run_id: RUN_A, account_id: OTHER, provider, session_id: S1 }]);
      expect(r).toEqual({ pruned: [RUN_A], files: 2 * paths.length, errors: [] });
      for (const p of [...paths, ...moved]) expect(existsSync(p)).toBe(false);
      expect(existsSync(other)).toBe(true);
    },
  );

  it('finds the session under a login made by hand (accounts/<name>/) and of a run without its account', async () => {
    const named = await touch('claude-max', 'claude', 'projects', '-workspace', `${S1}.jsonl`);
    const orphan = await touch(ACC, 'claude', 'session-env', S2, 'hook.sh');
    const r = await pruneProviderSessions(root, [
      { run_id: RUN_A, account_id: ACC, provider: 'claude', session_id: S1 },
      { run_id: RUN_B, account_id: null, provider: 'claude', session_id: S2 },
    ]);
    expect(r).toEqual({ pruned: [RUN_A, RUN_B], files: 2, errors: [] });
    expect([named, dirname(orphan)].map((p) => existsSync(p))).toEqual([false, false]);
  });

  it('never touches a host login an account dir links to, nor what a link in an account dir points to', async () => {
    const host = await touch('home', '.claude', 'projects', '-src', `${S1}.jsonl`);
    const accounts = join(root, 'accounts');
    await mkdir(join(accounts, 'me'), { recursive: true });
    await symlink(join(root, 'home', '.claude'), join(accounts, 'me', 'claude'));
    await mkdir(join(accounts, ACC, 'claude', 'projects'), { recursive: true });
    await symlink(join(root, 'home', '.claude', 'projects', '-src'), join(accounts, ACC, 'claude', 'projects', '-src'));
    const data = new NodeDataDir(join(root, 'data'), { homes: [join(root, 'home')] });
    const r = await pruneProviderSessions(
      accounts,
      [{ run_id: RUN_A, account_id: ACC, provider: 'claude', session_id: S1 }],
      (dir) => data.assertNotHostLogin(dir),
    );
    expect(r).toEqual({ pruned: [RUN_A], files: 0, errors: [] });
    expect(existsSync(host)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('a dir it cannot read is an error, not a cleaned-up run', async () => {
    const conv = await touch(ACC, 'claude', 'projects', '-workspace', `${S1}.jsonl`);
    const locked = join(root, OTHER, 'claude', 'projects');
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    const ask = [{ run_id: RUN_A, account_id: ACC, provider: 'claude' as const, session_id: S1 }];
    const r = await pruneProviderSessions(root, ask);
    await chmod(locked, 0o700);
    expect(r.pruned).toEqual([]);
    expect(r.errors[0]).toContain(`run ${RUN_A}: EACCES`);
    expect(existsSync(conv)).toBe(false);
    expect((await pruneProviderSessions(root, ask)).pruned).toEqual([RUN_A]);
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
