/**
 * VM-2222: `POST /git/remote-access` (VM-2185: test a remote before its project exists) takes a pasted credential
 * `{"value"}`, but the route is missing from SECRET_INPUT_FIELDS. When the pasted value is one the vault already holds
 * (the same access token another repo or integration uses, the same SSH key), the request-body redaction turns it into
 * `[REDACTED]` and the test answers "authentication failed" for a correct credential.
 * Expected: secrets/inline.ts "a pasted secret must reach the vault intact even when the same value is already
 * registered"; API.md /git/remote-access: tests "the credential the form holds". Saving the repo does take the value.
 */
import type { RepoAccessResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { generateDeployKey } from '../../../../packages/master/src/git/ssh.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const TOKEN = 'fake-access-token-0123456789'; // secret-scan: allow (fake)
const HOST = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6';
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let used: string[];

beforeEach(async () => {
  used = [];
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
    lsRemote: (url: string, c: { username: string; password: string }) => {
      used.push(c.password);
      return c.password === TOKEN
        ? Promise.resolve({ main: 'a'.repeat(40) })
        : Promise.reject(new Error(`git ls-remote ${url} failed: fatal: Authentication failed for '${url}'`));
    },
    pushProbeHttp: async () => ({ status: 200, smart: true }),
    pipelineSsh: { keyscan: async () => [HOST] },
    lsRemoteSsh: async () => ({ heads: { main: 'a'.repeat(40) } }),
    pushProbeSsh: async () => undefined,
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const post = async (url: string, payload: object) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    payload,
  });
  return { status: res.statusCode, body: res.json() as RepoAccessResult };
};
const test = (credential: object, remote = 'https://git.example.com/team/app.git') =>
  post('/git/remote-access', { remote, credential });

it('control: a pasted token the vault does not hold works', async () => {
  expect((await test({ value: TOKEN })).body).toMatchObject({ ok: true });
});

it('a pasted token the vault already holds works too', async () => {
  expect((await post('/secrets', { name: 'TEAM_GIT', value: TOKEN })).status).toBe(201);
  const res = await test({ value: TOKEN });
  expect.soft(used).toEqual([TOKEN]);
  expect(res.body).toMatchObject({ ok: true, error: null });
});

it('a pasted SSH key the vault already holds works too', async () => {
  const key = generateDeployKey().trim();
  expect((await post('/secrets', { name: 'TEAM_KEY', value: key })).status).toBe(201);
  const res = await test({ value: key }, 'ssh://git@git.example.com/team/app.git');
  expect(res.status, JSON.stringify(res.body)).toBe(200); // now: 400 "an ssh remote needs an SSH private key"
});
