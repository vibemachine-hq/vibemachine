// VM-1223 backend bug hunt, chat requests: two overlapping answers of one `secret` request (double submit, two tabs).
// Both pass prepare() (the name does not exist yet), both are delivered, both run store() — vault.put() upserts — and
// only then the second resolve fails with 409. The vault ends up with the *losing* submit's value while the request
// (and the session's first message) carry the winner's answer. With `source: generate` that is a private key in the
// vault that does not match the public key the session was told to install as a deploy key.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ChatRequests } from '../../../../packages/master/src/runs/chat-requests.js';
import { ChatSecrets } from '../../../../packages/master/src/runs/chat-secrets.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let vault: SecretVault;
let project: Project;
let delivered: string[];
let svc: ChatRequests;

beforeEach(() => {
  mdb = memoryDb();
  vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  project = mdb.repos.projects.create({ name: 'Deploy', slug: 'deploy' } as never) as Project;
  delivered = [];
  svc = new ChatRequests({
    repos: mdb.repos,
    secrets: new ChatSecrets({ vault, repos: mdb.repos }),
    // The real delivery awaits the node.
    deliver: async (run, _project, text) => {
      await new Promise((r) => setTimeout(r, 10));
      delivered.push(text.split('\n')[0]!);
      return run;
    },
  });
});
afterEach(() => mdb.close());

describe('secret request double submit (VM-1223 repro)', () => {
  it('the vault keeps the value of the answer the request records', async () => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const req = svc.create(
      run.id,
      { kind: 'secret', spec: { name: 'DEPLOY_TOKEN', type: 'token' } } as never,
      undefined,
      'owner',
    );
    const first = svc.answer(req.id, { source: 'value', name: 'DEPLOY_TOKEN', secret: { value: 'token-one' } }, 'owner');
    const second = svc.answer(
      req.id,
      { source: 'value', name: 'DEPLOY_TOKEN', secret: { value: 'token-two' } },
      'owner',
    );
    const results = await Promise.allSettled([first, second]);
    // The first wins, the second gets 409 not_pending ...
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    // ... so its value must not be what the vault holds now.
    expect.soft(vault.reveal('DEPLOY_TOKEN')).toBe('token-one');
    expect.soft(delivered).toHaveLength(1);
  });
});
