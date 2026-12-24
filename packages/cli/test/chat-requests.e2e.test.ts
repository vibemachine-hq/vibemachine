// `vibem chat request|requests|cancel` (task VM-994): a chat session asks the owner through its chat; `--wait` prints
// the answer (exit 0) or says why there is none (exit 1). The delivery to a live session is covered by the master's
// scenario test; here the master has no node, so answers are written straight into the store.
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

async function vibem(argv: string[], env: Record<string, string>, onSleep?: () => void) {
  const io = fakeIO({ env: { VIBEM_API: m.url, ...env } });
  if (onSleep) {
    const sleep = io.sleep!;
    io.sleep = (ms) => {
      onSleep();
      return sleep(ms);
    };
  }
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem chat request (VM-994)', () => {
  it('sends a request from the session, waits for the answer, lists and cancels', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatreq', name: 'Chat req' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };

    const sent = await vibem(['chat', 'request', 'text', '{"title":"Which region?","options":["eu","us"]}'], env);
    expect(sent.code, sent.err.join('\n')).toBe(0);
    expect(sent.out[0]).toMatch(/^\S{26} pending — the answer arrives as a message in this session$/);

    // --wait: answered while it waits → the answer as JSON, exit 0.
    const waited = await vibem(['chat', 'request', 'text', '{"title":"Name?"}', '--wait', '--json'], env, () => {
      for (const r of m.db.repos.chatRequests.listByRun(run.id, ['pending'])) {
        if (r.spec.title === 'Name?') {
          m.db.repos.chatRequests.resolve(r.id, {
            state: 'answered',
            answer: { text: 'vibe' },
            summary: 'vibe',
            resolved_by: 'owner',
            delivered_to: run.id,
          });
        }
      }
    });
    expect(waited.code, waited.err.join('\n')).toBe(0);
    expect(JSON.parse(waited.out.join('\n'))).toMatchObject({ state: 'answered', answer: { text: 'vibe' } });

    const listed = await vibem(['chat', 'requests'], env);
    expect(listed.out).toHaveLength(2);
    expect(listed.out[0]).toMatch(/text\s+pending\s+Which region\?/);
    expect(listed.out[1]).toMatch(/text\s+answered\s+Name\?\s+→ vibe/);

    const id = listed.out[0]!.split(' ')[0]!;
    const cancelled = await vibem(['chat', 'cancel', id], env);
    expect(cancelled.code, cancelled.err.join('\n')).toBe(0);
    expect(cancelled.out[0]).toMatch(/cancelled\s+Which region\?\s+→ withdrawn by the session/);

    // --wait on a request the owner dismissed: exit 1 with the reason.
    const dismissed = await vibem(['chat', 'request', 'text', '{"title":"Later?"}', '--wait'], env, () => {
      for (const r of m.db.repos.chatRequests.listByRun(run.id, ['pending'])) {
        m.db.repos.chatRequests.resolve(r.id, {
          state: 'cancelled',
          answer: null,
          summary: 'not now',
          resolved_by: 'owner',
          delivered_to: null,
        });
      }
    });
    expect(dismissed.code).toBe(1);
    expect(dismissed.err.join('\n')).toMatch(/cancelled: not now/);

    // Usage errors: no JSON, no session.
    expect((await vibem(['chat', 'request', 'text', 'not json'], env)).code).toBe(2);
    const noRun = await vibem(['chat', 'request', 'text', '{"title":"x"}'], { VIBEM_TOKEN: env.VIBEM_TOKEN });
    expect(noRun.code).toBe(2);
    expect(noRun.err.join('\n')).toMatch(/no session/);
  });
});

