// The wake row and the attached repos' fetch line (VM-772) from `run.repos_fetched` events.
import { describe, expect, it } from 'vitest';
import { groupTools, type Block } from '../../transcript/model.js';
import { fetchText, latestFetches, reposFetchedOf, wakeBlock, wakeSummary } from './wake.js';

const A = 'a'.repeat(40);
const B = '4f1a2c9' + 'b'.repeat(33);
const ev = (id: string, ts: string, repos: unknown[], workshop = true) => ({
  id,
  ts,
  type: 'run.repos_fetched',
  data: { workshop, repos } as Record<string, unknown>,
});

describe('wake row (VM-772)', () => {
  it('summarises each repo: new commits, up to date, first clone, a missing branch', () => {
    expect(fetchText({ repo: 'uad', branch: 'main', before: A, after: B, new_commits: 6 })).toBe(
      'uad (main → 4f1a2c9, 6 new commits)',
    );
    expect(fetchText({ repo: 'uad', branch: 'main', before: A, after: B, new_commits: 1 })).toMatch(/1 new commit\)$/);
    expect(fetchText({ repo: 'uad', branch: 'main', before: B, after: B, new_commits: 0 })).toBe(
      'uad (main → 4f1a2c9, up to date)',
    );
    expect(fetchText({ repo: 'uad', branch: 'main', before: null, after: B, new_commits: null })).toMatch(
      /first clone/,
    );
    expect(fetchText({ repo: 'uad', branch: 'main', before: A, after: B, new_commits: null })).toMatch(
      /history changed/,
    );
    expect(fetchText({ repo: 'uad', branch: 'dev', before: null, after: null, new_commits: null })).toBe(
      'uad (no dev on the remote)',
    );
  });

  it('a workshop says the workspace was restored; other projects only what was fetched', () => {
    const w = reposFetchedOf(
      ev('E1', '2026-12-05T10:00:00Z', [{ repo: 'uad', branch: 'main', before: A, after: B, new_commits: 6 }]),
    )!;
    expect(wakeSummary(w)).toBe('workspace restored · fetched uad (main → 4f1a2c9, 6 new commits)');
    expect(wakeBlock(w)).toMatchObject({
      type: 'tool',
      label: 'wake',
      system: true,
      at: '2026-12-05T10:00:00Z',
      result: { ok: true },
    });
    const p = reposFetchedOf(
      ev('E2', '2026-12-05T10:00:00Z', [{ repo: 'lib', branch: 'main', before: B, after: B, new_commits: 0 }], false),
    )!;
    expect(wakeSummary(p)).toBe('fetched lib (main → 4f1a2c9, up to date)');
    expect(wakeBlock(p).label).toBe('fetch');
    expect(reposFetchedOf({ ...ev('E3', 'x', []), type: 'run.started' })).toBeNull();
    expect(reposFetchedOf(ev('E4', 'x', [{ nope: 1 }, null]))?.repos).toEqual([]);
  });

  it('the wake row is never folded into a group of the agent tool calls', () => {
    const w = wakeBlock(
      reposFetchedOf(
        ev('E1', '2026-12-05T10:00:00Z', [{ repo: 'uad', branch: 'main', before: A, after: B, new_commits: 6 }]),
      )!,
    );
    const tool = (key: string): Block => ({
      type: 'tool',
      key,
      seq: 1,
      at: '2026-12-05T10:00:01Z',
      name: 'Bash',
      label: 'Bash',
      args: 'ls',
      input: {},
      vibem: false,
    });
    const items = groupTools([w, tool('t1'), tool('t2')]);
    expect(items.map((i) => i.type)).toEqual(['tool', 'group']);
  });

  it('the newest fetch per repo', () => {
    const latest = latestFetches(
      [
        ev('E1', '2026-12-05T09:00:00Z', [{ repo: 'uad', branch: 'main', before: null, after: A, new_commits: null }]),
        ev('E2', '2026-12-05T10:00:00Z', [
          { repo: 'uad', branch: 'main', before: A, after: B, new_commits: 6 },
          { repo: 'notes', branch: 'main', before: A, after: A, new_commits: 0 },
        ]),
      ].map((e) => reposFetchedOf(e)!),
    );
    expect(latest.get('uad')).toMatchObject({ ts: '2026-12-05T10:00:00Z', fetch: { after: B, new_commits: 6 } });
    expect(latest.get('notes')?.fetch.new_commits).toBe(0);
  });
});
