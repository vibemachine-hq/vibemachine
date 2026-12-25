import type {
  ActivityEvent,
  DoctorCheck,
  DoctorReport,
  DoctorState,
  Job,
  Node,
  Probe,
  ProbeCommand,
  ProbeExecResult,
  Run,
} from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { DiagnosticsService, fixSummary, type DiagnosticsProbes } from './diagnostics.js';

const NODE = {
  id: '01JNODE0000000000000000000',
  name: 'gpu-box',
  status: 'ready',
  vibem_version: '0.9.0',
  last_heartbeat: { at: '2026-11-30T10:00:00.000Z', docker_ok: false, disk: { total_mb: 100_000, free_mb: 40_000 } },
} as unknown as Node;

const check = (over: Partial<DoctorCheck>): DoctorCheck => ({
  id: 'node.runtime',
  title: 'Container runtime',
  scope: 'node',
  node_id: NODE.id,
  node_name: NODE.name,
  status: 'fail',
  detail: 'Docker on gpu-box is not running (runs cannot start there)',
  fix: 'Start Docker on the machine: `systemctl restart docker`',
  ...over,
});

const report = (checks: DoctorCheck[]): DoctorReport => ({
  trigger: 'manual',
  vibem_version: '0.9.0',
  started_at: '2026-11-30T10:00:00.000Z',
  finished_at: '2026-11-30T10:00:01.000Z',
  status: checks.some((c) => c.status === 'fail') ? 'fail' : 'ok',
  counts: { ok: 0, warn: 0, fail: checks.filter((c) => c.status === 'fail').length },
  checks,
});

const ok = (stdout = ''): ProbeExecResult => ({
  ok: true,
  exit_code: 0,
  signal: null,
  timed_out: false,
  stdout,
  stderr: '',
  truncated: false,
  error: null,
});

const PROBE: Probe = {
  id: '01JPROBE000000000000000000',
  name: 'gpu box',
  hostname: 'gpu-box',
  arch: 'amd64',
  os: 'Debian',
  version: '0.4.0',
  status: 'connected',
  inventory: null,
  sessions: [],
  created_at: '2026-11-30T09:00:00.000Z',
  last_seen_at: null,
};

function setup(
  opts: {
    probe?: Probe | null;
    exec?: (c: ProbeCommand) => ProbeExecResult;
    nodeInspect?: boolean;
    redact?: (text: string) => string;
  } = {},
) {
  let state: DoctorState = {
    report: report([check({}), check({ id: 'node.clock', status: 'warn', detail: 'clock 6 s ahead' })]),
    running: false,
  };
  const said: { text: string; actor: string }[] = [];
  const sessions: string[] = [];
  const ran: string[] = [];
  const onNode: (string | undefined)[] = [];
  const viaNode: { node: string; command: string; timeout: number; actor: string }[] = [];
  const probes: DiagnosticsProbes = {
    list: () => (opts.probe === null ? [] : [opts.probe ?? PROBE]),
    openSession: (_p, s) => void sessions.push(`open ${s}`),
    closeSession: (_p, s) => void sessions.push(`close ${s}`),
    exec: (_p, _s, c, o) => {
      onNode.push(o.node_id);
      ran.push('argv' in c ? c.argv.join(' ') : c.script);
      return Promise.resolve(opts.exec?.(c) ?? ok());
    },
  };
  const run = { id: '01JRUN00000000000000000000', mode: 'dev', status: 'failed', model: 'opus', node_id: NODE.id };
  const job = {
    id: '01JJOB00000000000000000000',
    kind: 'tool_preinstall',
    status: 'failed',
    attempts: 3,
    max_attempts: 3,
    runs_on: 'node',
    node_id: NODE.id,
    error: 'npm ERR! network timeout',
  };
  const events: ActivityEvent[] = [
    {
      id: 'e1',
      seq: 2,
      ts: '2026-11-30T09:59:00.000Z',
      type: 'node.unhealthy',
      project_id: null,
      actor: 'system',
      summary: 'gpu-box: docker unavailable',
      data: {},
      node_id: NODE.id,
    },
    {
      id: 'e2',
      seq: 1,
      ts: '2026-11-30T09:58:00.000Z',
      type: 'node.unhealthy',
      project_id: null,
      actor: 'system',
      summary: 'other node',
      data: {},
      node_id: 'other',
    },
  ];
  const svc = new DiagnosticsService({
    doctor: {
      state: () => state,
      run: (trigger) => {
        state = {
          report: { ...report([check({ status: 'ok', detail: 'Docker is running', fix: null })]), trigger },
          running: false,
        };
        return Promise.resolve(state);
      },
    },
    nodes: { list: () => [NODE] },
    runs: { get: (id) => (id === run.id ? (run as unknown as Run) : undefined) },
    jobs: {
      get: (id) => (id === job.id ? (job as unknown as Job) : undefined),
      logs: () => [{ line: 'installing codex' }, { line: 'npm ERR! network timeout' }],
    },
    events: { list: (f) => events.filter((e) => !f.run_id || e.run_id === f.run_id) },
    runLog: () => 'start: placed on gpu-box\nfailed: container exited 137',
    probes,
    ...(opts.redact ? { redact: opts.redact } : {}),
    ...(opts.nodeInspect
      ? {
          nodeInspect: (nodeId: string, c: ProbeCommand, timeoutS: number, actor: string) => {
            viaNode.push({
              node: nodeId,
              command: 'argv' in c ? c.argv.join(' ') : c.script,
              timeout: timeoutS,
              actor,
            });
            return Promise.resolve({ node_id: nodeId, node_name: NODE.name, result: ok('Dec 02 docker[1]: up') });
          },
        }
      : {}),
    say: (text, actor) => {
      said.push({ text, actor });
      return Promise.resolve({ id: '01JCTL00000000000000000000' } as Run);
    },
  });
  return { svc, said, sessions, ran, viaNode, onNode };
}

