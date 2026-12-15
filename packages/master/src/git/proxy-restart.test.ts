import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { createMasterDatabase } from '../db/index.js';
import { Redactor } from '../redact.js';
import { GitReadProxy, registerGitReadProxy, NODE_PROXY_TTL_MS } from './read-proxy.js';

it('keeps agent and node push grants across a database reopen with independent lifetimes (VM-2013)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-git-grants-'));
  const path = join(dir, 'master.db');
  let db = createMasterDatabase({ path });
  const app = Fastify();
  try {
    let now = Date.now();
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const branch = `vibem/run-${run.id}`;
    const before = new GitReadProxy(() => now, db.repos.gitGrants);
    const stale = before.issue(run.id).token;
    const agent = before.issue(run.id, 'project', { branch }).token;
    const node = before.issueNode(run.id, project.id, { branch }).token;
    db.close();
    db = createMasterDatabase({ path });
    db.repos.gitGrants.recover();
    const after = new GitReadProxy(() => now, db.repos.gitGrants);
    expect(after.access(stale)).toBeUndefined();
    expect(after.access(agent)).toEqual({ runId: run.id, scope: 'project', push: { branch } });
    expect(after.access(node)).toMatchObject({ node: true, projectId: project.id, push: { branch } });
    // A missing upstream returns 404 only after authentication and the push grant check.
    registerGitReadProxy(app, after, { resolve: () => Promise.resolve(undefined) }, undefined, undefined, {
      mayPush: () => true,
      limits: () => ({ maxBlobBytes: 1024, maxBytes: 4096 }),
      onPush: () => undefined,
    });
    const check = async (token: string) =>
      (
        await app.inject({
          method: 'GET',
          url: '/git-proxy/app.git/info/refs?service=git-receive-pack',
          headers: { authorization: `Basic ${Buffer.from('vibem-run:' + token).toString('base64')}` },
        })
      ).statusCode;
    for (const token of [agent, node]) {
      expect(await check(token)).toBe(404);
      expect(new Redactor().redactString(token)).not.toBe(token);
      expect(db.repos.gitGrants.get(token)).toBeUndefined();
    }
    db.repos.runs.update(run.id, { status: 'lost' });
    expect(await check(agent)).toBe(401);
    expect(await check(node)).toBe(404);
    now += NODE_PROXY_TTL_MS;
    expect(await check(node)).toBe(401);
    const replacement = after.issueNode(run.id, project.id).token;
    after.revokeNode(run.id);
    expect(after.access(replacement)).toBeUndefined();
  } finally {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
