// What's new after a master update (task VM-1024) through the app: two starts on different builds of the same data
// → GET /system/updates lists the update with the merged tasks, and the inbox has its resolved item.
import type { MasterUpdateList } from '@vibem/shared';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
afterEach(() => mdb?.close());

const OLD = 'a1'.repeat(20);
const NEW = 'b2'.repeat(20);

async function start(commit: string) {
  const tokens = new TokenService({ repos: mdb.repos });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    buildInfo: { version: '0.4.0', commit, dirty: false, built_at: null, image: null },
  });
  await app.ready();
  return { app, owner: tokens.create({ scope: 'owner' }).secret, tokens };
}

describe('GET /system/updates (VM-1024)', () => {
  it('the second start on another build lists the tasks merged in between; not without a token', async () => {
    mdb = memoryDb();
    const project = mdb.repos.projects.create({ slug: 'vibe-machine', name: 'VibeMachine', key_prefix: 'VM' });
    const merge = (title: string, sha: string, type: 'bug' | 'feature') => {
      const task = mdb.repos.tasks.create({ project_id: project.id, title, type });
      const run = mdb.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [task.id],
      });
      mdb.repos.events.append({
        type: 'run.merged',
        project_id: project.id,
        actor: 'system',
        run_id: run.id,
        data: { repo: 'workspace', branch: 'b', base: 'main', result: { status: 'merged', sha } },
      });
      return task;
    };
    merge('Before', OLD, 'feature');
    const first = await start(OLD);
    await first.app.close();
    const fix = merge('A fix', NEW, 'bug');

    const second = await start(NEW);
    try {
      const res = await second.app.inject({
        method: 'GET',
        url: '/api/v1/system/updates',
        headers: { authorization: `Bearer ${second.owner}` },
      });
      expect(res.statusCode).toBe(200);
      const { items } = res.json<MasterUpdateList>();
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({
        from: { commit: OLD },
        to: { commit: NEW, version: '0.4.0' },
        source: 'merges',
        merges: 1,
        project: { slug: 'vibe-machine' },
        tasks: [{ key: fix.key, type: 'bug', title: 'A fix' }],
      });
      expect(items[1]).toMatchObject({ from: null, to: { commit: OLD } });
      const item = mdb.repos.inbox.get(items[0]!.inbox_id!)!;
      expect(item).toMatchObject({ type: 'update', status: 'resolved' });
      expect(item.title).toContain("What's new");

      const anonymous = await second.app.inject({ method: 'GET', url: '/api/v1/system/updates' });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await second.app.close();
    }
  });
});
