// VM-2222: a GitHub App that is uninstalled and installed again gets a new installation id, but `GitHubAppTokens` keeps the
// one it looked up first until the master restarts: every token is asked of the old installation and GitHub answers 404.
// Expected (SPEC §17.44, `app_installation_id` optional): without the setting the installation is the one on the
// integration's owner; a 404 of a remembered id is looked up again.
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import type { IntegrationConfig } from '../../../../packages/shared/src/index.js';
import { GitHubAppTokens } from '../../../../packages/master/src/git/github-app.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const HOUR = 3_600_000;
let clock: number;
/** The App's current installation on the owner. */
let installed: number;
let app: GitHubAppTokens;

beforeEach(() => {
  clock = Date.parse('2026-12-20T10:00:00Z');
  installed = 77;
  app = new GitHubAppTokens({
    now: () => clock,
    apiBase: () => 'https://api.github.com',
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (path === '/app') return json(200, { slug: 'vibem' });
      if (path === '/orgs/acme/installation') return json(200, { id: installed });
      const m = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path);
      // GitHub knows only the current installation.
      if (!m || Number(m[1]) !== installed) return json(404, { message: 'Not Found' });
      if (!m[2]) return json(200, { id: installed, account: { login: 'acme' }, permissions: { contents: 'write' } });
      if (init?.method !== 'POST') return json(405, {});
      return json(201, { token: `ghs_of_${installed}`, expires_at: new Date(clock + HOUR).toISOString() });
    },
  });
});

const cfg = (settings: Record<string, unknown> = {}) =>
  ({
    name: 'github',
    provider: 'github',
    url: null,
    settings: { owner: 'acme', app_id: '12', ...settings },
    auth: { method: 'app', secret: pem, extra: {} },
  }) as unknown as IntegrationConfig;

it('the git token works again after the App was reinstalled', async () => {
  expect(await app.installationToken(cfg())).toBe('ghs_of_77');
  installed = 88; // uninstalled and installed again by the owner
  clock += 2 * HOUR; // the cached token is over
  expect(await app.installationToken(cfg()).catch((e: Error) => e.message)).toBe('ghs_of_88');
});

it('the integration Test finds the new installation', async () => {
  expect((await app.describe(cfg())).id).toBe('77');
  installed = 88;
  expect(await app.describe(cfg()).then((d) => d.id, (e: Error) => e.message)).toBe('88');
});

it('control: a master started after the reinstall gets a token', async () => {
  installed = 88;
  expect(await app.installationToken(cfg())).toBe('ghs_of_88');
});
