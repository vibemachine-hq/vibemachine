// VM-1280 (found by the VM-1223 backend bug hunt): two overlapping answers of one `secret` request (double submit,
// two tabs). Before the fix both passed prepare(), both were delivered and both ran store() (vault.put() upserts), so
// the vault kept the losing submit's value while the request carried the winner's. The per-request reservation of
// answer() (VM-1279) now refuses the second answer with 409 not_pending before anything is delivered or stored.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { ChatSecrets } from '../src/runs/chat-secrets.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';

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

describe('secret request double submit (VM-1280)', () => {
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
    const first = svc.answer(
      req.id,
      { source: 'value', name: 'DEPLOY_TOKEN', secret: { value: 'token-one' } },
      'owner',
    );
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
