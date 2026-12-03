// Update packages on a node (task VM-489): tools with apply, Nix sync, OS list, one grouped summary and the event.
import { PackagesUpdateResult as ResultSchema, type Job, type JsonObject, type Node } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';
import type { JobContext, JobRunner } from '../jobs/service.js';
import {
  packagesUpdateJob,
  packagesUpdateRunner,
  packagesUpdateSummary,
  updatedLines,
  type PackagesUpdateResult,
} from './packages-update.js';

const NODE_ID = '01JN0DE0000000000000000001';
const node = (updates?: unknown) =>
  ({
    id: NODE_ID,
    name: 'pi5',
    last_heartbeat: updates ? { system: { updates } } : null,
  }) as unknown as Node;

function ctx(params: JsonObject) {
  const lines: string[] = [];
  const progress: number[] = [];
  const c: JobContext = {
    job: { id: '01JJ0B00000000000000000001', created_by: 'owner' } as Job,
    params,
    attempt: 1,
    signal: new AbortController().signal,
    progress: (p) => progress.push(p),
    log: (l) => lines.push(l),
  };
  return { c, lines, progress };
}

const tools: JobRunner = async ({ params, log, progress }) => {
  expect(params).toEqual({ node_id: NODE_ID, apply: true });
  log('claude: updated 2.1.0 → 2.2.0');
  progress(50);
  return {
    node_id: NODE_ID,
    tools: {
      claude: { outcome: 'updated', current: '2.2.0', latest: '2.2.0', previous: '2.1.0' },
      codex: { outcome: 'failed', current: '0.9.0', latest: '0.10.0', error: 'smoke test failed' },
      playwright: { outcome: 'up_to_date', current: '1.64.1', latest: '1.64.1' },
      gemini: { outcome: 'not_installed', current: null, latest: null },
    },
  } as unknown as JsonObject;
};
const nix: JobRunner = async () =>
  ({
    node_id: NODE_ID,
    revision: 'a'.repeat(40),
    profiles: [
      { scope: 'shared', installed: ['ripgrep'], removed: [], failed: [] },
      {
        scope: 'project',
        project_id: 'P1',
        installed: ['jq', 'ripgrep'],
        removed: ['fd'],
        failed: [{ attr: 'bad', error: 'no such attr' }],
      },
    ],
  }) as unknown as JsonObject;

const OS = {
  checked_at: '2026-12-02T10:00:00.000Z',
  manager: 'apt',
  source: 'host',
  count: 2,
  security: 1,
  packages: [
    { name: 'openssl', from: '3.0.1', to: '3.0.2' },
    { name: 'curl', from: null, to: '8.5.0' },
  ],
  reboot_required: false,
};

describe('packages_update job (VM-489)', () => {
  it('runs tools with apply and the Nix sync, lists OS updates, reports once in the digest and audits', async () => {
    const digest = { applied: vi.fn() };
    const events = { publish: vi.fn() };
    const run = packagesUpdateRunner({
      nodes: { load: () => node(OS) },
      tools,
      nix,
      digest,
      events: events as never,
    });
    const { c, lines, progress } = ctx({ node_id: NODE_ID, tools: true, nix: true });
    const result = (await run(c)) as unknown as PackagesUpdateResult;
    expect(ResultSchema.safeParse(result).success).toBe(true);
    expect(result.tools).toEqual({
      ran: true,
      updated: [{ name: 'claude', from: '2.1.0', to: '2.2.0' }],
      failed: [{ name: 'codex', latest: '0.10.0', error: 'smoke test failed' }],
      up_to_date: ['playwright'],
      skipped: ['gemini'],
      error: null,
    });
    expect(result.nix).toMatchObject({
      ran: true,
      installed: ['jq', 'ripgrep'],
      removed: ['fd'],
      failed: [{ attr: 'bad', error: 'no such attr' }],
      nothing: false,
      error: null,
    });
    expect(result.os).toEqual({
      pending: 2,
      security: 1,
      packages: ['openssl 3.0.1 → 3.0.2', 'curl → 8.5.0'],
      reboot_required: false,
    });
    expect(digest.applied).toHaveBeenCalledWith(expect.objectContaining({ name: 'pi5' }), [
      'claude 2.1.0 → 2.2.0',
      'nix jq',
      'nix ripgrep',
    ]);
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'node.packages_updated',
        node_id: NODE_ID,
        actor: 'owner',
        summary:
          'Updated packages on pi5: 1 tool updated, 1 tool failed · 2 Nix packages installed, 1 removed, 1 failed · 2 OS updates pending',
      }),
    );
    // Step logs are prefixed; progress is mapped tools 0–60, nix 60–95, then 100.
    expect(lines).toContain('tools: claude: updated 2.1.0 → 2.2.0');
    expect(progress).toContain(30);
    expect(progress.at(-1)).toBe(100);
  });

  it('runs only the chosen step; a failing step is reported, not thrown', async () => {
    const nixSpy = vi.fn(nix);
    const run = packagesUpdateRunner({
      nodes: { load: () => node() },
      tools: async () => {
        throw new Error('node pi5 is not connected');
      },
      nix: nixSpy,
    });
    const result = (await run(ctx({ node_id: NODE_ID, tools: true, nix: false }).c)) as unknown as PackagesUpdateResult;
    expect(nixSpy).not.toHaveBeenCalled();
    expect(result.tools.error).toBe('node pi5 is not connected');
    expect(result.nix.ran).toBe(false);
    expect(result.os.pending).toBeNull();
    expect(packagesUpdateSummary(result)).toBe('tools: node pi5 is not connected');
  });

  it('summaries and digest lines', () => {
    const empty: PackagesUpdateResult = {
      node_id: NODE_ID,
      node_name: 'pi5',
      tools: { ran: true, updated: [], failed: [], up_to_date: ['claude'], skipped: [], error: null },
      nix: { ran: true, revision: null, installed: [], removed: [], failed: [], nothing: true, error: null },
      os: { pending: 0, security: 0, packages: [], reboot_required: null },
    };
    expect(packagesUpdateSummary(empty)).toBe('tools up to date · no Nix packages wanted');
    expect(updatedLines(empty)).toEqual([]);
    expect(packagesUpdateSummary({ ...empty, nix: { ...empty.nix, nothing: false } })).toBe(
      'tools up to date · Nix packages up to date',
    );
    expect(packagesUpdateJob(NODE_ID, 'owner', { tools: true, nix: false })).toMatchObject({
      kind: 'packages_update',
      node_id: NODE_ID,
      params: { node_id: NODE_ID, tools: true, nix: false },
    });
  });
});
