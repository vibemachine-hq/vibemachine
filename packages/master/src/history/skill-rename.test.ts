// A history revert or undo across a rename of a skill (VM-2292): the skill gets its old name back, and the file and the
// settings that list it follow, like any rename (SPEC §13.2, §17.18).
import type { HistoryUndoResult, Skill } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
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
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: How we release.\n---\n\n${body}\n`;
const nameInFile = (s: Skill) => /^name: (.+)$/m.exec(s.content)?.[1];
const row = (id: string) => db.repos.skills.get(id) as unknown as Skill;

/** A skill `release`, edited once, listed for dev runs, then renamed to `ship`; returns it as created. */
async function renamed(): Promise<{ skill: Skill; at: string }> {
  const made = await call<Skill>('POST', '/skills', { content: md('release', 'First text.') });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const edited = await call<Skill>('PATCH', `/skills/${made.body.id}`, { content: md('release', 'Second text.') });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  expect((await call('PATCH', '/config', { skills: { dev: ['release'] } })).status).toBe(200);
  const now = await call<Skill>('PATCH', `/skills/${made.body.id}`, { name: 'ship' });
  expect(now.body).toMatchObject({ name: 'ship', content: md('ship', 'Second text.') }); // control: the file follows
  return { skill: made.body, at: now.body.updated_at };
}

describe('revert of a renamed skill', () => {
  const lists = () => (db.repos.config.get()?.data as { skills?: { dev?: string[] } }).skills?.dev;
  const names = (id: string) => ({ name: row(id).name, inFile: nameInFile(row(id)) });

  it('the name, the file and the settings go back, and the next save renames nothing', async () => {
    const { skill } = await renamed();
    expect(lists()).toEqual(['ship']);
    const back = await call('POST', '/history/revert', { entity: 'skill', id: skill.id, version: skill.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(row(skill.id).content).toBe(md('release', 'First text.'));
    expect(row(skill.id).name).toBe('release');
    expect(lists()).toEqual(['release']);
    const saved = await call<Skill>('PATCH', `/skills/${skill.id}`, { files: { 'notes.md': 'A note.' } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.name).toBe('release');
  });

  it('undo of the rename brings the old name back in the skill, its file and the settings', async () => {
    const { skill, at } = await renamed();
    expect(lists()).toEqual(['ship']);
    const undone = await call<HistoryUndoResult>('POST', '/history/undo', {
      actor: 'owner',
      since: at,
      dry_run: false,
    });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(undone.body.items.find((i) => i.entity === 'skill')).toMatchObject({ action: 'revert', applied: true });
    expect(names(skill.id)).toEqual({ name: 'release', inFile: 'release' });
    expect(lists()).toEqual(['release']);
  });

  it('an old name another skill has now is a 409 for a revert and a skipped item of an undo', async () => {
    const { skill, at } = await renamed();
    db.repos.skills.create({
      project_id: null,
      name: 'release',
      description: 'Another one.',
      content: md('release', 'Another.'),
      files: {},
    });
    const back = await call('POST', '/history/revert', { entity: 'skill', id: skill.id, version: skill.version });
    expect(back.status).toBe(409);
    for (const dry_run of [true, false]) {
      const undone = await call<HistoryUndoResult>('POST', '/history/undo', { actor: 'owner', since: at, dry_run });
      expect(undone.body.items.find((i) => i.entity_id === skill.id)).toMatchObject({
        action: 'skip',
        applied: false,
        reason: expect.stringContaining('another skill has that name') as string,
      });
    }
    expect(names(skill.id)).toEqual({ name: 'ship', inFile: 'ship' });
  });
});
