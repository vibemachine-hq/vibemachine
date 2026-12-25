// Ready check (VM-1750): what the first run still needs, each with a fix; Start only when nothing is missing.
import type { Account, DoctorReport, Node, RunPreview } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { canStart, readyChecks, readySummary, type ReadyInput } from './ReadyCheck.js';

const account = (over: Partial<Account> = {}) =>
  ({
    id: 'A1',
    name: 'claude-main',
    provider: 'claude',
    secret: 'VIBEM_ACCOUNT_A',
    state: 'ok',
    nodes: [],
    node_states: {},
    ...over,
  }) as unknown as Account; // secret-scan: allow (fake)
const node = (over: Partial<Node> = {}) =>
  ({ id: 'N1', name: 'pi', status: 'ready', last_heartbeat: { docker_ok: true }, ...over }) as unknown as Node;
const report = (checks: Partial<DoctorReport['checks'][number]>[] = []) =>
  ({ checks: checks.map((c) => ({ status: 'ok', detail: '', title: '', ...c })) }) as unknown as DoctorReport;
const preview = {
  mode: 'dev',
  provider: 'claude',
  model: 'sonnet',
  node: { id: 'N1', name: 'pi' },
  account: { id: 'A1', name: 'claude-main' },
} as unknown as RunPreview;
const all: ReadyInput = {
  accounts: [account()],
  nodes: [node()],
  doctor: report([{ id: 'git.builtin', status: 'ok' }]),
  project: { name: 'Sync' },
  task: { key: 'SYNC-1', title: 'Plan' },
  preview,
};
const byKey = (i: ReadyInput) => Object.fromEntries(readyChecks(i).map((c) => [c.key, c]));

