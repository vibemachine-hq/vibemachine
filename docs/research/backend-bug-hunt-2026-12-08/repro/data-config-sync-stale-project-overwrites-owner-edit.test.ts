/* eslint-disable @typescript-eslint/no-explicit-any -- YAML documents edited loosely */
// VM-1223 repro (data): config sync (SPEC §17.25) reads the project before it awaits the git read of
// .vibemachine/project.yaml, then compares the *stale* DB document with the base. An owner config edit made while the
// read is in flight is taken for "only the file changed", and apply() patches the current config to the file's:
// the owner's edit is silently overwritten instead of raising the conflict item that simultaneous edits get.
import { CONFIG_SYNC_PATH, type Project, type ProjectYaml } from '../../../../packages/shared/src/index.js';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import YAML from '../../../../packages/master/node_modules/yaml/dist/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { renderProjectYaml } from '../../../../packages/master/src/projects/config-sync.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let project: Project;
let repo: string;

async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const fileDoc = () => YAML.parse(git.files.get(repo)!.get(CONFIG_SYNC_PATH)!) as ProjectYaml;
const config = async () =>
  (await call<{ data: Record<string, any> }>('GET', '/projects/shop/config')).body.data as Record<string, any>;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens, git });
  project = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
  const ws = db.repos.repos.list(project.id).find((r) => r.role === 'workspace')!;
  repo = ws.remote
    .split('/')
    .at(-1)!
    .replace(/\.git$/, '');
  await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { targeted_tests: false } } });
  expect((await call('PATCH', '/projects/shop/config', { config_sync: { enabled: true } })).status).toBe(200);
  expect((await call('POST', '/projects/shop/config-sync')).status).toBe(200);
});
afterEach(async () => {
  await app.close();
  db.close();
});

it('an owner edit made while the sync reads the file is not overwritten by the file (conflict instead)', async () => {
  // Someone pushes an edit to the file in git.
  const doc = fileDoc();
  (doc.config as any).prompt_builder.dev.max_tasks = 2;
  git.files.get(repo)!.set(CONFIG_SYNC_PATH, renderProjectYaml(doc));

  // While the sync's git read is in flight (a provider HTTP call), the owner changes the same key in VibeMachine.
  const readFile = git.readFile.bind(git);
  let once = true;
  git.readFile = async (input) => {
    if (once) {
      once = false;
      const res = await call('PATCH', '/projects/shop/config', { prompt_builder: { dev: { max_tasks: 7 } } });
      expect(res.status).toBe(200);
    }
    return readFile(input);
  };
  const res = await call<{ action: string; status: string }>('POST', '/projects/shop/config-sync');

  // Both sides changed since the last sync: SPEC §17.25 / the conflict test expect a conflict item, nothing applied.
  expect((await config()).prompt_builder.dev.max_tasks).toBe(7);
  expect(res.body).toMatchObject({ status: 'conflict', action: 'waiting' });
});
