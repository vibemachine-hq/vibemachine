// A Codex session that hits its limit again seconds after the shown reset (VM-2033, live: event "limited → limited
// until <tomorrow>"): the account is limited for the short backoff, not for 24 h (SPEC §6.4).
import { CodexAdapter } from '@vibem/agent-adapters';
import type { AgentEvent, Run } from '@vibem/shared';
import { afterEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { AccountService } from './service.js';

const TEXT =
  'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit ' +
  'https://chatgpt.com/settings/usage to purchase more credits or try again at 9:19 PM.';
let mdb: MasterDatabase;
afterEach(() => mdb.close());

it('the account a resumed Codex session hits the limit on again is not limited for 24 h', () => {
  mdb = memoryDb();
  const clock = Date.parse('2026-12-14T21:19:37.000Z');
  const svc = new AccountService({ db: mdb, repos: mdb.repos, now: () => clock });
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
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
  const account = svc.load(acc.id);
  expect(account.state).toBe('limited');
  expect(Date.parse(account.limited_until!) - clock, `limited until ${account.limited_until}`).toBeLessThan(3600_000);
});
