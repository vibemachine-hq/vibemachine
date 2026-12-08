// Issue intake against a Gitea API (task VM-1227): the master configured with a Gitea (the fake HTTP stand-in the
// e2e spec uses too) syncs a stranger's issue into an owner card; Create makes the task and comments its key on the
// issue, Decline posts the note; a closed task closes its issue.
import type { GitLink, GitSyncReport, InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { startFakeGitea, type FakeGitea } from './fake-gitea.js';

const TOKEN = 'gitea-admin-token-intake-0123456789';

let db: MasterDatabase;
let app: FastifyInstance;
let gitea: FakeGitea;
let owner: string;

beforeEach(async () => {
  db = memoryDb(Date.now());
  gitea = await startFakeGitea({ token: TOKEN });
  const redactor = new Redactor();
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7), redactor });
  vault.put({ name: 'GITEA_ADMIN_TOKEN', value: TOKEN });
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_GITEA_URL: gitea.url }),
    logger: pino({ level: 'silent' }),
    redactor,
    vault,
    db,
    tokens,
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await gitea.close();
  db.close();
});

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('issue intake through a Gitea (task VM-1227)', () => {
  it('a stranger gets a card: Create makes the task and comments the key; Decline posts the note', async () => {
    const created = await call<Project>('POST', '/projects', { name: 'Intake', repos: [{ name: 'app' }] });
    expect(created.status).toBe(201);
    const repoName = 'intake-app';
    expect(gitea.repos.has(repoName)).toBe(true);
    expect((await call('PATCH', '/projects/intake/repos/app', { issue_sync: true })).status).toBe(200);
    const wanted = gitea.addIssue(repoName, { title: 'Export to CSV', body: 'Would help a lot', author: 'stranger' });
    const spam = gitea.addIssue(repoName, { title: 'Buy now', author: 'stranger' });
    const report = await call<GitSyncReport>('POST', '/projects/intake/git/sync');
    expect(report.body).toMatchObject({ issues: 2, tasks_created: 0, issues_pending: 2, errors: [] });
    const cards = (
      await call<{ items: InboxItem[] }>('GET', `/inbox?project=${created.body.id}&type=approval`)
    ).body.items.filter((i) => i.gate === 'issue_intake');
    const card = (title: string) => cards.find((c) => c.title.endsWith(title))!;
    expect(card('Export to CSV').context).toContain('> Would help a lot');

    expect((await call('POST', `/inbox/${card('Export to CSV').id}/answer`, { option: 'create' })).status).toBe(200);
    expect(
      (await call('POST', `/inbox/${card('Buy now').id}/answer`, { option: 'decline', text: 'Not for this project.' }))
        .status,
    ).toBe(200);
    const links = async () =>
      (await call<{ items: GitLink[] }>('GET', '/projects/intake/git-links?filter[kind]=issue')).body.items;
    await expect
      .poll(async () => (await links()).map((l) => l.intake).sort(), { timeout: 5_000 })
      .toEqual(['declined', 'task']);
    const link = (await links()).find((l) => l.number === wanted.number)!;
    const task = (await call<Task>('GET', `/tasks/${link.task_ids[0]}`)).body;
    expect(task).toMatchObject({ title: 'Export to CSV', status: 'backlog', source: 'external:gitea' });
    // The comments follow the link update: poll for them (VM-845 test run: flaky without).
    await expect
      .poll(() => wanted.comments.map((c) => c.body), { timeout: 5_000 })
      .toEqual([`<!-- vibemachine -->\nTracked in VibeMachine as ${task.key}.`]);
    await expect
      .poll(() => spam.comments.map((c) => c.body), { timeout: 5_000 })
      .toEqual(['<!-- vibemachine -->\nNot for this project.']);
    expect(spam.state).toBe('open');

    // Done in VibeMachine: the issue is told and closed.
    db.repos.tasks.update(task.id, { status: 'done', handoff: 'CSV export added.' });
    expect((await call<GitSyncReport>('POST', '/projects/intake/git/sync')).body).toMatchObject({
      issues_closed: 1,
      errors: [],
    });
    expect(wanted.state).toBe('closed');
    expect(wanted.comments.at(-1)?.body).toContain(`${task.key} is done in VibeMachine:\n\nCSV export added.`);
  });
});