describe('vibem chat result (VM-999)', () => {
  it("reports an approved plan item's result into the request", async () => {
    const project = m.db.repos.projects.create({ slug: 'chatplan', name: 'Chat plan' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'chat',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const req = m.db.repos.chatRequests.create({
      project_id: project.id,
      run_id: run.id,
      kind: 'plan',
      spec: { title: 'Plan', items: [{ id: 'a', kind: 'task', title: 'A', fields: [], checked: true }] },
      created_by: `run:${run.id}`,
      expires_at: '2099-01-01T00:00:00.000Z',
    });
    m.db.repos.chatRequests.resolve(req.id, {
      state: 'answered',
      answer: { approved: [{ id: 'a', kind: 'task', title: 'A', fields: {}, edited: [] }], declined: [] },
      summary: '1 of 1 approved',
      resolved_by: 'owner',
      delivered_to: run.id,
    });
    const done = await vibem(['chat', 'result', req.id, 'a', 'applied', '--ref', 'CP-1'], env);
    expect(done.code, done.err.join('\n')).toBe(0);
    expect(done.out[0]).toMatch(/plan\s+answered\s+Plan\s+→ 1 of 1 approved · 1 applied/);
    expect(m.db.repos.chatRequests.get(req.id)?.answer).toMatchObject({
      results: [{ item: 'a', status: 'applied', ref: 'CP-1' }],
    });
    expect((await vibem(['chat', 'result', req.id, 'a', 'done'], env)).code).toBe(2);
  });
});

describe('vibem chat progress (VM-1001)', () => {
  it('posts a live card of a job of the project; refuses other types', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatprog', name: 'Chat progress' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const job = m.db.repos.jobs.create({
      kind: 'package_sync',
      scope: 'project',
      project_id: project.id,
      runs_on: 'node',
      created_by: 'owner',
    });
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const sent = await vibem(['chat', 'progress', 'job', job.id, '-m', 'Installing jq'], env);
    expect(sent.code, sent.err.join('\n')).toBe(0);
    expect(sent.out[0]).toMatch(/^\S{26} pending — the outcome arrives as a message in this session when it ends$/);
    const [card] = m.db.repos.chatRequests.listByRun(run.id);
    expect(card).toMatchObject({
      kind: 'progress',
      spec: { ref: { type: 'job', id: job.id }, title: 'Job package_sync', what: 'Installing jq' },
    });
    const bad = await vibem(['chat', 'progress', 'task', job.id], env);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toMatch(/type: job or run/);
  });
});

describe('vibem chat follow-up (VM-1002)', () => {
  it('registers a follow-up from --when, refuses a bad condition, records the result once it fired', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatfollow', name: 'Chat follow-up' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Push' } as never);
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const sent = await vibem(
      ['chat', 'follow-up', '--when', `merged:${task.key}`, 'Verify it on main.', '--title', 'Check the merge'],
      env,
    );
    expect(sent.code, sent.err.join('\n')).toBe(0);
    expect(sent.out[0]).toMatch(
      new RegExp(`^\\S{26} waiting for merged:${task.key}; the instruction arrives as a message when it fires$`),
    );
    const [req] = m.db.repos.chatRequests.listByRun(run.id);
    expect(req).toMatchObject({
      kind: 'follow_up',
      state: 'pending',
      spec: {
        when: { on: 'task_merged', task: task.key, task_id: task.id },
        instruction: 'Verify it on main.',
        title: 'Check the merge',
      },
    });
    const timed = await vibem(['chat', 'follow-up', '--when', 'in:2h', 'Look again.'], env);
    expect(timed.code, timed.err.join('\n')).toBe(0);

    const bad = await vibem(['chat', 'follow-up', '--when', 'soon', 'x'], env);
    expect(bad.code).toBe(2);
    expect(bad.err.join('\n')).toMatch(/one of in:/);
    expect((await vibem(['chat', 'follow-up', 'x'], env)).code).toBe(2);

    // Not fired yet: no result. Fired (written into the store here): the result goes on the card.
    const early = await vibem(['chat', 'follow-up', 'result', req!.id, 'done'], env);
    expect(early.code).toBe(1);
    expect(early.err.join('\n')).toMatch(/a result follows when it fired/);
    m.db.repos.chatRequests.resolve(req!.id, {
      state: 'answered',
      answer: { fired_at: new Date().toISOString(), met: true, note: `${task.key} is done` },
      summary: `fired: ${task.key} is done`,
      resolved_by: 'system',
      delivered_to: run.id,
    });
    const result = await vibem(['chat', 'follow-up', 'result', req!.id, 'not on main yet', '--failed'], env);
    expect(result.code, result.err.join('\n')).toBe(0);
    expect(m.db.repos.chatRequests.get(req!.id)!.answer).toMatchObject({
      results: [{ item: 'result', status: 'failed', note: 'not on main yet' }],
    });
  });
});

