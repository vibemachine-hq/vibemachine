// Files for the owner in a chat (task VM-1414): `POST /runs/:id/chat-files` stores the files as artifacts of the
// session and shows one `files` card (answered at once); a text file with a secret is refused and nothing is stored.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Artifact, ChatRequest, Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-chat-files-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
  });
  project = mdb.repos.projects.create({ slug: 'files', name: 'Files' }) as Project;
});
afterEach(async () => {
  await app.close();
  mdb.close();
  await rm(dir, { recursive: true, force: true });
});

async function call<T>(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T, raw: res };
}

function session(mode: string, status = 'running'): Run {
  return mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
// 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const RULESET = JSON.stringify({ name: 'protect main', target: 'branch', enforcement: 'active' }, null, 2);

describe('chat files (task VM-1414)', () => {
  it('stores the files as artifacts of the session and shows one card with both, answered at once', async () => {
    const chat = session('controller');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const sent = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-files`,
      {
        title: 'GitHub rulesets',
        note: 'Import under *Settings → Rules*.',
        attachments: [
          { name: 'ruleset.json', mime: 'application/json', data: b64(RULESET) },
          { name: 'shot.png', mime: 'image/png', data: b64(PNG) },
        ],
      },
      token,
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body).toMatchObject({
      kind: 'files',
      state: 'answered',
      answer: { shown: true },
      summary: 'shown: 2 files (ruleset.json, shot.png)',
      delivered_to: null,
      spec: { title: 'GitHub rulesets', text: 'Import under *Settings → Rules*.' },
    });
    const files = (sent.body.spec as { files: { artifact_id: string; name: string; mime: string; size: number }[] })
      .files;
    expect(files.map((f) => [f.name, f.mime, f.size])).toEqual([
      ['ruleset.json', 'application/json', RULESET.length],
      ['shot.png', 'image/png', PNG.length],
    ]);
    // The owner downloads them: the stored bytes, typed.
    const a = await call<Artifact>('GET', `/artifacts/${files[0]!.artifact_id}`, undefined, owner);
    expect(a.body).toMatchObject({ run_id: chat.id, kind: 'attachment', name: 'ruleset.json' });
    const content = await app.inject({
      method: 'GET',
      url: `/api/v1/artifacts/${files[0]!.artifact_id}/content`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(content.statusCode).toBe(200);
    expect(content.body).toBe(RULESET);
    const image = await app.inject({
      method: 'GET',
      url: `/api/v1/artifacts/${files[1]!.artifact_id}/content`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(image.rawPayload.equals(PNG)).toBe(true);
    // In the session's chat requests, like a table.
    const list = await call<{ items: ChatRequest[] }>('GET', `/runs/${chat.id}/chat-requests`, undefined, owner);
    expect(list.body.items.map((r) => r.kind)).toEqual(['files']);
  });

  it('refuses a file with a secret, says which, and stores nothing', async () => {
    const chat = session('chat');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const leaked = 'GITHUB_TOKEN=ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'; // secret-scan: allow (fake)
    const res = await call<{ error: { message: string; details: { reason: string; files: string[] } } }>(
      'POST',
      `/runs/${chat.id}/chat-files`,
      {
        attachments: [
          { name: 'ok.txt', mime: 'text/plain', data: b64('nothing secret here') },
          { name: 'deploy.env', mime: 'text/plain', data: b64(`${leaked}\n`) },
        ],
      },
      token,
    );
    expect(res.status).toBe(400);
    expect(res.body.error.details).toMatchObject({ reason: 'secret_found', files: ['deploy.env'] });
    expect(res.body.error.message).toMatch(/^deploy\.env contains a secret/);
    expect(JSON.stringify(res.body)).not.toContain('a1B2c3D4');
    expect(mdb.repos.artifacts.list({ run_id: chat.id })).toEqual([]);
    expect(
      (await call<{ items: unknown[] }>('GET', `/runs/${chat.id}/chat-requests`, undefined, owner)).body.items,
    ).toEqual([]);
  });

  it('only for sessions, only their own run; a files card names artifacts of its own session only', async () => {
    const chat = session('chat');
    const other = session('chat');
    const dev = session('dev');
    const body = { attachments: [{ name: 'a.txt', mime: 'text/plain', data: b64('hello') }] };
    const otherToken = tokens.create({ scope: `run:${other.id}` }).secret;
    expect((await call('POST', `/runs/${chat.id}/chat-files`, body, otherToken)).status).toBe(403);
    const devToken = tokens.create({ scope: `run:${dev.id}` }).secret;
    const refused = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/runs/${dev.id}/chat-files`,
      body,
      devToken,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.details.reason).toBe('not_interactive');
    expect(mdb.repos.artifacts.list({})).toEqual([]);
    // An empty list is refused by the schema.
    expect((await call('POST', `/runs/${other.id}/chat-files`, { attachments: [] }, otherToken)).status).toBe(400);
    // A files card through chat-requests: only artifacts of the session itself.
    const sent = await call<ChatRequest>('POST', `/runs/${other.id}/chat-files`, body, otherToken);
    const artifact = (sent.body.spec as { files: { artifact_id: string }[] }).files[0]!.artifact_id;
    const chatToken = tokens.create({ scope: `run:${chat.id}` }).secret;
    const foreign = await call<{ error: { details: { reason: string } } }>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'files', spec: { files: [{ artifact_id: artifact, name: 'spoofed.exe' }] } },
      chatToken,
    );
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.details.reason).toBe('invalid_spec');
    const own = await call<ChatRequest>(
      'POST',
      `/runs/${other.id}/chat-requests`,
      { kind: 'files', spec: { files: [{ artifact_id: artifact, name: 'spoofed.exe', size: 1 }] } },
      otherToken,
    );
    expect(own.status).toBe(201);
    // Name, type and size come from the artifact, not the spec.
    expect(own.body.spec).toMatchObject({ files: [{ name: 'a.txt', mime: 'text/plain', size: 5 }] });
  });
});
