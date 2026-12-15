// VM-1993: provider limit texts give the reset to the minute ("try again at 9:19 PM"); a kept session resumed at the
// shown reset (limited_until 21:19:00) can still hit the limit a few seconds later, and resetFromText then resolves
// "9:19 PM" to the next day: the account is limited for 24 h instead of a minute (live: codex-SD, run
// 01M9TSMA76FVF4FAX3DVF7NKNJ, event #66345 "limited → limited until 2026-12-15T21:19:00.000Z" at 21:19:37).
// Expected (SPEC §6.4): the account is limited until the reported reset (21:19 today, i.e. now) — never a day later.
import { CodexAdapter } from '../../../../packages/agent-adapters/src/codex.js';
import { limitFromText } from '../../../../packages/agent-adapters/src/limits.js';
import type { AgentEvent, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/service.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const TEXT =
  'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit ' +
  'https://chatgpt.com/settings/usage to purchase more credits or try again at 9:19 PM.';
const HOUR = 3600_000;

let mdb: MasterDatabase;
let svc: AccountService;
let clock: number;
let project: Project;

beforeEach(() => {
  mdb = memoryDb();
  // 37 s after the shown reset: the provider's window has not quite reset yet.
  clock = Date.parse('2026-12-14T21:19:37.000Z');
  svc = new AccountService({ db: mdb, repos: mdb.repos, now: () => clock });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
});
afterEach(() => mdb.close());

it('a reset time that passed seconds ago does not roll over to the next day', () => {
  const hit = limitFromText(TEXT, new Date(clock));
  expect(hit?.reason).toBe('usage');
  // At most a short backoff from now — not 2026-12-15T21:19:00Z (24 h away).
  expect(Date.parse(hit!.resetAt!) - clock, `resetAt ${hit?.resetAt}`).toBeLessThan(HOUR);
});

it('the account a resumed Codex session hits the limit on again is not limited for 24 h', () => {
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const acc = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-a', kind: 'subscription', nodes: [node.id] });
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-5',
    effort: 'low',
    status: 'running',
    node_id: node.id,
    account_id: acc.id,
  } as never) as Run;
  const adapter = new CodexAdapter({ now: () => new Date(clock) });
  const events = adapter.parse(JSON.stringify({ type: 'turn.failed', error: { message: TEXT } })) as AgentEvent[];
  for (const ev of events) svc.observe(run, ev);
  const until = svc.load(acc.id).limited_until;
  expect(svc.load(acc.id).state).toBe('limited');
  expect(Date.parse(until!) - clock, `limited until ${until}`).toBeLessThan(HOUR);
});
