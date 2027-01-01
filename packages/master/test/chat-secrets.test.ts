// The secret widget (task VM-995): a `secret` chat request; the owner pastes a value, generates an SSH key pair or picks
// an existing secret. The service with a fake delivery: what the session gets (only name/scope/type/public key), what
// the vault stores, the order (nothing stored when the delivery fails), scopes and refusals. The real platform with the
// transcript, database, log and file scans is in scenarios-chat-requests.e2e.test.ts.
import { randomBytes } from 'node:crypto';
import type { ChatRequest, Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import type { EventBus } from '../src/events/index.js';
import { HttpError } from '../src/errors.js';
import { Redactor } from '../src/redact.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { ChatSecrets } from '../src/runs/chat-secrets.js';
import { redactExceptSecretInputs, SECRET_INPUT_FIELDS } from '../src/secrets/inline.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let vault: SecretVault;
let project: Project;
let delivered: { run: string; text: string }[];
let events: { type: string; summary: string; data?: unknown }[];
let failNext: boolean;
let svc: ChatRequests;

beforeEach(() => {
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  project = mdb.repos.projects.create({ name: 'Deploy', slug: 'deploy' } as never) as Project;
  delivered = [];
  events = [];
  failNext = false;
  const bus = {
    publish: (e: (typeof events)[number]) => {
      events.push(e);
      return e as never;
    },
  } as unknown as Pick<EventBus, 'publish'>;
  svc = new ChatRequests({
    repos: mdb.repos,
    events: bus,
    secrets: new ChatSecrets({ vault, repos: mdb.repos, events: bus }),
    deliver: async (run, _project, text) => {
      if (failNext) throw new HttpError(503, 'unavailable', 'node unreachable');
      delivered.push({ run: run.id, text });
      return run;
    },
  });
});
afterEach(() => mdb.close());

function session(mode = 'controller', projectId = project.id): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
}

/** Base64 of the public key blob inside an `openssh-key-v1` private key. */
function openSshPublicBlob(pem: string): string {
  const raw = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  let at = 'openssh-key-v1\0'.length;
  const str = () => {
    const len = raw.readUInt32BE(at);
    const out = raw.subarray(at + 4, at + 4 + len);
    at += 4 + len;
    return out;
  };
  str(); // cipher
  str(); // kdf
  str(); // kdf options
  at += 4; // number of keys
  return str().toString('base64');
}

const ask = (spec: Record<string, unknown>, run = session()): ChatRequest =>
  svc.create(run.id, { kind: 'secret', spec }, undefined, 'controller');

