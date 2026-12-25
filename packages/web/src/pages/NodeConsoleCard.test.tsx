// The Machine console (VM-2841): empty, filled, refused (no right) and error states, the question before a run, texts.
import type { ActivityEntry, Job, Node } from '@vibem/shared';
import type { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { ApiError } from '../lib/api.js';
import { renderBothModes, renderInMode } from '../ui/renderModes.js';
import {
  ConfirmRun,
  ConsoleOutput,
  ConsoleView,
  EarlierList,
  JobOutput,
  NEEDS_WIDER,
  nodeCommandsKey,
  NodeConsoleCard,
  ONLY_OWNER_CONSOLE,
  runningJobsKey,
} from './NodeConsoleCard.js';
import {
  cancelNote,
  dangerText,
  earlierCommand,
  EMPTY_PLAN,
  execText,
  fixBody,
  planGap,
  plainCommand,
  refusalText,
  updatePlanBody,
  shownJobs,
  wholeIn,
} from './nodeConsole.js';

const node = { id: '01JNODE0000000000000000001', name: 'deck', effective_settings: {} } as unknown as Node;
const rootNode = { ...node, effective_settings: { 'runtime.allow_host_exec': true } } as unknown as Node;

const event = (over: Partial<ActivityEntry>): ActivityEntry =>
  ({
    id: 'e1',
    type: 'node.exec',
    actor: 'owner',
    ts: new Date().toISOString(),
    data: { command: 'df -h', as: 'host', exit_code: 0, error: null, job_id: 'J1' },
    ...over,
  }) as ActivityEntry;

const listed = (items: ActivityEntry[]) => (qc: QueryClient) =>
  qc.setQueryData(nodeCommandsKey(node.id), { pages: [{ items, next_cursor: null }], pageParams: [undefined] });
const view = (props: Partial<Parameters<typeof ConsoleView>[0]> = {}, items: ActivityEntry[] = []) =>
  renderInMode(<ConsoleView node={node} owner phone={false} {...props} />, 'expert', { seed: listed(items) });

describe('Machine console (VM-2841)', () => {
  it('is for expert mode and the owner; anyone else reads why', () => {
    const as = (scope: string) =>
      renderBothModes(<NodeConsoleCard node={node} />, { seed: (qc) => qc.setQueryData(ME_KEY, { scope }) });
    expect(as('owner').simple).toBe('');
    expect(as('owner').expert).toContain('Command that only reads');
    const other = as('controller:global').expert;
    expect(other).toContain(ONLY_OWNER_CONSOLE);
    expect(other).not.toContain('<textarea');
  });

  it('empty: no earlier command, nothing to run yet, root off with the reason', () => {
    const html = view();
    expect(html).toContain('No command ran on this machine yet.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Inspect…</);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Review plan…</);
    expect(html).toContain('Root commands are off for this node');
    expect(view({ node: rootNode })).not.toContain('Root commands are off for this node');
  });

  it('a phone gets Inspect and the earlier commands, and reads why the rest is missing', () => {
    const html = view({ phone: true }, [event({})]);
    expect(html).toContain(NEEDS_WIDER);
    expect(html).not.toContain('>Fix plan<');
    expect(html).toContain('df -h');
    expect(html.match(/<div hidden="">/g)).toHaveLength(2);
  });

  it('filled: earlier commands with how they ran, their end and who ran them', () => {
    const rows = [
      event({}),
      event({
        id: 'e2',
        type: 'probe.exec',
        actor: 'controller:global',
        data: { command: 'sh -c "cat \\"/etc/x\\""', exit_code: 1, error: null },
      }),
      event({ id: 'e3', type: 'node.inspect', data: { command: 'uptime', exit_code: null, error: 'no answer' } }),
    ].map(earlierCommand);
    const html = renderInMode(<EarlierList rows={rows} />, 'expert');
    for (const text of ['as root on the machine', 'by owner', 'by controller', 'cat &quot;/etc/x&quot;', 'exit 1'])
      expect(html).toContain(text);
    expect(html).toContain('read only through the node');
    expect(html).toContain('no answer');
    // Only a job keeps its output.
    expect(html.match(/>Show output</g)).toHaveLength(1);
  });

  it('asks with the exact command, the target and the dangers', () => {
    const command = 'ufw  deny 22\necho done';
    const html = renderInMode(
      <ConfirmRun
        title="Run this plan on deck?"
        target="On deck, as root through the probe “deck”:"
        steps={[{ title: 'Firewall', command, dangers: ['network'] }]}
        action="Run as root"
        danger
        onConfirm={() => undefined}
        onClose={() => undefined}
      />,
      'expert',
    );
    for (const text of [command, 'On deck, as root through the probe', '1. Firewall', 'Changes remote access'])
      expect(html).toContain(text);
  });

  it('shows what runs on the machine, also after a reload, and keeps the last output (VM-3036)', () => {
    const job = (id: string, over: Partial<Job>) =>
      ({ id, kind: 'machine.fix', status: 'running', error: null, cancel_requested: false, ...over }) as Job;
    const running = job('J2', { cancel_requested: true });
    const html = renderInMode(<ConsoleOutput node={node} started="J1" />, 'expert', {
      seed: (qc) => {
        qc.setQueryData(runningJobsKey(node.id), { items: [running], next_cursor: null });
        const lines = [
          { seq: 1, line: 'Step 1/2: a' },
          { seq: 2, line: 'out| half way' },
        ];
        qc.setQueryData(['jobs', 'node-console', 'J2'], { job: running, lines });
      },
    });
    expect(html).toContain('Step 1/2: a\nhalf way');
    expect(html).toContain('Copy output');
    expect(html).toContain('Cancelling…');
    expect(html).toContain('no further step starts');
    expect(shownJobs([{ id: 'J1' }, { id: 'J3' }], 'J2')).toEqual(['J3', 'J2', 'J1']);
    expect(shownJobs([], 'J2')).toEqual(['J2']);
    expect(cancelNote('node.exec')).toBeNull();
    expect(renderInMode(<ConsoleOutput node={node} started={null} />, 'expert')).toBe('');
  });

  it('error: a failed job names its reason and keeps its output', () => {
    const job = { id: 'J1', status: 'failed', error: 'exit 127: nosuch: not found' };
    const lines = [
      { seq: 1, line: '$ nosuch' },
      { seq: 2, line: 'err| nosuch: not found' },
    ];
    const html = renderInMode(<JobOutput jobId="J1" />, 'expert', {
      seed: (qc) => qc.setQueryData(['jobs', 'node-console', 'J1'], { job, lines }),
    });
    expect(html).toMatch(/role="alert"[^>]*>exit 127: nosuch: not found/);
    expect(html).toContain('$ nosuch\nnosuch: not found');
    expect(html).not.toContain('>Cancel<');
  });

  it('builds the requests and says what is missing', () => {
    expect(planGap(EMPTY_PLAN)).toBe('Say what the plan is for.');
    const plan = { ...EMPTY_PLAN, reason: ' r ', steps: [{ title: ' t ', command: 'a  b' }] };
    expect(planGap({ ...plan, steps: [...plan.steps, { title: 'x', command: '' }] })).toMatch(/^Step 2 needs/);
    expect(planGap(plan)).toBeNull();
    expect(planGap({ ...plan, update: true })).toMatch(/how long/);
    expect(planGap({ ...plan, update: true, downtime: 'none', waitMin: '31' })).toMatch(/0 to 30/);
    const steps = [{ title: 't', command: { script: 'a  b' } }];
    expect(fixBody('n', plan, true)).toEqual({ node: 'n', reason: 'r', steps, dry_run: true });
    expect(fixBody('n', plan, false)).toEqual({ node: 'n', reason: 'r', steps, wait: false });
    expect(updatePlanBody({ ...plan, update: true, downtime: 'none', waitMin: '2' })).toEqual({
      reason: 'r',
      downtime: 'none',
      steps,
      drain_wait_s: 120,
      wait: false,
    });
    expect([wholeIn('60', 1, 600), wholeIn('0', 1, 600), wholeIn('1.5', 1, 600), wholeIn('', 0, 9)]).toEqual([
      60,
      null,
      null,
      null,
    ]);
  });

  it('says a refusal in the words of the console, not of the CLI or the API (VM-3039)', () => {
    const refused = (details: object) => refusalText(new ApiError(409, 'conflict', 'give --probe (applyFix)', details));
    expect(refused({ reason: 'not_inspection' })).toMatch(/only runs commands that read\. Put it in a Fix plan/);
    const probe = refused({ reason: 'no_probe', node: 'deck', skipped_probes: [{ name: 'old', why: 'another arch' }] });
    expect(probe).toMatch(/^No probe is connected on the machine of deck\. .*Nodes › Add node.*“Through the node”/);
    expect(probe).toContain('probe “old” (another arch).');
    expect(refused({ reason: 'danger_needs_own_plan', step: 2, dangers: ['disk'] })).toBe(
      'Step 2 changes disks: it needs a plan of its own, with only that step.',
    );
    expect(refusalText(new ApiError(503, 'unavailable', 'this master runs no jobs'))).toBe('This master runs no jobs.');
  });

  it('reads the audit and log texts', () => {
    expect(plainCommand('sh -c "a" (+20 bytes)')).toBe('a …');
    expect(plainCommand('sh -c "cut off')).toBe('sh -c "cut off');
    expect(dangerText([])).toBeNull();
    expect(dangerText(['disk', 'kernel'])).toBe('Changes disks and the kernel, drivers or bootloader');
    expect(execText([{ line: '$ ls' }, { line: 'out| a' }, { line: 'err| ' }])).toBe('$ ls\na\n');
  });
});
