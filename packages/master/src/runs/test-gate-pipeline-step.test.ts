// VM-2036 (found by bug hunt VM-1993): the test-pass gate role (VM-657) treats a pipeline agent step's test run (`run.pipeline_step`) as a test
// session of the pass: a failed gate session hands the gate to the step run (it is steered to run the full suites and
// file tasks), and a long step run makes a later pass look like the old one, so its first session gets 'tasks' and the
// full gate never runs. Expected: SPEC §17.45.10 "no task, no review queue, no test role"; SPEC §17.35 / VM-657: the
// gate runs once per pass, at least once.
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { gateSuccessor, testRoleFor } from './test-gate.js';

const T0 = Date.parse('2026-12-15T00:00:00.000Z');
const at = (h: number) => new Date(T0 + h * 3_600_000).toISOString();

const pipelineStep = {
  pipeline_run_id: '01M9VKHW5HP4WSXXCM5K9PGC2W',
  pipeline: 'deploy',
  step: 'smoke',
  instruction: 'check the staging site',
  inputs: {},
};

type R = Pick<Run, 'id' | 'mode' | 'status' | 'created_at' | 'ended_at' | 'test_role'> & {
  pipeline_step?: typeof pipelineStep;
};

const stepRun: R = {
  id: 'step',
  mode: 'test',
  status: 'running',
  created_at: at(0),
  ended_at: null,
  test_role: null,
  pipeline_step: pipelineStep,
};

describe('VM-2036 pipeline step runs and the gate role', () => {
  it('a failed gate session hands the gate to the task session, not to the pipeline step run', () => {
    const gate: R = {
      id: 'gate',
      mode: 'test',
      status: 'failed',
      created_at: at(1),
      ended_at: at(2),
      test_role: 'gate',
    };
    const tasks: R = {
      id: 'tasks',
      mode: 'test',
      status: 'running',
      created_at: at(1.5),
      ended_at: null,
      test_role: 'tasks',
    };
    const next = gateSuccessor([stepRun, gate, tasks], gate);
    expect(next?.id, 'the pipeline step run became the gate session').toBe('tasks');
  });

  it('the first session of a new pass is the gate session although a pipeline step run is still active', () => {
    // Pass 1: its gate session succeeded at 2 h. Pass 2 starts at 5 h (no task test session active any more).
    const passOneGate: R = {
      id: 'gate1',
      mode: 'test',
      status: 'succeeded',
      created_at: at(1),
      ended_at: at(2),
      test_role: 'gate',
    };
    expect(testRoleFor([passOneGate]), 'sanity: without the step run pass 2 gets the gate').toBe('gate');
    expect(testRoleFor([stepRun, passOneGate]), 'pass 2 lost its full gate to the step run').toBe('gate');
  });
});