describe('vibem chat follow-up ls|rm (VM-1413)', () => {
  it('lists pending follow-ups in words and withdraws one with a reason shown on the card', async () => {
    const project = m.db.repos.projects.create({ slug: 'followls', name: 'Follow ls' });
    const other = m.db.repos.projects.create({ slug: 'followls-b', name: 'Follow ls B' });
    const internal = m.db.repos.projects.create({ slug: 'followls-g', name: 'Global', internal: true } as never);
    const controller = (projectId: string) =>
      m.db.repos.runs.create({
        project_id: projectId,
        mode: 'controller',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'running',
      } as never) as Run;
    const run = controller(project.id);
    const runB = controller(other.id);
    const global = controller(internal.id);
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Merge me' } as never);
    const taskB = m.db.repos.tasks.create({ project_id: other.id, title: 'Review me' } as never);
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `controller:${project.id}` }).secret, VIBEM_RUN_ID: run.id };
    const envB = { VIBEM_TOKEN: m.tokens.create({ scope: `controller:${other.id}` }).secret, VIBEM_RUN_ID: runB.id };
    const envG = { VIBEM_TOKEN: m.tokens.create({ scope: 'controller:global' }).secret, VIBEM_RUN_ID: global.id };

    expect((await vibem(['chat', 'follow-up', 'ls'], env)).out).toEqual(['no pending follow-ups']);
    const merged = await vibem(
      ['chat', 'follow-up', '--when', `merged:${task.key}`, 'Verify it on main.\nThen tell the owner.'],
      env,
    );
    expect(merged.code, merged.err.join('\n')).toBe(0);
    // Two weeks ahead: past the week every follow-up lives at least, before the 30 days it may wait at most.
    const day = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const timed = await vibem(
      ['chat', 'follow-up', '--when', `at:${day}T03:00Z`, 'Check the nightly.', '--title', 'Nightly'],
      env,
    );
    expect(timed.code, timed.err.join('\n')).toBe(0);
    const inB = await vibem(['chat', 'follow-up', '--when', `review:${taskB.key}`, 'Review it.'], envB);
    expect(inB.code, inB.err.join('\n')).toBe(0);
    const [mergedId, timedId] = [merged.out[0]!.split(' ')[0]!, timed.out[0]!.split(' ')[0]!];
    const bId = inB.out[0]!.split(' ')[0]!;

    const ls = await vibem(['chat', 'follow-up', 'ls'], env);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    expect(ls.out).toHaveLength(4);
    expect(ls.out[0]).toBe(`${mergedId}  when ${task.key} is merged  Follow-up: ${task.key} merged`);
    expect(ls.out[1]).toMatch(
      /^ {2}then: Verify it on main\. … {2}· created \d{4}-\d\d-\d\d \d\d:\d\d UTC {2}· expires \d{4}-\d\d-\d\d \d\d:\d\d UTC$/,
    );
    expect(ls.out[2]).toBe(`${timedId}  at ${day} 03:00 UTC  Nightly`);
    expect(ls.out[3]).toContain('then: Check the nightly.');
    expect(ls.out[3]).toContain(`· expires ${day} 04:00 UTC`);

    // --all: the global controller sees both projects' controllers, with project and session.
    const all = await vibem(['chat', 'follow-up', 'ls', '--all'], envG);
    expect(all.code, all.err.join('\n')).toBe(0);
    expect(all.out.filter((l) => !l.startsWith(' ')).map((l) => l.split(' ')[0])).toEqual([mergedId, timedId, bId]);
    expect(all.out[5]).toContain(`· followls-b session ${runB.id}`);
    // Without --all only its own chat's (none).
    expect((await vibem(['chat', 'follow-up', 'ls'], envG)).out).toEqual(['no pending follow-ups']);

    // rm: withdrawn with the reason on the card; gone from ls. The global controller withdraws another project's.
    const rm = await vibem(['chat', 'follow-up', 'rm', mergedId, '-m', `${task.key} was cancelled`], env);
    expect(rm.code, rm.err.join('\n')).toBe(0);
    expect(rm.out[0]).toBe(`${mergedId}  withdrawn  → withdrawn by the session: ${task.key} was cancelled`);
    expect(m.db.repos.chatRequests.get(mergedId)).toMatchObject({
      state: 'cancelled',
      summary: `withdrawn by the session: ${task.key} was cancelled`,
    });
    expect((await vibem(['chat', 'follow-up', 'rm', bId], envB)).code).toBe(0);
    expect((await vibem(['chat', 'follow-up', 'ls', '--all'], envG)).out[0]).toMatch(new RegExp(`^${timedId} `));
    // Again: not pending. Not a follow-up: refused with the generic command named.
    expect((await vibem(['chat', 'follow-up', 'rm', mergedId], env)).code).toBe(1);
    const text = await vibem(['chat', 'request', 'text', '{"title":"Which?"}'], env);
    const notFollowUp = await vibem(['chat', 'follow-up', 'rm', text.out[0]!.split(' ')[0]!], env);
    expect(notFollowUp.code).toBe(2);
    expect(notFollowUp.err.join('\n')).toMatch(/is a text request, not a follow-up \(vibem chat cancel/);
  });

  it('--help of the follow-up commands names ls and rm', async () => {
    const help = await vibem(['chat', 'follow-up', '--help'], {});
    expect(help.out.join('\n')).toMatch(/vibem chat follow-up ls \[--all\]/);
    expect(help.out.join('\n')).toMatch(/vibem chat follow-up rm <id> -m/);
    const ls = await vibem(['chat', 'follow-up', 'ls', '--help'], {});
    expect(ls.out.join('\n')).toMatch(/--all/);
    const rm = await vibem(['chat', 'follow-up', 'rm', '--help'], {});
    expect(rm.out.join('\n')).toMatch(/withdrawn with the reason/);
  });
});

