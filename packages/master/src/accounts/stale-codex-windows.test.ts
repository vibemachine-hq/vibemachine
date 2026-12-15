// VM-2031 (found by VM-1993): a Codex account limited by run X (turn.failed "hit your usage limit", rollout primary 100 %) is set back to
// `ok` by a sibling run Y on the same account: Y's rollout tail (VM-1984) re-sends its newest — pre-limit — windows
// every 5 min as a fresh `rate_windows` report (primary 96 %), recordProviderLimits overwrites X's 100 % with it and the
// VM-1459 rule ("every window below 100 % → ok") clears the limit; the next run is placed on the limited account.
// Expected: SPEC §9 / VM-1796 — evidence from before the limit (a sibling's turn that ended just before it) must not
// clear a limit just learnt; a report re-sent from an old snapshot is not newer than the limit.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from './service.js';
import type { MasterDatabase } from '../db/index.js';
import { CodexRolloutTail } from '../../../node/src/codex-limits.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let svc: AccountService;
let clock: number;
let project: Project;
let tmp: string;

beforeEach(() => {
  mdb = memoryDb();
  clock = Date.parse('2026-12-15T10:00:00.000Z');
  svc = new AccountService({ db: mdb, repos: mdb.repos, now: () => clock });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  tmp = mkdtempSync(join(tmpdir(), 'vibem-hunt-codex-'));
});
afterEach(() => {
  mdb.close();
  rmSync(tmp, { recursive: true, force: true });
});

const sec = (ms: number) => Math.round(ms / 1000);

it("a sibling's re-sent pre-limit Codex windows do not clear the limit run X just hit", async () => {
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const acc = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-a', kind: 'subscription', nodes: [node.id] });
  const run = (status = 'running') =>
    mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'codex',
      model: 'gpt-5',
      effort: 'low',
      status,
      node_id: node.id,
      account_id: acc.id,
      started_at: new Date(clock - 30 * 60_000).toISOString(),
    } as never) as Run;
  const fiveReset = clock + 2 * 3600_000;
  const weekReset = clock + 4 * 86_400_000;

  // Sibling Y's rollout: its last model call (09:57) saw primary 96 %; it now runs a long shell command.
  const day = join(tmp, 'sessions', '2026', '12', '15');
  mkdirSync(day, { recursive: true });
  const thread = '01a275c5-0000-7000-8000-00000000000y';
  const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110 };
  writeFileSync(
    join(day, `rollout-2026-12-15T09-30-00-${thread}.jsonl`),
    JSON.stringify({
      timestamp: '2026-12-15T09:57:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: usage, last_token_usage: usage },
        rate_limits: {
          primary: { used_percent: 96, window_minutes: 300, resets_at: sec(fiveReset) },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: sec(weekReset) },
        },
      },
    }) + '\n',
  );
  const sent: AgentEvent[][] = [];
  const tailY = new CodexRolloutTail(tmp, thread, { now: () => clock, emit: async (e) => void sent.push(e) });
  await tailY.poll(); // first poll (09:57 data): usage_live + windows
  const x = run();
  const y = run();

  // 10:00 — run X hits the usage limit: the turn.failed text (adapter `limit`) and its rollout's 100 % primary.
  svc.observe(x, {
    kind: 'limit',
    message: "You've hit your usage limit. … try again in 2 hours.",
    reason: 'usage',
    resetAt: new Date(fiveReset).toISOString(),
  });
  svc.observe(x, {
    kind: 'rate_windows',
    windows: [
      { name: 'primary', utilization: 1, resetsAt: new Date(fiveReset).toISOString(), windowMinutes: 300 },
      { name: 'secondary', utilization: 0.4, resetsAt: new Date(weekReset).toISOString(), windowMinutes: 10080 },
    ],
  });
  expect(svc.load(acc.id).state).toBe('limited');

  // 10:05 — Y's tail re-sends its unchanged (09:57) windows: no new rollout line was written since.
  clock += 5 * 60_000;
  await tailY.poll();
  const resent = sent.at(-1)!.find((e) => e.kind === 'rate_windows');
  expect(sent).toHaveLength(2);
  expect((resent as Extract<AgentEvent, { kind: 'rate_windows' }>).windows[0]).toMatchObject({
    name: 'primary',
    utilization: 0.96,
  });
  svc.observe(y, resent as AgentEvent);

  // The limit X hit two hours before its reset still holds: no run may be placed on codex-a.
  expect(svc.load(acc.id).state).toBe('limited');
  expect(svc.select({ provider: 'codex', projectId: project.id, nodeId: node.id, mode: 'dev' })).toBeUndefined();
});

it('a report from after the limit with free windows still clears it (VM-1459)', () => {
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const acc = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-b', kind: 'subscription', nodes: [node.id] });
  const x = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-5',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    account_id: acc.id,
    started_at: new Date(clock - 60_000).toISOString(),
  } as never) as Run;
  svc.observe(x, { kind: 'limit', message: 'usage limit', reason: 'usage' });
  expect(svc.load(acc.id).state).toBe('limited');
  const free = (observedAt: string) =>
    ({
      kind: 'rate_windows',
      observedAt,
      windows: [{ name: 'primary', utilization: 0.1, resetsAt: new Date(clock + 3600_000).toISOString() }],
    }) as AgentEvent;
  // From before the limit: ignored, the windows are not overwritten.
  svc.observe(x, free(new Date(clock - 60_000).toISOString()));
  expect(svc.load(acc.id).state).toBe('limited');
  expect(svc.load(acc.id).provider_limits).toBeNull();
  // From after it: the provider renewed the limit early.
  clock += 60_000;
  svc.observe(x, free(new Date(clock).toISOString()));
  expect(svc.load(acc.id).state).toBe('ok');
});
