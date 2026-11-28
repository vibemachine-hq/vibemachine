/**
 * Repository records vs the shared API schemas (testing session 2026-11-24, 3).
 *
 * Routes will serve repository records; clients validate them with the `@vibem/shared` zod schemas, which strip
 * unknown keys silently. This test parses each record with the schema in strict mode so a field the DB returns but
 * the API contract does not know (or vice versa) shows up here, not as missing data in the CLI/UI.
 */
import {
  Account,
  ActivityEvent,
  ApiToken,
  Device,
  InboxItem,
  McpServer,
  Memory,
  Milestone,
  Node,
  Project,
  Prompt,
  PushSubscription,
  Repo,
  Run,
  Schedule,
  Secret,
  Task,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

interface Issue {
  code: string;
  path: PropertyKey[];
  keys?: string[];
}
interface Schema {
  strict?: () => Schema;
  safeParse: (v: unknown) => { success: boolean; error?: { issues: Issue[] } };
}

/** Issues of a strict parse: unknown keys the record has, plus missing/invalid fields. */
function strictIssues(schema: unknown, record: unknown): string[] {
  const s = schema as Schema;
  const strict = typeof s.strict === 'function' ? s.strict() : s;
  const res = strict.safeParse(record);
  if (res.success) return [];
  return (res.error?.issues ?? []).map((i) => {
    const keys = i.keys ? ` ${i.keys.join(',')}` : '';
    return `${i.path.map(String).join('.') || '<root>'}: ${i.code}${keys}`;
  });
}

function seed() {
  const r = mdb.repos;
  const project = r.projects.create({ slug: 'sync-music', name: 'SyncMusic' });
  const node = r.nodes.create({ name: 'pi', arch: 'arm64' });
  const account = r.accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription' });
  return { r, project, node, account };
}

describe('repository records match the shared API schemas (strict)', () => {
  it('core entities: repo, milestone, task, inbox, memory, node, device, account', () => {
    const { r, project, node, account } = seed();
    const repo = r.repos.create({ project_id: project.id, name: 'internal', role: 'workspace' });
    const milestone = r.milestones.create({ project_id: project.id, title: 'Foundations' });
    const task = r.tasks.create({ project_id: project.id, title: 'one', milestone_id: milestone.id });
    const inbox = r.inbox.create({ project_id: project.id, type: 'question', title: 'Which?' });
    const memory = r.memory.create({ project_id: project.id, kind: 'note', title: 'n', body: 'b', source: 'agent' });
    const device = r.devices.create({ node_id: node.id, kind: 'usb', match: { vendor: '1234', product: '5678' } });

    expect(strictIssues(Repo, repo)).toEqual([]);
    expect(strictIssues(Milestone, milestone)).toEqual([]);
    expect(strictIssues(Task, task)).toEqual([]);
    expect(strictIssues(InboxItem, inbox)).toEqual([]);
    expect(strictIssues(Memory, memory)).toEqual([]);
    expect(strictIssues(Node, node)).toEqual([]);
    expect(strictIssues(Device, device)).toEqual([]);
    expect(strictIssues(Account, account)).toEqual([]);
  });

  it('system entities: prompt, secret, event, push subscription, api token, schedule, mcp server', () => {
    const { r, project } = seed();
    const prompt = r.prompts.put({ project_id: project.id, name: 'rules', body: 'x', author: 'owner' });
    const secret = r.secrets.put({ name: 'GITEA_TOKEN', value_enc: 'opaque' });
    const event = r.events.append({ type: 'project.created', actor: 'owner', project_id: project.id });
    const push = r.pushSubscriptions.create({ endpoint: 'https://push.example/1', keys: { p256dh: 'k', auth: 'a' } });
    const token = r.apiTokens.create({ name: 'ci', hash: 'h', scope: 'controller:global' });
    const schedule = r.schedules.create({
      name: 'nightly',
      cron: '0 3 * * *',
      action: { kind: 'start_run', mode: 'test' },
    });
    const mcp = r.mcpCatalog.upsert({ name: 'gitea', transport: 'stdio', command: 'gitea-mcp' } as never);

    expect(strictIssues(Prompt, prompt)).toEqual([]);
    expect(strictIssues(Secret, secret)).toEqual([]);
    expect(strictIssues(ActivityEvent, event)).toEqual([]);
    // The stored record keeps the keys; the API shows it without them (task 86).
    const { keys: _keys, ...shownPush } = push;
    expect(strictIssues(PushSubscription, shownPush)).toEqual([]);
    expect(strictIssues(ApiToken, token)).toEqual([]);
    expect(strictIssues(Schedule, schedule)).toEqual([]);
    expect(strictIssues(McpServer, mcp)).toEqual([]);
  });

  // Task 120: SPEC §4.1 `key_prefix` is part of the shared Project schema.
  it('project record (key_prefix) matches the shared Project schema (task 120)', () => {
    const { project } = seed();
    expect(strictIssues(Project, project)).toEqual([]);
  });

  // Task 120: SPEC §4.6 `created_at` (queue order) is part of the shared Run schema.
  it('run record (created_at) matches the shared Run schema (task 120)', () => {
    const { r, project } = seed();
    const run = r.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    expect(strictIssues(Run, run)).toEqual([]);
  });
});