describe('vibem chat table|chart (VM-1003)', () => {
  it('shows CSV or JSON rows as a table and a dataset as a chart; refuses neither or both', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatdata', name: 'Chat data' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const table = await vibem(
      ['chat', 'table', 'Run costs', '--rows', 'run,cost,note\ndev,1.5,\ntest,0.25,slow', '--sort', 'cost:asc'],
      env,
    );
    expect(table.code, table.err.join('\n')).toBe(0);
    expect(table.out[0]).toMatch(/^\S{26} shown in the chat \(shown: 2 rows\)$/);
    const chart = await vibem(
      [
        'chat',
        'chart',
        'Runs by mode',
        '--dataset',
        'run_stats',
        '--group-by',
        'mode',
        '--range',
        '24h',
        '--type',
        'bar',
      ],
      env,
    );
    expect(chart.code, chart.err.join('\n')).toBe(0);
    const json = await vibem(
      ['chat', 'chart', 'Points', '--rows', '[{"x":"a","y":1}]', '--series', 'y', '-m', 'Two **points**'],
      env,
    );
    expect(json.code, json.err.join('\n')).toBe(0);
    const [t, c, j] = m.db.repos.chatRequests.listByRun(run.id);
    expect(t).toMatchObject({
      kind: 'table',
      state: 'answered',
      spec: {
        rows: [
          { run: 'dev', cost: 1.5, note: null },
          { run: 'test', cost: 0.25, note: 'slow' },
        ],
        sort: { key: 'cost', dir: 'asc' },
      },
    });
    expect(c).toMatchObject({
      kind: 'chart',
      spec: { type: 'bar', dataset: { name: 'run_stats', group_by: 'mode', range: '24h', project: 'chatdata' } },
    });
    expect(j).toMatchObject({ spec: { series: ['y'], text: 'Two **points**' } });
    const neither = await vibem(['chat', 'table', 'x'], env);
    expect(neither.code).not.toBe(0);
    expect(neither.err.join('\n')).toMatch(/either --rows or --dataset/);
    const bad = await vibem(['chat', 'chart', 'x', '--dataset', 'nope'], env);
    expect(bad.err.join('\n')).toMatch(/--dataset: one of account_usage/);
  });
});

