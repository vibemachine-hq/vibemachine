// The Machine console (VM-2841): empty, filled, refused (no right) and error states, the question before a run, texts.
import type { ActivityEntry, FixPlanResult, Node, ProbeExecResult } from '@vibem/shared';
import type { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { renderBothModes, renderInMode } from '../ui/renderModes.js';
import {
  CommandOutput,
  ConfirmRun,
  ConsoleView,
  EarlierList,
  JobOutput,
  NEEDS_WIDER,
  nodeCommandsKey,
  NodeConsoleCard,
  ONLY_OWNER_CONSOLE,
  PlanOutcome,
} from './NodeConsoleCard.js';
import {
  dangerText,
  earlierCommand,
  EMPTY_PLAN,
  execText,
  fixBody,
  planGap,
  plainCommand,
  updatePlanBody,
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

const res = (over: Partial<ProbeExecResult> = {}): ProbeExecResult => ({
  ok: true,
  exit_code: 0,
  signal: null,
  timed_out: false,
  stdout: 'up 3 days\n',
  stderr: '',
  truncated: false,
  error: null,
  ...over,
});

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

  it('shows output with Copy, a failed command in red and a plan with its skipped steps', () => {
    const out = renderInMode(<CommandOutput command="uptime" how="x" outcome="exit 0" ok text="up" />, 'expert');
    expect(out).toContain('Copy output');
    const plan = {
      ok: false,
      doctor: null,
      steps: [
        { title: 'a', command: 'a', dangers: [], status: 'failed', result: res({ ok: false, exit_code: 2 }) },
        { title: 'b', command: 'b', dangers: [], status: 'skipped', result: null },
      ],
    } as unknown as FixPlanResult;
    const html = renderInMode(<PlanOutcome result={plan} />, 'expert');
    expect(html).toContain('A step failed');
    expect(html).toMatch(/text-red">exit 2</);
    expect(html).toContain('not run: an earlier step failed');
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
    expect(fixBody('n', plan, false)).toEqual({ node: 'n', reason: 'r', steps });
    expect(updatePlanBody({ ...plan, update: true, downtime: 'none', waitMin: '2' })).toEqual({
      reason: 'r',
      downtime: 'none',
      steps,
      drain_wait_s: 120,
    });
    expect([wholeIn('60', 1, 600), wholeIn('0', 1, 600), wholeIn('1.5', 1, 600), wholeIn('', 0, 9)]).toEqual([
      60,
      null,
      null,
      null,
    ]);
  });

  it('reads the audit and log texts', () => {
    expect(plainCommand('sh -c "a" (+20 bytes)')).toBe('a …');
    expect(plainCommand('sh -c "cut off')).toBe('sh -c "cut off');
    expect(dangerText([])).toBeNull();
    expect(dangerText(['disk', 'kernel'])).toBe('Changes disks and the kernel, drivers or bootloader');
    expect(execText([{ line: '$ ls' }, { line: 'out| a' }, { line: 'err| ' }])).toBe('$ ls\na\n');
  });
});
