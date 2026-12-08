// The tool drawer's newest version (task VM-1268): the newer of a node's tool_update check and Check now.
import type { JsonObject } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { ToolLatestService } from './latest.js';
import { TOOL_UPDATE_JOB } from './updates.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

function checkJob(tools: JsonObject, endedAt: string, status: 'succeeded' | 'failed' = 'succeeded') {
  const job = db.repos.jobs.create({ kind: TOOL_UPDATE_JOB, scope: 'node', params: {}, created_by: 'system' });
  db.repos.jobs.update(job.id, { status, result: { node_id: 'n', tools }, ended_at: endedAt });
}

describe('ToolLatestService (VM-1268)', () => {
  it('answers the last node check, a newer Check now, and keeps the older answer when a check fails', async () => {
    let answer: string | Error = '2.1.330';
    let clock = new Date('2026-12-08T04:00:00Z');
    const asked: string[] = [];
    const svc = new ToolLatestService({
      repos: db.repos,
      registry: {
        latest: (pkg) => {
          asked.push(pkg);
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
      },
      now: () => clock,
    });
    expect(svc.get('claude')).toEqual({
      name: 'claude',
      package: '@anthropic-ai/claude-code',
      latest: null,
      checked_at: null,
      source: null,
      error: null,
    });
    // A node's check that did not ask for claude (manual policy, not installed) says nothing about it.
    checkJob({ claude: { outcome: 'manual', current: null, latest: null } }, '2026-12-08T01:30:00Z');
    checkJob({ claude: { outcome: 'up_to_date', current: '2.1.325', latest: '2.1.325' } }, '2026-12-08T01:00:00Z');
    checkJob(
      { claude: { outcome: 'notified', current: '2.1.325', latest: '9.9.9' } },
      '2026-12-08T03:00:00Z',
      'failed',
    );
    expect(svc.get('claude')).toMatchObject({ latest: '2.1.325', checked_at: '2026-12-08T01:00:00Z', source: 'check' });

    expect(await svc.check('claude')).toMatchObject({
      latest: '2.1.330',
      checked_at: '2026-12-08T04:00:00.000Z',
      source: 'now',
      error: null,
    });
    expect(asked).toEqual(['@anthropic-ai/claude-code']);
    // A later node check wins over the older Check now.
    checkJob({ claude: { outcome: 'notified', current: '2.1.325', latest: '2.1.331' } }, '2026-12-08T05:00:00Z');
    expect(svc.get('claude')).toMatchObject({ latest: '2.1.331', source: 'check' });
    clock = new Date('2026-12-08T06:00:00Z');
    answer = new Error('registry.npmjs.org: ETIMEDOUT');
    expect(await svc.check('claude')).toMatchObject({
      latest: '2.1.331',
      source: 'check',
      error: 'registry.npmjs.org: ETIMEDOUT',
    });
    // A node check after the failed one makes the error old news.
    checkJob({ claude: { outcome: 'notified', current: '2.1.325', latest: '2.1.332' } }, '2026-12-08T07:00:00Z');
    expect(svc.get('claude')).toMatchObject({ latest: '2.1.332', error: null });
  });

  it('refuses unknown tools and entries without a registry version', async () => {
    const svc = new ToolLatestService({ repos: db.repos, registry: { latest: () => Promise.resolve('1.0.0') } });
    expect(() => svc.get('nope')).toThrow(HttpError);
    await expect(svc.check('ripgrep')).rejects.toMatchObject({ statusCode: 400 });
  });
});
