// Runbook dialog › More options and the node of Run now (VM-2846).
import type { Node, Project, Runbook } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';
import {
  canHold,
  ReserveFields,
  reservationOf,
  reservationText,
  reservationWarning,
  reserveForm,
  reserveProblem,
  RunbookDialog,
  runbookRunBody,
  RunDialog,
} from './RunbooksPage.js';

const node = (name: string, allocatable: Partial<Record<'memory_mb' | 'cpus' | 'pids', number | null>>) =>
  ({
    id: `id-${name}`,
    name,
    status: 'ready',
    labels: {},
    effective_resources: { allocatable: { memory_mb: null, cpus: null, pids: null, disk_gb: null, ...allocatable } },
  }) as unknown as Node;
const pi = node('pi5', { memory_mb: 7000, cpus: 4, pids: 4096 });
const deck = node('steamdeck', { memory_mb: 12000, cpus: 2, pids: 4096 });
const empty = reserveForm(undefined);

const runbook = {
  id: 'rb',
  version: 1,
  name: 'Heavy tests',
  prompt: 'Run them',
  inputs: [],
  requires: { tools: [], devices: [], resources: { memory_mb: 6144, pids: 4096 } },
  expected_result: '',
  policy: 'ask',
  trigger: null,
} as unknown as Runbook;
const project = { id: 'p', slug: 'shop', name: 'Shop' } as unknown as Project;

describe('runbook reservation', () => {
  it('reads and writes the form; empty and 0 reserve nothing', () => {
    expect(reserveForm({ memory_mb: 6144 })).toEqual({ memory_mb: '6144', cpus: '', pids: '' });
    expect(reservationOf(empty)).toBeNull();
    expect(reservationOf({ ...empty, cpus: '0' })).toBeNull();
    expect(reservationOf({ memory_mb: ' 6144 ', cpus: '1.5', pids: '' })).toEqual({ memory_mb: 6144, cpus: 1.5 });
    expect(reservationText({ memory_mb: 6144, cpus: 1, pids: 4096 })).toBe('6144 MB, 1 CPU, 4096 processes');
    expect(reservationText(undefined)).toBeNull();
  });

  it('refuses what the master would refuse', () => {
    expect(reserveProblem(empty)).toBeNull();
    expect(reserveProblem({ ...empty, cpus: '1.5' })).toBeNull();
    expect(reserveProblem({ ...empty, memory_mb: '1.5' })?.field).toBe('memory_mb');
    expect(reserveProblem({ ...empty, cpus: '-1' })?.field).toBe('cpus');
    expect(reserveProblem({ ...empty, pids: '2000000' })?.text).toBe('Processes: a whole number from 0 to 1048576.');
  });

  it('warns only when no single node holds all of it; unknown sizes are no refusal', () => {
    expect(reservationWarning({ memory_mb: 10000 }, [pi, deck])).toBeNull();
    // Each amount fits somewhere, both together nowhere.
    expect(reservationWarning({ memory_mb: 10000, cpus: 3 }, [pi, deck])).toBe(
      'No node can hold this, so the runbook would not start: pi5 has 7000 MB, 4 CPUs; steamdeck has 12000 MB, 2 CPUs.',
    );
    expect(reservationWarning({ memory_mb: 99999 }, [pi, node('new', {})])).toBeNull();
    expect(reservationWarning({ memory_mb: 99999 }, [])).toBeNull();
    expect(reservationWarning(null, [pi])).toBeNull();
    expect(canHold({ name: 'old' }, { cpus: 9 })).toBe(true);
  });

  it('shows the warning in the fold', () => {
    const fold = (memory_mb: string) =>
      renderBothModes(
        <ReserveFields value={{ ...empty, memory_mb }} onChange={() => {}} problem={null} errId="e" initiallyOpen />,
        { seed: (qc) => qc.setQueryData(['nodes', 'list'], [pi, deck]) },
      ).expert;
    expect(fold('99999')).toContain('No node can hold this');
    expect(fold('')).not.toContain('No node can hold this');
    expect(fold('1.5')).not.toContain('No node can hold this');
  });
});

describe('runbook dialogs', () => {
  const seed =
    (scope: string) => (qc: Parameters<NonNullable<Parameters<typeof renderBothModes>[1]>['seed'] & {}>[0]) => {
      qc.setQueryData(ME_KEY, { scope });
      qc.setQueryData(['nodes', 'start-run'], [pi, deck]);
    };

  it('More options holds the stored reservation, in expert mode only', () => {
    const html = renderBothModes(<RunbookDialog project={project} runbook={runbook} onClose={() => {}} />, {
      seed: seed('owner'),
    });
    expect(html.expert).toMatch(/<details[^>]* open=""/);
    expect(html.expert).toContain('value="6144"');
    expect(html.simple).not.toContain('Memory, MB');
    const fresh = renderBothModes(<RunbookDialog project={project} runbook={null} onClose={() => {}} />, {
      seed: seed('run'),
    }).expert;
    expect(fresh).not.toMatch(/<details[^>]* open=""/);
    expect(fresh).toContain(NOT_ALLOWED);
  });

  it('Run now offers the nodes, marks the ones too small and shows a refusal', () => {
    const big = { ...runbook, requires: { ...runbook.requires, resources: { memory_mb: 10000 } } };
    const html = renderBothModes(
      <RunDialog
        runbook={big}
        pending={false}
        error={new ApiError(409, 'conflict', 'no node has room')}
        onRun={() => {}}
        onClose={() => {}}
      />,
      { seed: seed('owner') },
    );
    expect(html.expert).toContain('Any node');
    expect(html.expert).toMatch(/pi5[^<]* · too small for what it reserves/);
    expect(html.expert).not.toMatch(/steamdeck[^<]*too small/);
    expect(html.expert).toContain('No node has room');
    expect(html.simple).not.toContain('Any node');
  });

  it('sends the node only when one is chosen', () => {
    expect(runbookRunBody({}, '')).toEqual({});
    expect(runbookRunBody({ ip: 'x' }, 'id-pi5')).toEqual({ inputs: { ip: 'x' }, node: 'id-pi5' });
  });
});
