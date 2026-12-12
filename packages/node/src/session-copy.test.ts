import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyProviderSession } from './session-copy.js';

const ID = '3f1c2a9e-0b7d-4c55-9e1a-6d2f8b4c7a10';
const OTHER = '9a8b7c6d-1111-2222-3333-444455556666';

describe('copyProviderSession (VM-1677)', () => {
  let base: string;
  let from: string;
  let to: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'vibem-session-copy-'));
    from = join(base, 'a', 'claude');
    to = join(base, 'b', 'claude');
    await mkdir(to, { recursive: true });
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const put = async (rel: string, body: string) => {
    await mkdir(join(from, rel, '..'), { recursive: true });
    await writeFile(join(from, rel), body);
  };

  it("copies a Claude session's conversation, its dir and todos — nothing else of the old account", async () => {
    await put(`projects/-ws-dir/${ID}.jsonl`, 'conversation\n');
    await put(`projects/-ws-dir/${ID}/subagents/agent-1.jsonl`, 'sub\n');
    await put(`todos/${ID}-agent-${ID}.json`, '[]');
    await put(`projects/-ws-dir/${OTHER}.jsonl`, 'another session\n');
    await put('.credentials.json', '{"secret":"x"}'); // secret-scan: allow (fake)
    await put('settings.json', '{}');
    const copied = await copyProviderSession(from, to, ID);
    expect(copied.sort()).toEqual(
      [`projects/-ws-dir/${ID}.jsonl`, `projects/-ws-dir/${ID}`, `todos/${ID}-agent-${ID}.json`].sort(),
    );
    expect(await readFile(join(to, `projects/-ws-dir/${ID}.jsonl`), 'utf8')).toBe('conversation\n');
    expect(await readFile(join(to, `projects/-ws-dir/${ID}/subagents/agent-1.jsonl`), 'utf8')).toBe('sub\n');
    expect(await readdir(to)).not.toContain('.credentials.json');
    expect(await readdir(join(to, 'projects/-ws-dir'))).not.toContain(`${OTHER}.jsonl`);
  });

  it("copies a Codex rollout under its date path and the mock CLI's state", async () => {
    await put(`sessions/2026/12/12/rollout-2026-12-12T10-00-00-${ID}.jsonl`, 'rollout\n');
    await put(`mock-sessions/${ID}.json`, '{"played":[0]}');
    const copied = await copyProviderSession(from, to, ID);
    expect(copied).toContain(`sessions/2026/12/12/rollout-2026-12-12T10-00-00-${ID}.jsonl`);
    expect(copied).toContain(`mock-sessions/${ID}.json`);
    expect(await readFile(join(to, `mock-sessions/${ID}.json`), 'utf8')).toBe('{"played":[0]}');
  });

  it('copies nothing when the old account has nothing of the session, and never follows symlinks', async () => {
    await mkdir(join(from, 'projects'), { recursive: true });
    await symlink('/etc', join(from, 'projects', `${ID}.jsonl`));
    expect(await copyProviderSession(from, to, ID)).toEqual([]);
    expect(await copyProviderSession(join(base, 'missing'), to, ID)).toEqual([]);
  });

  it('refuses an id that is no session id (a path, too short)', async () => {
    await expect(copyProviderSession(from, to, '../x')).rejects.toThrow(/not a provider session id/);
    await expect(copyProviderSession(from, to, 'ab')).rejects.toThrow(/not a provider session id/);
  });
});
