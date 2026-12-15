/**
 * One full quality gate per pass of parallel test sessions (task VM-657, SPEC §17.35): with
 * `workflow.max_merge_test_runs` > 1 the first test session of a pass is its **gate session** (`run.test_role = 'gate'`,
 * its prompt keeps the full suites and gate); the others (`tasks`) verify their tasks with targeted checks. A pass is
 * the stretch in which test sessions of the project overlap. A gate session that ends without succeeding hands the role
 * to the oldest other active session; a session starting later in the pass takes it when no gate session is active and
 * none succeeded in the pass — so the gate runs once per pass, at least once.
 */
import type { Run } from '@vibem/shared';

export type TestRole = 'gate' | 'tasks';

const ACTIVE = new Set<Run['status']>(['queued', 'starting', 'running', 'idle']);

type RoleRun = Pick<Run, 'id' | 'mode' | 'status' | 'created_at' | 'ended_at' | 'test_role'> &
  Partial<Pick<Run, 'pipeline_step'>>;

/** Test sessions of the loop: a pipeline agent step's run has no test role (SPEC §17.45.10, VM-2036). */
const isSession = (r: RoleRun) => r.mode === 'test' && !r.pipeline_step;

/** The role of a new test session among the project's runs (its other test runs, any status). */
export function testRoleFor(runs: readonly RoleRun[]): TestRole {
  const tests = runs.filter(isSession);
  const active = tests.filter((r) => ACTIVE.has(r.status));
  if (active.some((r) => r.test_role === 'gate')) return 'tasks';
  if (active.length === 0) return 'gate';
  // The pass began with its oldest active session: a gate session that succeeded since then ran the gate already.
  const passStart = active.map((r) => r.created_at).sort()[0]!;
  const ran = tests.some(
    (r) => r.test_role === 'gate' && r.status === 'succeeded' && (r.ended_at ?? r.created_at) >= passStart,
  );
  return ran ? 'tasks' : 'gate';
}

/** The session that takes over the gate from an ended gate session that did not succeed (oldest active other one). */
export function gateSuccessor<T extends RoleRun>(runs: readonly T[], ended: RoleRun): T | null {
  if (ended.mode !== 'test' || ended.test_role !== 'gate' || ended.status === 'succeeded') return null;
  const others = runs
    .filter((r) => isSession(r) && r.id !== ended.id && ACTIVE.has(r.status))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (others.some((r) => r.test_role === 'gate')) return null;
  return others[0] ?? null;
}

/** The steer message of a running session that becomes the gate session. */
export function gateTakeoverMessage(ended: Pick<Run, 'id' | 'status'>): string {
  return (
    `The gate session of this test pass (run ${ended.id}) ended ${ended.status} before it finished. You are the gate ` +
    "session now: run the project's full test suites (unit, integration) and its quality gate (its default e2e " +
    'selection) once before you ' +
    'finish, and file what fails on the merge branch as tasks. Go on verifying your tasks as before.'
  );
}