describe('ready check (VM-1750)', () => {
  it('all there: every check ok (tools still installing), Start enabled', () => {
    const items = readyChecks(all);
    expect(items.map((i) => i.key)).toEqual(['account', 'node', 'git', 'tools', 'project', 'task', 'start']);
    expect(items.filter((i) => i.state !== 'ok').map((i) => i.key)).toEqual(['tools']);
    expect(byKey(all).start!.detail).toBe('dev run on pi with claude sonnet (claude-main)');
    expect(canStart(items)).toBe(true);
    expect(readySummary(items)).toBe('Ready');
  });

  it('a machine without Docker is ready when its runs use the host runtime (VM-2705)', () => {
    const hb = { docker_ok: false, runtimes: ['docker', 'host'] };
    const mac = node({ name: 'mac', last_heartbeat: hb as never });
    const items = readyChecks({ ...all, nodes: [mac] });
    expect(items.find((i) => i.key === 'node')).toMatchObject({
      state: 'ok',
      detail: 'mac: ready, runs use the host runtime',
    });
    expect(canStart(items)).toBe(true);
    // A container run cannot start there: the start names Docker, the node stays ready.
    const refused = byKey({
      ...all,
      nodes: [mac],
      preview: {
        refused: {
          code: 'no_node',
          message: 'no node can take the run: mac: has no Docker (it takes host runtime runs only)',
        },
      },
    });
    expect(refused.node!.state).toBe('ok');
    expect(refused.start).toMatchObject({ state: 'missing', fix: { href: '/nodes' } });
    expect(refused.start!.detail).toMatch(/^This run needs Docker, and mac has none\./);
  });

  it('a node whose Docker stopped counts only for a host run placed on it (VM-2705)', () => {
    const at = '2026-12-02T12:00:00.000Z';
    const pi = node({
      last_heartbeat: { docker_ok: false, docker_last_ok_at: at, runtimes: ['docker', 'host'] } as never,
    });
    expect(byKey({ ...all, nodes: [pi] }).node!.state).toBe('missing');
    const host = { ...preview, runtime: 'host' } as RunPreview;
    expect(byKey({ ...all, nodes: [pi], preview: host }).node!.state).toBe('ok');
  });

  it('names each missing piece with its fix', () => {
    const none = byKey({ ...all, accounts: [], nodes: [], project: null, task: null, preview: undefined });
    expect(none.account).toMatchObject({ state: 'missing', fix: { kind: 'account' } });
    expect(none.node).toMatchObject({ state: 'missing', fix: { kind: 'link', href: '/nodes' } });
    expect(none.node!.detail).toMatch(/No node has joined/);
    expect(none.project).toMatchObject({ state: 'missing', fix: { kind: 'step', step: 'project' } });
    expect(none.task).toMatchObject({ state: 'missing', fix: null });
    expect(none.start).toBeUndefined();
    const pending = account({ secret: null, nodes: [] });
    expect(byKey({ ...all, accounts: [pending] }).account).toMatchObject({
      state: 'missing',
      fix: { kind: 'login', account: pending },
    });
    expect(byKey({ ...all, task: null }).task).toMatchObject({ fix: { kind: 'step', step: 'task' } });
    const docker = byKey({ ...all, nodes: [node({ last_heartbeat: { docker_ok: false } as never })] }).node!;
    expect(docker.detail).toBe('Docker on pi is not running: runs cannot start there.');
    const git = byKey({
      ...all,
      doctor: report([
        { id: 'git.builtin', status: 'fail', title: 'Git provider builtin', detail: 'spawn git ENOENT' },
      ]),
    }).git!;
    expect(git).toMatchObject({ state: 'missing', detail: 'Git provider builtin: spawn git ENOENT' });
    const refused = readyChecks({
      ...all,
      preview: { refused: { code: 'no_account', message: 'no usable claude account' } },
    });
    expect(refused.find((i) => i.key === 'start')).toMatchObject({
      state: 'missing',
      detail: 'no usable claude account',
    });
    expect(canStart(refused)).toBe(false);
    expect(readySummary(refused)).toBe('1 missing');
  });

  it('a refused start reads in plain words with the page that fixes it (VM-1850)', () => {
    const refused = readyChecks({
      ...all,
      preview: {
        refused: {
          code: 'conflict',
          message: 'no node can take the run: pi: no usable claude account (no claude account for dev runs)',
        },
      },
    });
    expect(refused.find((i) => i.key === 'start')).toMatchObject({
      state: 'missing',
      detail: expect.stringMatching(/^No AI account can take dev runs yet\. Add a Claude or Codex account/),
      fix: { kind: 'link', href: '/integrations/ai', label: 'Open Accounts' },
    });
    expect(canStart(refused)).toBe(false);
  });

  it('simple mode says machine, offline and Build (VM-3031)', () => {
    const simple = (over: Partial<ReadyInput>) =>
      Object.fromEntries(readyChecks({ ...all, ...over }, 'simple').map((c) => [c.key, c]));
    expect(simple({}).start!.detail).toBe('Build run on pi with claude sonnet (claude-main)');
    expect(simple({ nodes: [] }).node).toMatchObject({
      label: 'Machine ready',
      detail: 'No machine has joined yet: a machine runs the agents.',
      fix: { label: 'Open Machines' },
    });
    expect(simple({ nodes: [node({ status: 'unreachable' })] }).node!.detail).toBe(
      'No machine is ready (pi: offline).',
    );
    const refused = { refused: { code: 'conflict', message: 'no node can take the run: pi: unreachable' } };
    expect(simple({ preview: refused }).start!.detail).toBe('No machine can take the run: pi is offline.');
  });

  it('loading or no self-test yet is pending, not missing; tool failures never block', () => {
    const loading = readyChecks({
      ...all,
      accounts: undefined,
      nodes: undefined,
      doctor: undefined,
      preview: undefined,
    });
    expect(loading.filter((i) => i.state === 'missing')).toEqual([]);
    expect(canStart(loading)).toBe(false);
    expect(readySummary(loading)).toBe('Checking…');
    expect(byKey({ ...all, doctor: null }).git).toMatchObject({ state: 'pending', fix: { kind: 'recheck' } });
    const tools = readyChecks({
      ...all,
      doctor: report([{ id: 'node.tools', status: 'warn', detail: '1 tool failed.' }]),
    });
    expect(tools.find((i) => i.key === 'tools')).toMatchObject({ state: 'pending' });
    expect(canStart(tools)).toBe(true);
  });
});
