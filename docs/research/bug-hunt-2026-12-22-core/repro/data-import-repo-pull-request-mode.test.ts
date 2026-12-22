// VM-2222: a project import drops each repo's `integration` and `issue_sync`: a repo that stays on its remote and works
// through pull requests arrives as `direct`, so the next run's work is merged straight into `merge_to` without the
// review of a pull request, and issue sync stops. No note says so.
// Expected (SPEC §17.16): "external remotes stay", and the issue links of kept repos travel because "else the issue
// intake would take their open issues again as new tasks", which presumes that issue sync goes on.
import type { Project, ProjectArchive, ProjectImportResult, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  git: FakeGitProvider;
  call: <T = Record<string, unknown>>(
    m: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}
async function master(): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  // A provider with pull requests, as Gitea or GitHub.
  const git = Object.assign(new FakeGitProvider(), { name: 'gitea' });
  Object.assign(git.capabilities, { pullRequests: true });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git,
  });
  const call: Master['call'] = async (method, url, payload) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { db, app, git, call };
}

let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await master();
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

describe('VM-2222 repo settings over export and import', () => {
  it('a kept repo in pull request mode with issue sync stays that way', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const code = src.db.repos.repos.list(p.id).find((r) => r.role === 'workspace')!;
    const set = await src.call<Repo>('PATCH', `/projects/${p.slug}/repos/${code.name}`, {
      integration: 'pull_request',
      issue_sync: true,
      merge_to: 'develop',
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
    expect(archive.entities.repos[0]).toMatchObject({ integration: 'pull_request', issue_sync: true });

    const res = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.repos).toMatchObject([{ name: code.name, action: 'kept' }]);
    const copy = dst.db.repos.repos.getByName(res.body.project!.id, code.name)!;
    expect(copy.merge_to).toBe('develop'); // control: the other repo settings travel
    expect({ integration: copy.integration, issue_sync: copy.issue_sync }, `notes: ${res.body.notes.join(' | ')}`).toEqual({
      integration: 'pull_request',
      issue_sync: true,
    });
  });
});
