// Push on demand (task VM-154) through the real `vibem` CLI inside a session on a real master + in-process node: the
// session commits, runs `vibem run push` and keeps running; the node pushes only the run branch to the bare remote.
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Run, RunGitStatus, RunPushResult } from '@vibem/shared';
import { writeFileSync } from 'node:fs';
import type { RunControl } from '@vibem/node';
import { afterEach, describe, expect, it } from 'vitest';
import { TokenService } from '../src/auth/tokens.js';
import { git } from './scenarios/git-server.js';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
let out: string | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
  if (out) await rm(out, { recursive: true, force: true });
  out = undefined;
});

function recordingControl(calls: string[]): RunControl {
  return {
    pause: (id) => (calls.push(`pause ${id}`), Promise.resolve()),
    resume: (id) => (calls.push(`resume ${id}`), Promise.resolve()),
    update: () => Promise.resolve(),
    kill: () => Promise.resolve('exited'),
    stopChild: (_id, c) => Promise.resolve(c),
  };
}

describe('push on demand (VM-154)', () => {
  it(
    "vibem run push in a live run pushes only the run's branch; the second call within a minute is refused",
    { timeout: 90_000 },
    async () => {
      const calls: string[] = [];
      out = await mkdtemp(join(tmpdir(), 'vibem-push-'));
      world = await createWorld({ runControl: recordingControl(calls) });
      const w = world;
      const mainBefore = git(w.bare, 'rev-parse', 'main');
      w.queue = [
        JSON.stringify({
          turns: [
            {
              steps: [
                { write: { path: 'early.txt', content: 'saved early\n' } },
                { commit: 'feat: early work' },
                // The run also moves its local main and makes another branch: neither may reach the remote.
                { shell: 'git branch -f main HEAD && git branch side HEAD' },
                {
                  shell:
                    `vibem run push --json > ${out}/push1.json 2>&1; ` +
                    `vibem run push > ${out}/push2.txt 2>&1; echo $? > ${out}/code2; touch ${out}/done`,
                },
                { hang: true },
              ],
            },
          ],
        }),
      ];
      const res = await w.api<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(res.status).toBe(201);
      const runId = res.body.id;
      await until(() => existsSync(join(out!, 'done')) || null, 60_000);
      const branch = `vibem/run-${runId}`;

      const first = JSON.parse(readFileSync(join(out, 'push1.json'), 'utf8')) as RunPushResult;
      expect(first.run_id).toBe(runId);
      expect(first.repos).toEqual([
        {
          repo: 'workspace',
          branch,
          status: 'pushed',
          sha: expect.stringMatching(/^[0-9a-f]{40}$/),
          commits: 1,
          error: null,
        },
      ]);
      // On the remote while the run still runs: the run branch at the pushed sha; main and other branches untouched.
      expect((w.db.repos.runs.get(runId) as Run).status).toBe('running');
      expect(git(w.bare, 'rev-parse', branch)).toBe(first.repos[0]!.sha);
      expect(git(w.bare, 'log', '--format=%s', '-1', branch)).toBe('feat: early work');
      expect(git(w.bare, 'rev-parse', 'main')).toBe(mainBefore);
      expect(git(w.bare, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', branch]);
      // The run was frozen for the import (the recording control of the local node).
      expect(calls).toEqual([`pause ${runId}`, `resume ${runId}`]);

      // Rate limit: the second call right after is refused with a retry hint (CLI exit ≠ 0).
      expect(readFileSync(join(out, 'push2.txt'), 'utf8')).toMatch(/at most once per 60 s per run; try again in \d+ s/);
      expect(readFileSync(join(out, 'code2'), 'utf8').trim()).not.toBe('0');
      const pushed = w.db.repos.events.list({ type: 'run.pushed' });
      expect(pushed).toHaveLength(1);
      expect(pushed[0]).toMatchObject({ actor: `run:${runId}`, run_id: runId });

      // Another run's token cannot push this run (a run token pushes only its own).
      const sibling = w.db.repos.runs.create({
        project_id: w.project.id,
        mode: 'dev',
        provider: 'codex',
        model: 'm',
        effort: 'low',
        status: 'running',
      } as never) as Run;
      const other = new TokenService({ repos: w.db.repos }).create({ scope: `run:${sibling.id}` }).secret;
      const forbidden = await w.api<{ error: { message: string } }>('POST', `/runs/${runId}/push`, undefined, other);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.message).toMatch(/only push its own run/);
      // The owner may push a run too, rate limited like the run itself.
      const limited = await w.api<{ error: { details: { retry_after_s: number } } }>('POST', `/runs/${runId}/push`);
      expect(limited.status).toBe(429);
      expect(limited.body.error.details.retry_after_s).toBeGreaterThan(0);

      // Post-run git works as before: the stopped run's branch is still there; an ended run cannot push on demand.
      await w.api('POST', `/runs/${runId}/stop`, { kill: true });
      const ended = await w.waitEnded(runId);
      expect(ended.commits.map((c) => c.message)).toEqual(['feat: early work']);
      const late = await w.api<{ error: { details: { reason: string } } }>('POST', `/runs/${runId}/push`);
      expect(late.status).toBe(409);
      expect(late.body.error.details.reason).toBe('not_running');
    },
  );
});

describe('run branch status while it runs (VM-944)', () => {
  it(
    'GET /runs/:id/git: local commits before the first push; after an agent push and a push on demand the pushed sha and newer local commits',
    { timeout: 90_000 },
    async () => {
      const calls: string[] = [];
      out = await mkdtemp(join(tmpdir(), 'vibem-gitstatus-'));
      world = await createWorld({ runControl: recordingControl(calls) });
      const w = world;
      const wait = (f: string) => `while [ ! -f ${out}/${f} ]; do sleep 0.1; done`;
      w.queue = [
        JSON.stringify({
          turns: [
            {
              steps: [
                { write: { path: 'a.txt', content: 'a\n' } },
                { commit: 'feat: a' },
                { write: { path: 'b.txt', content: 'b\n' } },
                { commit: 'feat: b' },
                { shell: `touch ${out}/ready1; ${wait('go1')}` },
                // The agent's own push of the run branch through the master's git proxy (VM-806), then one more commit.
                {
                  shell:
                    `git push origin "HEAD:refs/heads/$(git rev-parse --abbrev-ref HEAD)" > ${out}/agent-push.txt 2>&1; ` +
                    `echo $? > ${out}/agent-push.code`,
                },
                { write: { path: 'c.txt', content: 'c\n' } },
                { commit: 'feat: c' },
                { shell: `touch ${out}/ready2; ${wait('go2')}` },
                { shell: `vibem run push --json > ${out}/push.json 2>&1; touch ${out}/ready3` },
                { hang: true },
              ],
            },
          ],
        }),
      ];
      const res = await w.api<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
      expect(res.status).toBe(201);
      const runId = res.body.id;
      const branch = `vibem/run-${runId}`;
      const status = async () => {
        const r = await w.api<RunGitStatus>('GET', `/runs/${runId}/git`);
        expect(r.status).toBe(200);
        return r.body;
      };

      // Before the first push: the run branch with 2 local commits, nothing pushed; read frozen, then thawed.
      await until(() => existsSync(join(out!, 'ready1')) || null, 60_000);
      const before = await status();
      expect(before).toMatchObject({ run_id: runId, source: 'node', error: null });
      expect(before.repos).toEqual([
        {
          repo: 'workspace',
          branch,
          commits: 2,
          sha: expect.stringMatching(/^[0-9a-f]{40}$/),
          message: 'feat: b',
          pushed: null,
          unpushed: 2,
          error: null,
        },
      ]);
      expect(calls).toEqual([`pause ${runId}`, `resume ${runId}`]);
      // The page polls: within the interval the master answers from its last read without freezing the run again.
      expect((await status()).repos[0]!.sha).toBe(before.repos[0]!.sha);
      expect(calls).toHaveLength(2);
      expect(git(w.bare, 'branch', '--format=%(refname:short)')).not.toContain(branch);

      writeFileSync(join(out, 'go1'), '');
      await until(() => existsSync(join(out!, 'ready2')) || null, 60_000);
      expect(readFileSync(join(out, 'agent-push.code'), 'utf8').trim()).toBe('0');
      // Past the node's own coalescing window (the recorded push already dropped the master's last answer).
      await new Promise((r) => setTimeout(r, 3_100));
      const mid = await status();
      // The agent's push went through the proxy: recorded as pushed by the agent; one newer local commit.
      expect(git(w.bare, 'rev-parse', branch)).toBe(before.repos[0]!.sha);
      expect(mid.repos[0]).toMatchObject({
        commits: 3,
        message: 'feat: c',
        pushed: { branch, sha: before.repos[0]!.sha, by: 'agent' },
        unpushed: 1,
      });
      const tipC = mid.repos[0]!.sha;

      // Push on demand: recorded on the run (Run.pushed), the card shows the pushed sha and no newer local commits.
      writeFileSync(join(out, 'go2'), '');
      await until(() => existsSync(join(out!, 'ready3')) || null, 60_000);
      const pushed = JSON.parse(readFileSync(join(out, 'push.json'), 'utf8')) as RunPushResult;
      expect(pushed.repos[0]).toMatchObject({ status: 'pushed', sha: tipC });
      const run = w.db.repos.runs.get(runId) as Run;
      expect(run.pushed?.workspace).toMatchObject({ branch, sha: tipC, by: 'node' });
      const after = await status();
      expect(after.repos[0]).toMatchObject({ commits: 3, sha: tipC, pushed: { sha: tipC }, unpushed: 0 });

      // Ended: answered from the run's post-run git without the node.
      await w.api('POST', `/runs/${runId}/stop`, { kill: true });
      await w.waitEnded(runId);
      const ended = await status();
      expect(ended.source).toBe('run');
      expect(ended.repos[0]).toMatchObject({ branch, commits: 3, sha: tipC, pushed: { sha: tipC }, unpushed: 0 });
    },
  );
});
