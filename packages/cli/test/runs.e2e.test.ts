// CLI run commands (task 39): `vibem run log` prints the normalised transcript, `--raw` the provider lines.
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

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem run log', () => {
  it('prints normalised events, raw lines, pages from --after and JSON', async () => {
    const node = m.db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const project = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: node.id,
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
    });
    const at = '2026-11-25T10:00:00.000Z';
    m.app.transcripts!.ingest(node.id, run.id, [
      { seq: 1, at, line: '{"type":"system"}', events: [{ kind: 'session', sessionId: 'S-1' }] },
      {
        seq: 2,
        at,
        line: '{"type":"assistant"}',
        events: [{ kind: 'tool', name: 'Read', input: { file_path: 'a.md' } }],
      },
      { seq: 3, at, line: '{"type":"user"}', events: [] },
      { seq: 4, at, line: '{"type":"assistant"}', events: [{ kind: 'text', text: 'Done.' }] },
      {
        seq: 5,
        at,
        line: '{"type":"result"}',
        events: [
          {
            kind: 'usage',
            model: 'haiku',
            usage: { input: 4, output: 9, cache_read: 100, cache_write: 7, requests: 1 },
          },
          { kind: 'result', ok: true, summary: 'Done.' },
        ],
      },
    ]);
    const log = await vibem(['run', 'log', run.id]);
    expect(log.code, log.err.join('\n')).toBe(0);
    expect(log.out).toEqual([
      '#1 session S-1',
      '#2 → Read {"file_path":"a.md"}',
      '#4 Done.',
      '#5 usage haiku: in 4, out 9, cache read 100, write 7',
      '#5 result ok: Done.',
    ]);
    expect((await vibem(['run', 'log', run.id, '--raw', '--after', '3'])).out).toEqual([
      '#4 {"type":"assistant"}',
      '#5 {"type":"result"}',
    ]);
    const json = JSON.parse((await vibem(['run', 'log', run.id, '--json'])).out.join('\n')) as {
      items: unknown[];
      last_seq: number;
    };
    expect(json.items).toHaveLength(4);
    expect(json.last_seq).toBe(5);
    // Task 157: the usage event of the transcript is in the usage series.
    const usage = await vibem([
      'usage',
      '--since',
      '2026-11-25T00:00:00Z',
      '--until',
      '2026-11-26T00:00:00Z',
      '--by',
      'day',
    ]);
    expect(usage.code, usage.err.join('\n')).toBe(0);
    expect(usage.out[0]).toMatch(
      /^2026-11-25 {2}claude {2}haiku {2}in 4 {2}out 9 {2}cache 100\/7 {2}req 1 {2}\$0\.\d{4}$/,
    );
    expect(usage.out[1]).toMatch(/^total {2}in 4 {2}out 9/);
    expect((await vibem(['usage', '--by', 'week'])).code).toBe(2);
    // Per account (VM-740): the run has no account here.
    const perAccount = await vibem([
      'usage',
      '--since',
      '2026-11-25T00:00:00Z',
      '--until',
      '2026-11-26T00:00:00Z',
      '--by',
      'day',
      '--by-account',
    ]);
    expect(perAccount.code, perAccount.err.join('\n')).toBe(0);
    expect(perAccount.out[0]).toMatch(/^2026-11-25 {2}no account {2}claude {2}haiku {2}in 4/);
    // `-p` like every other project-scoped command (task 318).
    const short = await vibem([
      'usage',
      '-p',
      'demo',
      '--since',
      '2026-11-25T00:00:00Z',
      '--until',
      '2026-11-26T00:00:00Z',
      '--by',
      'day',
    ]);
    expect(short.out).toEqual(usage.out);
    expect((await vibem(['run', 'log', '01JZZZZZZZZZZZZZZZZZZZZZZZ'])).code).toBe(1);
    expect((await vibem(['run', 'log', run.id, '--after', '-1'])).code).toBe(2);
  });
});