describe('the secret widget (task VM-995)', () => {
  it('a pasted value goes to the vault for the project; the session, the request and events get only the name', async () => {
    const value = `paste-${randomBytes(8).toString('hex')}`;
    const req = ask({ name: 'API_TOKEN', type: 'token', description: 'For the deploy' });
    expect(req.spec).toMatchObject({ scope: 'project', project: 'deploy', type: 'token' });
    // The delivery fails: nothing is stored, the request stays answerable.
    failNext = true;
    const input = { source: 'value', name: 'API_TOKEN', secret: { value } };
    await expect(svc.answer(req.id, input, 'owner')).rejects.toThrow('node unreachable');
    expect(vault.get('API_TOKEN')).toBeUndefined();
    failNext = false;
    const done = await svc.answer(req.id, input, 'owner');
    expect(done.answer).toEqual({ name: 'API_TOKEN', scope: 'project', type: 'token', project: 'deploy' });
    expect(done.summary).toBe('API_TOKEN (project deploy, Token)');
    expect(vault.reveal('API_TOKEN', { projectId: project.id })).toBe(value);
    expect(vault.get('API_TOKEN')).toMatchObject({ project_ids: [project.id], created_for: null });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text.split('\n')[0]).toBe(
      `[chat request ${req.id} answered] Secret API_TOKEN → API_TOKEN (project deploy, Token)`,
    );
    const seen = JSON.stringify({ delivered, done, stored: mdb.repos.chatRequests.get(req.id), events });
    expect(seen).not.toContain(value);
    // Asked, delivered (VM-3158), stored, answered.
    expect(events.map((e) => e.type)).toEqual([
      'run.chat_request',
      'run.chat_request',
      'secret.put',
      'run.chat_request',
    ]);
  });

  it('a generated SSH key pair: the session gets the public key, the vault an OpenSSH private key of that pair', async () => {
    const req = ask({ name: 'WEB_KEY', type: 'ssh_private_key', scope: 'global', public_key_hint: 'authorized_keys' });
    const done = await svc.answer(req.id, { source: 'generate', name: 'WEB_KEY' }, 'owner');
    const answer = done.answer as { public_key: string };
    expect(done.answer).toMatchObject({ name: 'WEB_KEY', scope: 'global', type: 'ssh_private_key' });
    expect(answer.public_key).toMatch(/^ssh-ed25519 \S+ vibemachine-web_key$/);
    expect(done.summary).toBe('WEB_KEY (global, SSH private key, key pair generated)');
    const priv = vault.reveal('WEB_KEY');
    expect(priv).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    expect(vault.get('WEB_KEY')?.project_ids).toEqual([]);
    // The stored key is the pair of the delivered public key (OpenSSH's container carries the public blob).
    expect(answer.public_key.split(' ')[1]).toBe(openSshPublicBlob(priv));
    expect(delivered[0]!.text).toContain(answer.public_key);
    expect(delivered[0]!.text).not.toContain('PRIVATE KEY');
  }, 15_000);

  it('picks an existing secret: global or scoped to the project; another project’s is refused', async () => {
    vault.put({ name: 'SHARED', value: 'v1', project_ids: [] });
    vault.put({ name: 'MINE', value: 'v2', project_ids: [project.id] });
    const other = mdb.repos.projects.create({ name: 'Other', slug: 'other' } as never) as Project;
    vault.put({ name: 'THEIRS', value: 'v3', project_ids: [other.id] });
    const spec = { name: 'SOME_KEY', type: 'user_password' };
    const a = await svc.answer(ask(spec).id, { source: 'existing', name: 'SHARED' }, 'owner');
    expect(a.answer).toEqual({ name: 'SHARED', scope: 'global', type: 'user_password' });
    const b = await svc.answer(ask(spec).id, { source: 'existing', name: 'MINE' }, 'owner');
    expect(b.answer).toEqual({ name: 'MINE', scope: 'project', type: 'user_password', project: 'deploy' });
    const c = ask(spec);
    await expect(svc.answer(c.id, { source: 'existing', name: 'THEIRS' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'secret_out_of_scope' },
    });
    await expect(svc.answer(c.id, { source: 'existing', name: 'NOPE' }, 'owner')).rejects.toMatchObject({
      statusCode: 404,
    });
    // Creating over an existing name or a system secret is refused; the window offers "use existing" instead.
    await expect(
      svc.answer(c.id, { source: 'value', name: 'MINE', secret: { value: 'x' } }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'secret_exists' } });
    expect(vault.reveal('MINE')).toBe('v2');
    await expect(svc.answer(c.id, { source: 'generate', name: 'VIBEM_DEPLOY_KEY_X' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'system_secret' },
    });
    // A value in a field of another kind is refused, with no echo of it.
    const bad = svc.answer(c.id, { source: 'value', name: 'NEW', value: 'leaky-value' }, 'owner');
    await expect(bad).rejects.toMatchObject({ statusCode: 400 });
    await expect(bad).rejects.not.toThrow(/leaky-value/);
    expect(svc.get(c.id, undefined).state).toBe('pending');
  });

  it('the global controller names the project of a project secret; specs are checked', async () => {
    const internal = mdb.repos.projects.create({ name: 'VibeMachine', slug: 'vibemachine', internal: true } as never);
    const global = session('controller', (internal as Project).id);
    expect(() => ask({ name: 'K', type: 'token' }, global)).toThrow(/needs a project/);
    expect(ask({ name: 'K', type: 'token', project: project.id }, global).spec).toMatchObject({ project: 'deploy' });
    expect(ask({ name: 'K', type: 'token', scope: 'global' }, global).spec).toMatchObject({ scope: 'global' });
    expect(() => ask({ name: 'K', type: 'token', project: 'missing' }, global)).toThrow(/project not found/);
    expect(() => ask({ name: 'bad name', type: 'token' })).toThrow(/invalid secret request/);
    expect(() => ask({ name: 'K', type: 'password' })).toThrow(/invalid secret request/);
  });

  it("the answer route's pasted value is exempt from the body redaction (a value that equals a known secret)", () => {
    const redactor = new Redactor();
    redactor.addSecret('known-secret-value');
    const paths = SECRET_INPUT_FIELDS['/api/v1/chat-requests/:id/answer']!;
    const body = {
      answer: { source: 'value', name: 'N', secret: { value: 'known-secret-value' }, scope: 'known-secret-value' },
    };
    expect(redactExceptSecretInputs(body, paths, (b) => redactor.redactValues(b))).toEqual({
      answer: { source: 'value', name: 'N', secret: { value: 'known-secret-value' }, scope: '[REDACTED]' },
    });
  });
});
