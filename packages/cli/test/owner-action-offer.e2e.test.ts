// An owner-only call from a session becomes an owner_action card (task VM-1419): the CLI posts the exact call the
// master's 403 names as a chat request and waits for the owner like an approval; applied → the call's result,
// rejected → the reason and exit 1. Calls a chat cannot carry and callers outside a session keep the 403 with a hint.
import type { Run } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string>, opts: { onSleep?: () => void; stdin?: string } = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, ...env }, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) });
  if (opts.onSleep) {
    const sleep = io.sleep!;
    io.sleep = (ms) => {
      opts.onSleep!();
      return sleep(ms);
    };
  }
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

function chatSession(slug: string) {
  const project = m.db.repos.projects.create({ slug, name: slug });
  const run = m.db.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  return { run, env: { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id } };
}

const answer = (run: Run, value: Record<string, unknown>) => () => {
  for (const r of m.db.repos.chatRequests.listByRun(run.id, ['pending'])) {
    m.db.repos.chatRequests.resolve(r.id, {
      state: 'answered',
      answer: value,
      summary: String(value.decision),
      resolved_by: 'owner',
      delivered_to: run.id,
    });
  }
};

describe('owner-only calls become owner_action cards in sessions (VM-1419)', () => {
  it('applied: the card carries the exact call and the command line; the result is the call’s own', async () => {
    const { run, env } = chatSession('oa-applied');
    const res = await vibem(
      [
        'project',
        'new',
        'Blog',
        '--description',
        'my blog',
        '--why',
        'the owner asked for a blog',
        '--approval-wait',
        '30',
        '--json',
      ],
      env,
      { onSleep: answer(run, { decision: 'applied', status: 201, result: { id: 'P1', slug: 'blog', name: 'Blog' } }) },
    );
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(JSON.parse(res.out.join('\n'))).toEqual({ id: 'P1', slug: 'blog', name: 'Blog' });
    expect(res.err.join('\n')).toMatch(
      /POST \/projects is owner only; asked the owner in the chat \(owner_action \S+\)/,
    );
    expect(res.err.join('\n')).toMatch(/applied by the owner/);
    const [card] = m.db.repos.chatRequests.listByRun(run.id);
    expect(card).toMatchObject({
      kind: 'owner_action',
      spec: {
        title: 'project new: POST /projects',
        method: 'POST',
        path: '/projects',
        body: { name: 'Blog', description: 'my blog' },
        what: "`vibem project new Blog --description 'my blog'` (createProject, owner only)",
        why: 'the owner asked for a blog',
      },
    });
  });

  it('rejected: the reason, exit 1; no wait: the card stays and the CLI says so', async () => {
    const { run, env } = chatSession('oa-rejected');
    const rejected = await vibem(['project', 'new', 'Shop', '--approval-wait', '30'], env, {
      onSleep: answer(run, { decision: 'rejected', reason: 'not now' }),
    });
    expect(rejected.code).toBe(1);
    expect(rejected.err.join('\n')).toMatch(/owner_action_rejected: the owner rejected it: not now/);
    // A chat session waits 0 s by default (like approvals): the card is posted, the answer comes as a message.
    const posted = await vibem(['project', 'new', 'Later'], env);
    expect(posted.code).toBe(1);
    expect(posted.err.join('\n')).toMatch(
      /owner_action_pending: owner_action \S+ waits for the owner; the answer arrives as a message/,
    );
    expect(m.db.repos.chatRequests.listByRun(run.id, ['pending'])).toHaveLength(1);
  });

  it('a call on the refused list is not offered: the 403 names the owner’s page', async () => {
    const { run, env } = chatSession('oa-refused');
    const res = await vibem(['secret', 'set', 'GH_TOKEN'], env, { stdin: 'not-a-real-value\n' });
    expect(res.code).toBe(1);
    const err = res.err.join('\n');
    expect(err).toMatch(
      /forbidden: this endpoint is not available to run tokens \(owner only; needs permission [a-z_.]+\)/,
    );
    expect(err).toMatch(/call: POST \/secrets \(putSecret\)/);
    expect(err).toMatch(/a chat request cannot carry it \(.*secret values.*\); the owner uses Settings › Secrets/);
    expect(err).not.toContain('not-a-real-value');
    expect(m.db.repos.chatRequests.listByRun(run.id)).toEqual([]);
  });

  it('outside a session nothing is posted: the plain 403 with the call and a hint', async () => {
    const project = m.db.repos.projects.create({ slug: 'oa-ctl', name: 'Ctl' });
    const token = m.tokens.create({ scope: `controller:${project.id}` }).secret;
    const res = await vibem(['project', 'new', 'Nope'], { VIBEM_TOKEN: token });
    expect(res.code).toBe(1);
    expect(res.err.join('\n')).toMatch(/call: POST \/projects \(createProject\)/);
    expect(res.err.join('\n')).toMatch(/hint: only the owner may make it/);
  });

  it('a dev run (no chat requests): the original 403 stands', async () => {
    const project = m.db.repos.projects.create({ slug: 'oa-dev', name: 'Dev' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const res = await vibem(['project', 'new', 'Nope'], env);
    expect(res.code).toBe(1);
    expect(res.err.join('\n')).toMatch(
      /forbidden: this endpoint is not available to run tokens \(owner only; needs permission [a-z_.]+\)/,
    );
    expect(m.db.repos.chatRequests.listByRun(run.id)).toEqual([]);
  });

  // VM-1767: refusals of owner-only config keys (a route the controller may call) become cards too — filed by the
  // master, so vibem-mcp gets them as well; one card per call.
  it('config set of an owner-only key from a controller session: the master files one card, the CLI waits on it', async () => {
    const project = m.db.repos.projects.create({ slug: 'oa-config', name: 'Config' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    // The master's controller session token: the project's controller scope, named after its run.
    const token = m.tokens.create({ scope: `controller:${project.id}`, name: `run ${run.id}` }).secret;
    const env = { VIBEM_TOKEN: token, VIBEM_RUN_ID: run.id };
    const argv = ['config', 'set', 'workflow.max_dev_runs', '4', '-p', 'oa-config', '--why', 'four lanes are planned'];
    const res = await vibem([...argv, '--approval-wait', '30', '--json'], env, {
      onSleep: answer(run, { decision: 'applied', status: 200, result: { workflow: { max_dev_runs: 4 } } }),
    });
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(JSON.parse(res.out.join('\n'))).toEqual({ workflow: { max_dev_runs: 4 } });
    const all = m.db.repos.chatRequests.listByRun(run.id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      kind: 'owner_action',
      spec: {
        title: 'config set: PATCH /projects/oa-config/config',
        method: 'PATCH',
        path: '/projects/oa-config/config',
        body: { workflow: { max_dev_runs: 4 } },
        what: '`vibem config set workflow.max_dev_runs 4 --project oa-config` (patchProjectConfig, owner only)',
        why: 'four lanes are planned',
        diff: '- workflow.max_dev_runs: (not set)\n+ workflow.max_dev_runs: 4',
      },
    });
    // Not waiting: the same call again names the same pending card instead of a second one.
    const first = await vibem([...argv, '--approval-wait', '0'], env);
    const second = await vibem([...argv, '--approval-wait', '0'], env);
    expect(first.code).toBe(1);
    expect(second.err.join('\n')).toMatch(/owner_action_pending/);
    const pending = m.db.repos.chatRequests.listByRun(run.id, ['pending']);
    expect(pending).toHaveLength(1);
    expect(second.err.join('\n')).toContain(pending[0]!.id);
  });
});