describe('vibem run start / ls / show / stop (task 267)', () => {
  it('--system prints the run system log like the Log tab; --follow until the run ended (task VM-56)', async () => {
    const node = m.db.repos.nodes.create({ name: 'pi-sys', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const project = m.db.repos.projects.create({ slug: 'sys', name: 'Sys' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: node.id,
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
    });
    const entry = (over: Record<string, unknown>) =>
      m.db.repos.runLog.append({
        run_id: run.id,
        at: '2026-11-29T10:00:00.000Z',
        duration_ms: null,
        source: 'master',
        detail: null,
        output: null,
        hint: null,
        ...over,
      } as never);
    entry({ step: 'queued', state: 'info', detail: 'dev run started by owner (forced dev)' });
    entry({
      step: 'workspace',
      state: 'failed',
      source: 'node',
      duration_ms: 1200,
      output: 'fatal: remote transport file is not allowed',
      hint: 'Check the repo remotes.',
    });
    const text = await vibem(['run', 'log', run.id, '--system']);
    expect(text.code, text.err.join('\n')).toBe(0);
    expect(text.out).toEqual([
      '2026-11-29T10:00:00.000Z  queued info                   dev run started by owner (forced dev)',
      '2026-11-29T10:00:00.000Z  workspace failed (1.2 s)',
      '    | fatal: remote transport file is not allowed',
      '    hint: Check the repo remotes.',
    ]);
    const asJson = await vibem(['run', 'log', run.id, '--system', '--json']);
    expect(JSON.parse(asJson.out.join('\n'))).toMatchObject({
      run_id: run.id,
      items: [{ step: 'queued' }, { step: 'workspace', state: 'failed', hint: 'Check the repo remotes.' }],
    });
    expect((await vibem(['run', 'log', run.id, '--follow'])).code).not.toBe(0);

    // --follow: new steps appear while the run goes on; it returns once the run ended.
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    let polls = 0;
    const sleep = io.sleep!;
    io.sleep = async (ms) => {
      polls += 1;
      if (polls === 1) entry({ step: 'end', state: 'failed', detail: 'failed: workspace (by node)' });
      if (polls === 1) m.db.repos.runs.update(run.id, { status: 'failed', ended_at: new Date().toISOString() });
      return sleep(ms);
    };
    expect(await main(['run', 'log', run.id, '--system', '-f'], io)).toBe(0);
    expect(io.stdout.filter((l) => !l.startsWith(' ')).map((l) => l.split(/\s+/).slice(1, 3).join(' '))).toEqual([
      'queued info',
      'workspace failed',
      'end failed',
    ]);
  });

  it('lists, shows and stops runs; start reports why no node fits', async () => {
    const project = m.db.repos.projects.create({ slug: 'runs-cli', name: 'Runs CLI' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'low',
    });
    const ls = await vibem(['run', 'ls', '--project', 'runs-cli']);
    expect(ls.code).toBe(0);
    expect(ls.out).toEqual([
      expect.stringMatching(new RegExp(`^${run.id} {2}test {2}queued {2}claude claude-sonnet-5-5 `)),
    ]);
    const show = await vibem(['run', 'show', run.id]);
    expect(show.out).toContain(`run: ${run.id} (test)`);
    expect(show.out).toContain('provider: claude claude-sonnet-5-5 (effort low)');
    const stop = await vibem(['run', 'stop', run.id]);
    expect(stop.out).toEqual([`${run.id} stopped: stopped by owner`]);
    expect((await vibem(['run', 'stop', run.id])).code).toBe(1);
    expect((await vibem(['run', 'ls', '--project', 'runs-cli', '--status', 'queued'])).out).toEqual([]);

    const start = await vibem(['run', 'start', '--project', 'runs-cli', '--mode', 'dev']);
    expect(start.code).toBe(1);
    expect(start.err.join('\n')).toMatch(/no node can take the run|no nodes have joined/);
    expect((await vibem(['run', 'start', '--project', 'runs-cli', '--mode', 'chat'])).code).toBe(2);
  });

  it('shows version stamps and groups runs with run stats (task 156)', async () => {
    const project = m.db.repos.projects.create({ slug: 'stats-cli', name: 'Stats CLI' });
    const mk = (model: string, cli: string) =>
      m.db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model,
        effort: 'low',
        stamps: {
          cli_version: cli,
          cli_source: 'tools',
          image: 'vibemachine-run:dev',
          config_hash: 'c0ffee0000000000',
          vibem_cli: 'f23ab410342b17ad',
          skills: ['vibem-protocol@3', 'probe-skill@1'],
          node_mounts: [
            { source: '/srv/a', target: '/data/a', mode: 'ro' },
            { source: '/srv/b', target: '/data/b', mode: 'ro', skipped: 'source /srv/b is missing on this node' },
          ],
        },
      });
    const a = mk('m-a', '2.1.0');
    mk('m-a', '2.1.0');
    mk('m-b', '2.2.0');
    const show = await vibem(['run', 'show', a.id]);
    expect(show.out).toContain('cli: 2.1.0 (tools)');
    expect(show.out).toContain('config: c0ffee0000000000');
    expect(show.out).toContain('vibem cli: node bundle f23ab410'); // task 307
    expect(show.out.join('\n')).toMatch(/skills: vibem-protocol@3,? probe-skill@1/); // task 416
    expect(show.out.join('\n')).toMatch(
      /node mounts: \/srv\/a → \/data\/a \(ro\),? \/srv\/b → \/data\/b \(ro, skipped: source \/srv\/b is missing on this node\)/,
    ); // task VM-3074
    const stats = await vibem(['run', 'stats', '--by', 'model,cli_version', '--project', 'stats-cli']);
    expect(stats.code).toBe(0);
    expect(stats.out[0]).toMatch(/^model {2}cli_version {2}runs/);
    expect(stats.out[1]).toMatch(/^m-a {2}2\.1\.0 {2}2 {2}0 {2}0 {2}0 {2}2 /);
    expect(stats.out[2]).toMatch(/^m-b {2}2\.2\.0 {2}1 /);
    expect(stats.out.at(-1)).toBe('3 runs');
    expect((await vibem(['run', 'stats'])).code).toBe(2);
    expect((await vibem(['run', 'stats', '--by', 'colour'])).code).toBe(1);
  });

  it('run memory and the peak column of run stats (task VM-442)', async () => {
    const project = m.db.repos.projects.create({ slug: 'mem-cli', name: 'Mem CLI' });
    for (const peak of [800, 1000, 1200, 1400, 1600]) {
      const r = m.db.repos.runs.create({
        project_id: project.id,
        mode: 'test',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        status: 'succeeded',
      });
      m.db.repos.runs.update(r.id, {
        ended_at: new Date().toISOString(),
        resources_used: { peak_memory_mb: peak, limit_mb: 4096, oom: false },
      } as never);
    }
    const mem = await vibem(['run', 'memory', '-p', 'mem-cli']);
    expect(mem.code).toBe(0);
    expect(mem.out).toEqual([
      'mode  measured  p50 MB  p95 MB  max MB  oom  default req/limit MB',
      'test  5  1200  1600  1600  -  1536/2048',
      'all  5  1200  1600  1600  -',
      'suggested: request 1536 MB (p50 × 1.25), limit 2048 MB (p95 × 1.25)',
      'apply: vibem config set resources.requests.memory_mb 1536 -p mem-cli',
      '       vibem config set resources.limits.memory_mb 2048 -p mem-cli',
      'per-mode defaults apply while resources.requests/limits.memory_mb are unset; a set value wins',
    ]);
    const few = await vibem(['run', 'memory', '-p', 'mem-cli', '--last', '2']);
    expect(few.out.at(-2)).toBe(
      'no suggestion: 2 of the last 2 ended runs measured their peak memory; a suggestion needs 5',
    );
    const stats = await vibem(['run', 'stats', '--by', 'mode', '-p', 'mem-cli']);
    expect(stats.out[0]).toMatch(
      /peak MB p50\/p95\/max {2}pids p95\/max hit {2}tasks\/test run {2}ended <1 min \(limited\)$/,
    );
    // The five ended test runs settled no task (tasks per test run, task VM-511); no pids measured (VM-758): '-'.
    expect(stats.out[1]).toMatch(/ 1200\/1600\/1600 \(5\) {2}- {2}0\.0 \(5\) /);
  });

  it('show names project, node, account and tasks; a running run says stopping; short image digest (task 275)', async () => {
    const project = m.db.repos.projects.create({ slug: 'names-cli', name: 'Names CLI' });
    const node = m.db.repos.nodes.create({ name: 'pi-names', arch: 'arm64', vibem_version: '0.0.0' } as never);
    const account = m.db.repos.accounts.create({ provider: 'codex', name: 'codex-names', kind: 'subscription' });
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Named' } as never);
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'codex',
      model: 'm',
      effort: 'low',
      node_id: node.id,
      account_id: account.id,
      task_ids: [task.id],
      status: 'running',
      image_digest: `vibemachine-run@sha256:${'ab12'.repeat(16)}`,
      stamps: { image: 'vibemachine-run:dev' },
    } as never);
    const show = await vibem(['run', 'show', run.id]);
    expect(show.out).toEqual(
      expect.arrayContaining([
        'project: names-cli',
        'node: pi-names',
        'account: codex-names',
        `tasks: ${task.key}`,
        'image: vibemachine-run:dev (sha256:ab12ab12ab12)',
      ]),
    );
    // --json keeps the ids.
    const json = await vibem(['run', 'show', run.id, '--json']);
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({ project_id: project.id, node_id: node.id });
    const stop = await vibem(['run', 'stop', run.id]);
    // No node is connected here: the stop waits for the node to reconnect (VM-2014), the run keeps running.
    expect(stop.out).toEqual([
      `${run.id} stopping: the node is not connected or did not answer; the stop is sent again`,
    ]);
    const one = await vibem(['run', 'stats', '--by', 'model', '--project', 'names-cli']);
    expect(one.out.at(-1)).toBe('1 run');
  });

  it('run mode shows the choice and its inputs; run start without --mode follows it (task 47)', async () => {
    const project = m.db.repos.projects.create({ slug: 'modes', name: 'Modes' });
    const none = await vibem(['run', 'mode', '--project', 'modes']);
    expect(none.code, none.err.join('\n')).toBe(0);
    expect(none.out).toEqual([
      'none  no work in any mode',
      'work: none  cycle: 0 in progress + 0 in review  last test: never  oldest in review: none (max 4 h)',
      // The review-queue limit (VM-2126, default 15).
      'review queue: 0 in review, limit 15',
      // workflow.mode direct (the default, VM-1785): the phase that chose it.
      'phase: idle',
    ]);
    for (const title of ['A', 'B', 'C', 'D', 'E']) {
      m.db.repos.tasks.create({ project_id: project.id, title, status: 'review' } as never);
    }
    // A test pass: no dev task, tasks to verify (direct mode's test phase, VM-1785).
    expect((await vibem(['run', 'mode', '--project', 'modes'])).out[0]).toBe(
      'test  test phase: no dev task, tasks to verify',
    );
    // No usable node here: the start fails at placement, after the mode was chosen (RunService tests cover the run).
    expect((await vibem(['run', 'start', '--project', 'modes'])).err.join('\n')).toMatch(
      /no node can take the run|no nodes/,
    );
    const json = JSON.parse((await vibem(['run', 'mode', '--project', 'modes', '--json'])).out.join('\n')) as {
      mode: string;
      inputs: { review: number; test_work: boolean };
    };
    expect(json).toMatchObject({ mode: 'test', inputs: { review: 5, test_work: true } });
    // Task 530: the scheduler's state and the project's reason (a test master runs without a scheduler).
    const sched = await vibem(['run', 'scheduler']);
    expect(sched.code, sched.err.join('\n')).toBe(0);
    expect(sched.out[0]).toMatch(/^scheduler off {2}setting: on {2}— this master runs without a scheduler/);
    // Research work is the work slot's (VM-1839): no side slot without design variants.
    expect(sched.out.join('\n')).not.toMatch(/\n {2}research: /);
  });

  it('vibem summary stores a worker run summary on the run, run show prints it; only the run itself may (task 54, VM-1925)', async () => {
    const project = m.db.repos.projects.create({ slug: 'summ', name: 'Summ' });
    const mk = () =>
      m.db.repos.runs.create({ project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    const run = mk();
    const other = mk();
    const token = m.tokens.create({ scope: `run:${run.id}` }).secret;
    const as = async (argv: string[], env: Record<string, string>) => {
      const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: token, ...env } });
      return { code: await main(argv, io), out: io.stdout, err: io.stderr };
    };
    const ok = await as(['summary', 'Paging done; docs open.'], { VIBEM_RUN_ID: run.id });
    expect(ok.code, ok.err.join('\n')).toBe(0);
    expect(ok.out).toEqual([`summary saved for run ${run.id}`]);
    expect(m.db.repos.runs.summary(run.id)).toBe('Paging done; docs open.');
    expect(m.db.repos.memory.list(project.id, { kind: 'run_summary' })).toEqual([]);
    expect((await vibem(['run', 'show', run.id])).out.join('\n')).toContain('Paging done; docs open.');
    expect((await as(['summary', 'x', '--run', other.id], {})).code).toBe(1);
    expect((await as(['summary', 'x'], {})).code).toBe(2);
    expect((await vibem(['summary', 'by the owner', '--run', run.id])).err.join('\n')).toMatch(/forbidden/);
  });
});