describe('vibem chat login (VM-1005)', () => {
  it('posts a device or setup-token login card; refuses a wrong flow or target', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatlogin', name: 'Chat login' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    m.db.repos.accounts.create({ provider: 'codex', name: 'cx-login', kind: 'subscription' });
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const sent = await vibem(['chat', 'login', 'device', 'cx-login', '-m', 'Codex for reviews'], env);
    expect(sent.code, sent.err.join('\n')).toBe(0);
    expect(sent.out[0]).toMatch(/^\S{26} pending — the owner signs in from the card/);
    const created = await vibem(
      ['chat', 'login', 'setup-token', '--create', 'claude-new', '--priority', '2', '--projects', 'chatlogin'],
      env,
    );
    expect(created.code, created.err.join('\n')).toBe(0);
    const cards = m.db.repos.chatRequests.listByRun(run.id);
    expect(cards.map((c) => c.spec)).toEqual([
      { flow: 'device', account: 'cx-login', what: 'Codex for reviews' },
      { flow: 'setup_token', create: { name: 'claude-new', priority: 2, allowed_projects: ['chatlogin'] } },
    ]);
    expect((await vibem(['chat', 'login', 'password', 'x'], env)).err.join('\n')).toMatch(/device or setup-token/);
    expect((await vibem(['chat', 'login', 'setup-token'], env)).err.join('\n')).toMatch(/either <account>/);
    const wrong = await vibem(['chat', 'login', 'setup-token', 'cx-login'], env);
    expect(wrong.code).not.toBe(0);
    expect(wrong.err.join('\n')).toMatch(/signs in Claude subscription/);
  });
});

describe('vibem chat file (VM-1414)', () => {
  it('posts one card with all the files; a file with a secret is refused and nothing is posted', async () => {
    const project = m.db.repos.projects.create({ slug: 'chatfiles', name: 'Chat files' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const env = { VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret, VIBEM_RUN_ID: run.id };
    const send = async (argv: string[], files: Record<string, string>) => {
      const io = fakeIO({ env: { VIBEM_API: m.url, ...env } });
      for (const [path, content] of Object.entries(files)) io.bytes.set(path, new TextEncoder().encode(content));
      const code = await main(argv, io);
      return { code, out: io.stdout, err: io.stderr };
    };
    const ok = await send(['chat', 'file', 'out/a.json', 'notes.txt', '-t', 'Rulesets', '-m', 'Import *both*'], {
      'out/a.json': '{"name":"protect main"}',
      'notes.txt': 'step 1\nstep 2\n',
    });
    expect(ok.code, ok.err.join('\n')).toBe(0);
    expect(ok.out[0]).toMatch(/^\S{26} shown in the chat \(shown: 2 files \(a\.json, notes\.txt\)\)$/);
    const [card] = m.db.repos.chatRequests.listByRun(run.id);
    expect(card).toMatchObject({
      kind: 'files',
      state: 'answered',
      spec: {
        title: 'Rulesets',
        text: 'Import *both*',
        files: [
          { name: 'a.json', mime: 'application/json', size: 23 },
          { name: 'notes.txt', mime: 'text/plain', size: 14 },
        ],
      },
    });
    const leaked = await send(['chat', 'file', 'deploy.env'], {
      // A fake token, split so the secret scan of this file does not see a real-looking one.
      'deploy.env': 'TOKEN=ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8\n',
    });
    expect(leaked.code).not.toBe(0);
    expect(leaked.err.join('\n')).toMatch(/deploy\.env contains a secret/);
    expect(m.db.repos.chatRequests.listByRun(run.id)).toHaveLength(1);
    const missing = await send(['chat', 'file', 'nope.txt'], {});
    expect(missing.code).not.toBe(0);
  });
});
