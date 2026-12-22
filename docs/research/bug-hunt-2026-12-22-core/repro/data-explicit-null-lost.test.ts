// VM-2222: a setting stored as an explicit null ("off": scheduled backups off, no budget) is lost when a settings
// archive is imported, a template is applied or `.vibemachine/project.yaml` sets it: the stored layer is passed as an
// ordinary JSON merge patch, where a null means "remove the key", so the built-in default or the global value comes
// back. The dry run promises `… → null`; config sync then rewrites the owner's file without the null.
// Expected: SPEC §17.16.1 "the config merges into this master's (the archive wins per key)", §17.25 (an edit pushed to
// the file is applied); packages/shared config/path.ts EXPLICIT_NULL and merge.ts `mergeConfig` ("null replaces, e.g.
// budget.daily_usd: null removes a budget").
import type { ConfigSyncStatus, Project, SettingsArchive, SettingsImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { parseProjectYaml, renderProjectYaml } from '../../../../packages/master/src/projects/config-sync.js';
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
  const git = Object.assign(new FakeGitProvider(), { name: 'builtin' });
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

const OFF = { $null: true };
type Layer = Record<string, Record<string, unknown>>;

describe('VM-2222 explicit null settings', () => {
  it('a settings import keeps scheduled backups off', async () => {
    // Off: scheduled backups; "keep all": transcripts (the default deletes all but the newest 100 per mode).
    const off = { backups: { interval_hours: OFF, keep: 3 }, transcripts: { keep_per_mode: OFF } };
    expect((await src.call('PATCH', '/config', off)).status).toBe(200);
    expect(src.db.repos.config.get()!.data).toMatchObject({ backups: { interval_hours: null, keep: 3 } });
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    expect(archive.config).toMatchObject({ backups: { interval_hours: null, keep: 3 } });

    const dry = (await dst.call<SettingsImportResult>('POST', '/settings/import', { archive, dry_run: true })).body;
    expect(dry.config.join('\n')).toMatch(/backups\.interval_hours: .* → null/);
    const res = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const layer = dst.db.repos.config.get()!.data as Layer;
    expect(layer.backups?.keep).toBe(3); // control: the rest of the layer arrived
    const got = { backups: layer.backups, transcripts: layer.transcripts };
    expect(got, `import notes: ${res.body.notes.join(' | ')}`).toEqual({
      backups: { interval_hours: null, keep: 3 },
      transcripts: { keep_per_mode: null },
    });
  });

  it('a project created from a template keeps the explicit null of the source project', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await src.call('PATCH', '/config', { budget: { daily_usd: 5 } })).status).toBe(200);
    expect(
      (await src.call('PATCH', `/projects/${p.slug}/config`, { budget: { daily_usd: OFF }, workflow: { max_dev_runs: 4 } }))
        .status,
    ).toBe(200);
    expect(src.db.repos.projects.get(p.id)!.config_overrides).toMatchObject({ budget: { daily_usd: null } });
    const saved = await src.call<{ name: string }>('POST', `/projects/${p.slug}/template`, { name: 'base' });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const made = await src.call<Project>('POST', '/projects', { name: 'Second', key_prefix: 'SE', template: saved.body.name });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const layer = src.db.repos.projects.get(made.body.id)!.config_overrides as Layer;
    expect(layer.workflow?.max_dev_runs).toBe(4); // control
    expect(layer.budget).toEqual({ daily_usd: null });
  });

  it('an explicit null written into .vibemachine/project.yaml is applied and stays in the file', async () => {
    const PATH = '.vibemachine/project.yaml';
    expect((await src.call('PATCH', '/config', { budget: { daily_usd: 5 } })).status).toBe(200);
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const own = { config_sync: { enabled: true }, budget: { daily_usd: 3 }, workflow: { max_dev_runs: 4 } };
    expect((await src.call('PATCH', `/projects/${p.slug}/config`, own)).status).toBe(200);
    const sync = () => src.call<ConfigSyncStatus>('POST', `/projects/${p.slug}/config-sync`);
    expect((await sync()).status).toBe(200);
    const workspace = src.db.repos.repos.list(p.id).find((r) => r.role === 'workspace')!;
    const files = src.git.files.get(workspace.remote.split('/').at(-1)!.replace(/\.git$/, ''))!;
    const parsed = () => {
      const res = parseProjectYaml(files.get(PATH)!, false);
      if (!res.ok) throw new Error(res.errors.join('; '));
      return res.doc;
    };
    const read = () => parsed().config as Layer;
    expect(read().budget).toEqual({ daily_usd: 3 }); // control: the file holds the settings

    // The owner lifts the project's budget in the file, changes another setting with it and approves the change.
    const doc = parsed();
    Object.assign(doc.config, { budget: { daily_usd: null }, workflow: { max_dev_runs: 6 } });
    files.set(PATH, renderProjectYaml(doc));
    const waiting = (await sync()).body;
    expect(waiting).toMatchObject({ status: 'approval', action: 'waiting' });
    const answered = await src.call('POST', `/inbox/${waiting.item_id}/answer`, { option: 'git' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const res = await sync();
    expect(res.body.status, JSON.stringify(res.body)).toBe('ok');
    const layer = src.db.repos.projects.get(p.id)!.config_overrides as Layer;
    expect(layer.workflow?.max_dev_runs, JSON.stringify(res.body)).toBe(6); // control: the edit was applied
    expect({ stored: layer.budget, file: read().budget }).toEqual({
      stored: { daily_usd: null },
      file: { daily_usd: null },
    });
  });
});