describe('DiagnosticsService (task VM-30)', () => {
  it('briefs a failing check with the node state, its other problems, its events, the probe and the steps', async () => {
    const { svc, said } = setup();
    const res = await svc.diagnose(
      { kind: 'check', id: 'node.runtime', node_id: NODE.id, note: 'since the update' },
      'owner',
    );
    expect(res.run_id).toBe('01JCTL00000000000000000000');
    expect(said).toEqual([{ text: res.brief, actor: 'owner' }]);
    const b = res.brief;
    expect(b).toContain(`# Diagnose: self-test check \`node.runtime@${NODE.id}\` (Container runtime)`);
    expect(b).toContain('- FAIL `node.runtime` [gpu-box]: Docker on gpu-box is not running');
    expect(b).toContain('Fix hint: Start Docker');
    expect(b).toContain('Docker NOT running, disk 40000 of 100000 MB free');
    expect(b).toContain('Probe on the machine: "gpu box" (connected)');
    expect(b).toContain('- WARN `node.clock` [gpu-box]: clock 6 s ahead');
    expect(b).toContain('gpu-box: docker unavailable');
    expect(b).not.toContain('other node');
    expect(b).toContain('## The owner notes\nsince the update');
    expect(b).toContain('vibem diag fix --node <name>');
    expect(b).toMatch(/must be a plan of its own/);
  });

  it('briefs nodes, runs and jobs; unknown subjects are 404', () => {
    const { svc } = setup({ probe: null });
    const node = svc.brief({ kind: 'node', id: 'gpu-box' });
    expect(node).toContain('# Diagnose: node gpu-box');
    expect(node).toContain('No connected probe on the machine');
    const run = svc.brief({ kind: 'run', id: '01JRUN00000000000000000000' });
    expect(run).toContain('Mode dev, status failed, model opus, node gpu-box');
    expect(run).toContain('failed: container exited 137');
    const job = svc.brief({ kind: 'job', id: '01JJOB00000000000000000000' });
    expect(job).toContain('# Diagnose: job 01JJOB00000000000000000000 (tool_preinstall)');
    expect(job).toContain('Error: npm ERR! network timeout');
    expect(job).toContain('installing codex');
    for (const req of [
      { kind: 'check', id: 'nope' },
      { kind: 'node', id: 'nope' },
      { kind: 'run', id: 'nope' },
      { kind: 'job', id: 'nope' },
    ] as const) {
      expect(() => svc.brief(req)).toThrow(/not found|no self-test result/);
    }
  });

  it('runs a fix in one probe session, stops at a failure, re-runs the self-test and posts the owner’s fix', async () => {
    const { svc, said, sessions, ran } = setup({
      exec: (c) => ('argv' in c && c.argv[0] === 'false' ? { ...ok(), ok: false, exit_code: 1, stderr: 'nope' } : ok()),
    });
    const res = await svc.fix(
      {
        node: 'gpu-box',
        reason: 'dockerd killed',
        steps: [
          { title: 'Restart', command: { argv: ['systemctl', 'restart', 'docker'] } },
          { title: 'Fails', command: { argv: ['false'] } },
          { title: 'Never', command: { argv: ['true'] } },
        ],
      },
      'owner',
    );
    expect(res.ok).toBe(false);
    expect(res.steps.map((s) => s.status)).toEqual(['ok', 'failed', 'skipped']);
    expect(ran).toEqual(['systemctl restart docker', 'false']);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.replace('open ', 'close ')).toBe(sessions[1]);
    expect(res.doctor).toMatchObject({ trigger: 'fix', status: 'ok' });
    expect(said).toHaveLength(1);
    expect(said[0]!.text).toContain('# Fix applied on gpu box: a step failed');
    expect(said[0]!.text).toContain('Self-test after the fix: ok');

    // A controller's fix: the result is the call's answer (its transcript), nothing is posted.
    const quiet = setup();
    await quiet.svc.fix(
      { node: 'gpu-box', reason: 'r', steps: [{ title: 't', command: { argv: ['true'] } }], rerun_doctor: false },
      'controller:global',
    );
    expect(quiet.said).toEqual([]);
  });

  it('a dry run names the probe and the dangers and runs nothing; its refusals are those of the plan (VM-2841)', async () => {
    const { svc, ran, sessions, said } = setup();
    const ufw = { title: 'ufw', command: { script: 'ufw deny 22' } };
    const res = await svc.fix({ node: 'gpu-box', reason: 'r', steps: [ufw], dry_run: true }, 'owner');
    expect(res).toMatchObject({ probe_name: 'gpu box', ok: true, doctor: null });
    expect(res.steps).toMatchObject([{ title: 'ufw', status: 'planned', dangers: ['network'], result: null }]);
    const restart = { title: 'restart', command: { script: 'systemctl restart docker' } };
    await expect(
      svc.fix({ node: 'gpu-box', reason: 'r', steps: [restart, ufw], dry_run: true }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 422, details: { reason: 'danger_needs_own_plan', step: 2 } });
    await expect(
      setup({ probe: null }).svc.fix({ node: 'gpu-box', reason: 'r', steps: [restart], dry_run: true }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'no_probe' } });
    expect([ran, sessions, said]).toEqual([[], [], []]);
  });

  it('answers output redacted, through the probe and the node, and names the node to the audit (VM-2841)', async () => {
    const redact = (text: string) => text.replaceAll('hunter2', '[REDACTED]');
    const exec = () => ({ ...ok('pw hunter2'), ok: false, exit_code: 1, stderr: 'bad hunter2', error: 'hunter2?' });
    const { svc, said, onNode } = setup({ exec, redact });
    const hidden = { stdout: 'pw [REDACTED]', stderr: 'bad [REDACTED]', error: '[REDACTED]?' };
    const read = await svc.inspect({ node: 'gpu-box', command: { script: 'uptime' } }, 'owner');
    expect(read.result).toMatchObject(hidden);
    const steps = [{ title: 't', command: { script: 'echo hunter2' } }];
    const fixed = await svc.fix({ node: 'gpu-box', reason: 'r', steps }, 'owner');
    expect(fixed.steps[0]!.result).toMatchObject(hidden);
    expect(JSON.stringify([fixed, said])).not.toContain('hunter2');
    expect(onNode).toEqual([NODE.id, NODE.id]);
    const viaNode = setup({ probe: null, nodeInspect: true, redact: () => 'x' }).svc;
    const r = await viaNode.inspect({ node: 'gpu-box', command: { script: 'uptime' } }, 'owner');
    expect(r.result.stdout).toBe('x');
  });

  it('dangerous steps go alone; inspect takes reading commands only', async () => {
    const { svc } = setup();
    expect(() =>
      svc.checkPlan({
        node: 'gpu-box',
        reason: 'r',
        steps: [
          { title: 'ok', command: { argv: ['systemctl', 'restart', 'docker'] } },
          { title: 'grub', command: { script: 'update-grub' } },
        ],
      }),
    ).toThrow(/step 2 \("grub"\) changes kernel/);
    expect(
      svc.checkPlan({ node: 'gpu-box', reason: 'r', steps: [{ title: 'ufw', command: { script: 'ufw deny 22' } }] }),
    ).toEqual([['network']]);
    await expect(
      svc.inspect({ node: 'gpu-box', command: { script: 'rm -rf /var/lib/docker' } }, 'controller:global'),
    ).rejects.toThrow(/only reading commands/);
    // Changes in another spelling (VM-2439; all of them in provision-guard.test.ts).
    for (const script of ["printf 'reboot' | sudo -s", 'nmcli d dis eth0', "echo 'data -delete' | xargs find"]) {
      await expect(svc.inspect({ node: 'gpu-box', command: { script } }, 'controller:global'), script).rejects.toThrow(
        /only reading commands/,
      );
    }
    for (const script of ['journalctl -u docker -n 100 --no-pager', 'systemctl status docker', 'docker ps -a']) {
      const r = await svc.inspect({ node: 'gpu-box', command: { script } }, 'controller:global');
      expect(r.result.ok, script).toBe(true);
    }
  });

  it('without a probe, inspect reads the machine through the node (task VM-136); fixes still need a probe', async () => {
    const { svc, viaNode, ran, sessions } = setup({ probe: null, nodeInspect: true });
    const r = await svc.inspect(
      { node: 'gpu-box', command: { argv: ['journalctl', '-D', '/host/var/log/journal', '-n', '50'] }, timeout_s: 30 },
      'controller:global',
    );
    expect(r).toMatchObject({ via: 'node', probe_id: null, node_id: NODE.id, node_name: 'gpu-box' });
    expect(r.result.stdout).toContain('docker[1]: up');
    expect(viaNode).toEqual([
      { node: NODE.id, command: 'journalctl -D /host/var/log/journal -n 50', timeout: 30, actor: 'controller:global' },
    ]);
    expect(ran).toEqual([]);
    expect(sessions).toEqual([]);
    // The guard applies the same way: a changing command is refused before the node is asked.
    await expect(
      svc.inspect({ node: 'gpu-box', command: { script: 'rm -rf /host/var/lib/docker' } }, 'controller:global'),
    ).rejects.toThrow(/only reading commands/);
    expect(viaNode).toHaveLength(1);
    // Asking for the probe explicitly, or a fix, still answers no_probe — with the way to read named.
    await expect(
      svc.inspect({ node: 'gpu-box', via: 'probe', command: { script: 'uptime' } }, 'controller:global'),
    ).rejects.toMatchObject({ statusCode: 409, details: { reason: 'no_probe' } });
    await expect(
      svc.fix(
        {
          node: 'gpu-box',
          reason: 'r',
          steps: [{ title: 't', command: { argv: ['systemctl', 'restart', 'docker'] } }],
        },
        'owner',
      ),
    ).rejects.toThrow(/root commands and fixes need one.*read-only via the node/);
    // The brief tells the controller how to read the machine without a probe.
    expect(svc.brief({ kind: 'node', id: 'gpu-box' })).toMatch(
      /No probe on the machine: `vibem diag inspect --node gpu-box`.*\/host/,
    );
  });

  it('with a probe, auto goes through the probe as root; via node forces the node', async () => {
    const { svc, viaNode, ran } = setup({ nodeInspect: true });
    const p = await svc.inspect({ node: 'gpu-box', command: { script: 'uptime' } }, 'owner');
    expect(p).toMatchObject({ via: 'probe', probe_id: PROBE.id, node_id: null });
    expect(ran).toEqual(['uptime']);
    const n = await svc.inspect({ node: 'gpu-box', via: 'node', command: { script: 'uptime' } }, 'owner');
    expect(n).toMatchObject({ via: 'node', node_name: 'gpu-box' });
    expect(viaNode).toHaveLength(1);
    // Without node inspection (and no probe) the old answer stays.
    const bare = setup({ probe: null }).svc;
    await expect(bare.inspect({ node: 'gpu-box', command: { script: 'uptime' } }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      bare.inspect({ node: 'gpu-box', via: 'node', command: { script: 'uptime' } }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it('fixSummary lists failures with their error', () => {
    const text = fixSummary('x', {
      probe_id: PROBE.id,
      probe_name: 'gpu box',
      ok: false,
      steps: [
        {
          title: 'Restart',
          command: 'systemctl restart docker',
          dangers: [],
          status: 'failed',
          result: { ...ok(), ok: false, exit_code: 5, stderr: 'Unit docker.service not found.' },
        },
      ],
      doctor: null,
    });
    expect(text).toContain('- FAILED Restart — `systemctl restart docker` (exit 5: Unit docker.service not found.)');
  });
});
