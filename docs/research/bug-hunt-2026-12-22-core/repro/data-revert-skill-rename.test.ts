// VM-2222: a history revert of a skill to a version from before a rename puts the old SKILL.md back without its rule
// "the name in the file is the name of the skill": the skill keeps its new name while its file says the old one. The
// next save of any other part of the skill then renames it back by itself (and answers 409 when the old name is taken).
// Undo of the rename says "applied", but the name stays.
// Expected (SPEC §13.2 / VM-104: frontmatter `name` = the skill name; §17.18: a revert is a consistent new version).
import type { HistoryUndoResult, Skill } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

/** A skill `release`, edited once, then renamed to `ship`; returns it as created. */
async function renamed(): Promise<{ skill: Skill; at: string }> {
  const made = await call<Skill>('POST', '/skills', { content: md('release', 'First text.') });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const edited = await call<Skill>('PATCH', `/skills/${made.body.id}`, { content: md('release', 'Second text.') });
  expect(edited.status, JSON.stringify(edited.body)).toBe(200);
  const now = await call<Skill>('PATCH', `/skills/${made.body.id}`, { name: 'ship' });
  expect(now.body).toMatchObject({ name: 'ship', content: md('ship', 'Second text.') }); // control: the file follows
  return { skill: made.body, at: now.body.updated_at };
}

describe('VM-2222 revert of a renamed skill', () => {
  it('name and file agree after a revert, so the next save does not rename the skill', async () => {
    const { skill } = await renamed();
    const back = await call('POST', '/history/revert', { entity: 'skill', id: skill.id, version: skill.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const reverted = row(skill.id);
    expect(reverted.content).toContain('First text.'); // control: the text is back
    const before = reverted.name;
    const saved = await call<Skill>('PATCH', `/skills/${skill.id}`, { files: { 'notes.md': 'A note.' } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect({ inFile: nameInFile(reverted), afterNextSave: saved.body.name }).toEqual({
      inFile: before,
      afterNextSave: before,
    });
  });

  it('undo of the rename brings the old name back, or says that it does not', async () => {
    const { skill, at } = await renamed();
    const undone = await call<HistoryUndoResult>('POST', '/history/undo', { actor: 'owner', since: at, dry_run: false });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    const item = undone.body.items.find((i) => i.entity === 'skill')!;
    const now = row(skill.id);
    expect({ applied: item.applied, name: now.name, inFile: nameInFile(now) }).not.toEqual({
      applied: true,
      name: 'ship',
      inFile: 'release',
    });
  });
});
