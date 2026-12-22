// VM-2222: a project controller edits another project's package list. The route guard resolves the target project
// from `?project=` first and only then from the body, while POST /packages and /packages/remove act on the body's
// `project`: `POST /packages?project=<own>` with `{project: <other>}` passes the guard and writes <other>.
// Expected: 403 (docs/API.md "Conventions": a controller:<project> token reaching another project's object — path
// `:id`, `?project=`, body — is refused; comment of `listProject` in packages/master/src/api/packages.ts, VM-895).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../../../../packages/shared/src/index.js';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

type App = Awaited<ReturnType<typeof buildApp>>;
let mdb: MasterDatabase;
let app: App;
let ctl: string;
let shop: Project;
let blog: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  blog = mdb.repos.projects.create({
    slug: 'blog',
    name: 'Blog',
    config_overrides: { packages: { project: ['ripgrep'] } },
  } as never);
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const post = (url: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${ctl}` }, payload });
const listOf = (p: Project) =>
  (mdb.repos.projects.get(p.id)?.config_overrides as { packages?: { project?: string[] } } | undefined)?.packages
    ?.project ?? [];

describe('a project controller and another project named in the body', () => {
  it('control: without the query the guard refuses it', async () => {
    const r = await post('/packages', { attrs: ['jq'], project: blog.slug });
    expect(r.statusCode).toBe(403);
    expect(listOf(blog)).toEqual(['ripgrep']);
  });

  it('POST /packages?project=<own> does not add packages to the other project', async () => {
    const r = await post(`/packages?project=${shop.slug}`, { attrs: ['jq'], project: blog.slug });
    expect({ status: r.statusCode, blog: listOf(blog) }).toEqual({ status: 403, blog: ['ripgrep'] });
  });

  it('POST /packages/remove?project=<own> does not remove packages of the other project', async () => {
    const r = await post(`/packages/remove?project=${shop.slug}`, { attrs: ['ripgrep'], project: blog.slug });
    expect({ status: r.statusCode, blog: listOf(blog) }).toEqual({ status: 403, blog: ['ripgrep'] });
  });
});
