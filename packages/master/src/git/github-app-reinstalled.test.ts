// A GitHub App that is uninstalled and installed again gets a new installation id (VM-2315, found by VM-2222): without
// `app_installation_id` (SPEC §17.44) the installation is the one on the integration's owner, so a remembered id GitHub
// answers 404 for is looked up again, Test always looks it up, and a cached token GitHub refuses is replaced.
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import type { IntegrationConfig } from '@vibem/shared';
import { GitHubIntegrationAdapter } from './github-adapter.js';
import { GitHubAppTokens } from './github-app.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const HOUR = 3_600_000;
let clock: number;
/** The App's current installation on the owner. */
let installed: number | null;
let app: GitHubAppTokens;
/** `METHOD path` of every call. */
let calls: string[];
let fetch: (url: string, init: RequestInit) => Promise<Response>;

beforeEach(() => {
  clock = Date.parse('2026-12-20T10:00:00Z');
  installed = 77;
  calls = [];
  fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method ?? 'GET'} ${path}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === '/app') return json(200, { slug: 'vibem' });
    if (path === '/orgs/acme/installation') {
      return installed ? json(200, { id: installed }) : json(404, { message: 'Not Found' });
    }
    if (path === '/users/acme/installation') return json(404, { message: 'Not Found' });
    if (path === '/repos/acme/shop') {
      const auth = (init.headers as Record<string, string>).authorization;
      if (auth !== `Bearer ghs_of_${installed}`) return json(401, { message: 'Bad credentials' });
      return json(200, {
        name: 'shop',
        full_name: 'acme/shop',
        owner: { login: 'acme' },
        clone_url: 'c',
        html_url: 'h',
      });
    }
    if (path === '/users/acme') return json(200, { login: 'acme', type: 'Organization' });
    const m = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(path);
    // GitHub knows only the current installation.
    if (!m || Number(m[1]) !== installed) return json(404, { message: 'Not Found' });
    if (!m[2]) return json(200, { id: installed, account: { login: 'acme' }, permissions: { contents: 'write' } });
    return json(201, { token: `ghs_of_${installed}`, expires_at: new Date(clock + HOUR).toISOString() });
  };
  app = new GitHubAppTokens({ now: () => clock, apiBase: () => 'https://api.github.com', fetch });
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
  expect(
    await app.describe(cfg()).then(
      (d) => d.id,
      (e: Error) => e.message,
    ),
  ).toBe('88');
});

it('Test also drops the cached token of the old installation', async () => {
  expect(await app.installationToken(cfg())).toBe('ghs_of_77');
  installed = 88;
  await app.describe(cfg());
  expect(await app.installationToken(cfg())).toBe('ghs_of_88');
});

it('a per-run token is minted on the new installation', async () => {
  const req = { run_id: 'r1', repos: ['shop'], write: false, ttl_s: 60 };
  expect((await app.mint(cfg(), req)).token).toBe('ghs_of_77');
  installed = 88;
  expect((await app.mint(cfg(), req)).token).toBe('ghs_of_88');
});

it('a git call refused with the cached token is made once more with a new one', async () => {
  clock = Date.now(); // the adapter runs on the real clock
  const git = new GitHubIntegrationAdapter({ fetch }).facets.git(cfg());
  expect((await git.getRepo('shop'))?.fullName).toBe('acme/shop');
  installed = 88; // the cached token is not over yet, but GitHub refuses it
  expect((await git.getRepo('shop'))?.fullName).toBe('acme/shop');
  expect(calls.filter((c) => c === 'GET /repos/acme/shop')).toHaveLength(3);
});

it('an App that stays uninstalled is named, and works once it is installed again', async () => {
  await app.installationToken(cfg());
  installed = null;
  clock += 2 * HOUR;
  await expect(app.installationToken(cfg())).rejects.toThrow('the GitHub App is not installed on acme');
  installed = 88;
  expect(await app.installationToken(cfg())).toBe('ghs_of_88');
});

it('an installation id the owner set is never replaced', async () => {
  const set = cfg({ app_installation_id: '77' });
  installed = 88;
  await expect(app.installationToken(set)).rejects.toThrow(/refused an installation token \(404/);
  await expect(app.describe(set)).rejects.toThrow('the GitHub App has no installation 77');
  expect(calls).not.toContain('GET /orgs/acme/installation');
});

it('control: a master started after the reinstall gets a token', async () => {
  installed = 88;
  expect(await app.installationToken(cfg())).toBe('ghs_of_88');
});
