// Master settings export / import (task VM-1543, SPEC §17.16.1): integrations, global config, prompts, skills and
// pipelines go from one master into a fresh one; secret values never travel; what exists stays; an integration whose
// secret is missing waits for the secrets file, one restricted to projects not here arrives disabled.
import type { Integration, SettingsArchive, SettingsImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

const KEY_VALUE = 'gm-not-a-real-key-31337'; // secret-scan: allow (fake)
const SKILL = `---\nname: changelog\ndescription: Write the changelog. Use when releasing.\n---\n\nBody.\n`;

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}

async function master(): Promise<Master> {
  const db = memoryDb();
  // As at master start (VM-819): integrations write through to their legacy records (an AI account's row).
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  const call: Master['call'] = async (method, url, payload) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { db, app, call };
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

async function seed(): Promise<void> {
  const { call, db } = src;
  expect((await call('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).status).toBe(201);
  expect((await call('POST', '/secrets', { name: 'ANTHROPIC_KEY', value: KEY_VALUE })).status).toBe(201);
  const gem = await call<Integration>('POST', '/integrations', {
    name: 'gem',
    provider: 'claude',
    kinds: ['ai'],
    auth: { method: 'token', secret: 'ANTHROPIC_KEY' },
  });
  expect(gem.status, JSON.stringify(gem.body)).toBe(201);
  // Its place in the account pool and its colour.
  db.repos.accounts.update(gem.body.id, { priority: 5, color: 3 });
  const alerts = await call('POST', '/integrations', {
    name: 'shop-alerts',
    provider: 'ntfy',
    kinds: ['notify'],
    url: 'https://ntfy.example.com',
    settings: { topic: 'shop' },
    allowed_projects: ['shop'],
  });
  expect(alerts.status, JSON.stringify(alerts.body)).toBe(201);
  expect((await call('PATCH', '/config', { models: { dev: { claude: { effort: 'low' } } } })).status).toBeLessThan(300);
  expect((await call('PUT', '/prompts/house-rules', { body: 'Be brief.\n' })).status).toBe(200);
  expect((await call('POST', '/skills', { content: SKILL })).status).toBe(201);
  db.repos.pipelines.create({
    project_id: null,
    name: 'nightly-check',
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [{ env: 'KEY', secret: 'ANTHROPIC_KEY' }],
    steps: [{ name: 'check', target: { http: { url: 'https://status.example.com/health' } } }],
    rollback_steps: [],
    created_by: 'owner',
  } as never);
  db.repos.nodes.create({ name: 'steamdeck', arch: 'amd64', labels: { gpu: 'none' }, work_windows: ['22:00-06:00'] });
}

describe('master settings export / import (VM-1543)', () => {
  it('moves the settings into a fresh master: secrets first, what exists stays, restrictions wait for projects', async () => {
    await seed();
    const res = await src.call<SettingsArchive>('GET', '/settings/export');
    expect(res.status).toBe(200);
    const archive = res.body;
    expect(JSON.stringify(archive)).not.toContain(KEY_VALUE);
    expect(archive.secrets).toEqual([{ name: 'ANTHROPIC_KEY', where: ['integration gem', 'pipeline nightly-check'] }]);
    expect(archive.config).toMatchObject({ models: { dev: { claude: { effort: 'low' } } } });
    const gem = archive.entities.integrations.find((i) => i.name === 'gem')!;
    expect(gem).toMatchObject({ provider: 'claude', auth: { method: 'token', secret: 'ANTHROPIC_KEY' } });
    expect(gem.account).toMatchObject({ priority: 5, color: 3 });
    expect(archive.entities.integrations.find((i) => i.name === 'shop-alerts')).toMatchObject({
      allowed_projects: ['shop'],
    });
    expect(archive.entities.nodes).toEqual([
      expect.objectContaining({ name: 'steamdeck', labels: { gpu: 'none' }, work_windows: ['22:00-06:00'] }),
    ]);

    // Without the secrets file: the account waits for its secret; nothing is written on a dry run.
    const dry = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive, dry_run: true });
    expect(dry.status).toBe(201);
    expect(dry.body.missing_secrets).toEqual(['ANTHROPIC_KEY']);
    // The account's priority comes with the account (VM-1728: no account order in the config).
    expect(dry.body.config).toEqual(['models.dev.claude.effort: (unset) → "low"']);
    const item = (r: SettingsImportResult, name: string) => r.items.find((i) => i.name === name);
    expect(item(dry.body, 'gem')).toMatchObject({
      action: 'skipped',
      reason: expect.stringMatching(/needs secret ANTHROPIC_KEY/),
    });
    expect(item(dry.body, 'shop-alerts')).toMatchObject({ action: 'created', disabled: true });
    expect(item(dry.body, 'steamdeck')).toMatchObject({ action: 'skipped' });
    expect(dst.db.repos.config.get()?.data ?? {}).not.toHaveProperty('modes');

    expect((await dst.call('POST', '/secrets', { name: 'ANTHROPIC_KEY', value: KEY_VALUE })).status).toBe(201);
    dst.db.repos.nodes.create({ name: 'steamdeck', arch: 'amd64' });
    const done = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(done.status).toBe(201);
    expect(done.body.missing_secrets).toEqual([]);
    expect(item(done.body, 'gem')).toMatchObject({ action: 'created' });
    expect(item(done.body, 'steamdeck')).toMatchObject({ action: 'updated' });
    const integrations = (await dst.call<{ items: Integration[] }>('GET', '/integrations')).body.items;
    expect(integrations.find((i) => i.name === 'gem')).toMatchObject({
      enabled: true,
      auth: { secret: 'ANTHROPIC_KEY' },
    });
    // Restricted to a project this master does not have yet: disabled, unrestricted until the owner sets it.
    expect(integrations.find((i) => i.name === 'shop-alerts')).toMatchObject({ enabled: false, allowed_projects: [] });
    expect(dst.db.repos.accounts.getByName('gem')).toMatchObject({ priority: 5, color: 3, secret: 'ANTHROPIC_KEY' });
    expect(dst.db.repos.config.get()?.data).toMatchObject({ models: { dev: { claude: { effort: 'low' } } } });
    expect((await dst.call<{ body: string }>('GET', '/prompts/house-rules')).body.body).toBe('Be brief.\n');
    expect(dst.db.repos.skills.byName(null, 'changelog')).toBeTruthy();
    const pipes = (await dst.call<{ items: { name: string; enabled: boolean }[] }>('GET', '/pipelines')).body.items;
    expect(pipes).toEqual([expect.objectContaining({ name: 'nightly-check', enabled: false })]);
    expect(dst.db.repos.nodes.getByName('steamdeck')).toMatchObject({
      labels: { gpu: 'none' },
      work_windows: ['22:00-06:00'],
    });

    // Again: nothing new; a prompt edited here meanwhile gets the archived body as a new version.
    expect((await dst.call('PUT', '/prompts/house-rules', { body: 'Changed here.\n' })).status).toBe(200);
    const again = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(again.body.items.filter((i) => i.action === 'created')).toEqual([]);
    expect(item(again.body, 'gem')).toMatchObject({ action: 'exists' });
    expect(item(again.body, 'house-rules')).toMatchObject({ action: 'updated' });
    expect(item(again.body, 'steamdeck')).toMatchObject({ action: 'unchanged' });
    expect(again.body.config).toEqual([]);
  });

  it('an archive that still names the research mode of a node is read as its current form (VM-2471)', async () => {
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    archive.entities.nodes = [
      { name: 'steamdeck', settings: { 'max_runs_per_mode.research': 1, 'runtime.allowed_modes': ['test', 'design'] } },
    ];
    dst.db.repos.nodes.create({ name: 'steamdeck', arch: 'amd64' });
    const done = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(done.body.items).toContainEqual({ entity: 'nodes', name: 'steamdeck', action: 'updated' });
    expect(done.body.notes).toContainEqual(expect.stringMatching(/^node steamdeck: .*max_runs_per_mode\.research/));
    expect(dst.db.repos.nodes.getByName('steamdeck')!.settings).toEqual({ 'runtime.allowed_modes': ['test'] });
  });

  it('a refused config is a note and not listed as imported; the rest is imported (VM-2823)', async () => {
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    archive.config = { workflow: { max_dev_runs: 'many' } };
    archive.entities.prompts = [{ name: 'house-rules', body: 'Be brief.\n' }];
    const done = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(done.body.config).toEqual([]);
    expect(done.body.notes).toContainEqual(expect.stringMatching(/^the config was not imported: /));
    expect(done.body.items).toContainEqual({ entity: 'prompts', name: 'house-rules', action: 'created' });
    expect(dst.db.repos.config.get()?.data ?? {}).not.toHaveProperty('workflow');
  });

  it('never carries danger switches and is owner only', async () => {
    src.db.repos.config.put({ permissions_presets: { allow_all: '2099-01-01T00:00:00Z' } } as never);
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    expect(JSON.stringify(archive.config)).not.toContain('allow_all');
    const tokens = new TokenService({ repos: src.db.repos });
    const shop = (await src.call<{ id: string }>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
    const res = await src.app.inject({
      method: 'GET',
      url: '/api/v1/settings/export',
      headers: { authorization: `Bearer ${ctl}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('keeps settings that are switched off, as the dry run says (VM-2246)', async () => {
    const OFF = { $null: true };
    const off = { backups: { interval_hours: OFF, keep: 3 }, transcripts: { keep_per_mode: OFF } };
    expect((await src.call('PATCH', '/config', off)).status).toBe(200);
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    const dry = (await dst.call<SettingsImportResult>('POST', '/settings/import', { archive, dry_run: true })).body;
    expect(dry.config.join('\n')).toMatch(/backups\.interval_hours: .* → null/);
    const res = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.config).toEqual(dry.config);
    expect(dst.db.repos.config.get()!.data).toMatchObject({
      backups: { interval_hours: null, keep: 3 },
      transcripts: { keep_per_mode: null },
    });
  });
});
