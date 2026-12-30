/**
 * Extra verification of a task (task VM-1746): a test run verifies a task whose `verification` field lists checks
 * only when the task's handoff (or the verify note) reports each of them — done, or not possible and why. Otherwise
 * `verify` answers 409 `verification_unreported` with the missing checks. Owners, controllers and other run modes are
 * not gated; a task without the field is verified the standard way.
 */
import { unreportedChecks, type Run, type Task } from '@vibem/shared';
import { HttpError } from '../errors.js';

export function checkVerificationReported(
  run: Pick<Run, 'mode'> | undefined,
  task: Pick<Task, 'key' | 'verification' | 'handoff'>,
  note: string | undefined,
): void {
  if (!run || run.mode !== 'test' || !task.verification?.trim()) return;
  const missing = unreportedChecks(task.verification, `${task.handoff ?? ''}\n${note ?? ''}`);
  if (!missing.length) return;
  throw new HttpError(
    409,
    'verification_unreported',
    `${task.key} lists extra verification checks the handoff does not report: ${missing.map((m) => `"${m}"`).join(', ')}. ` +
      `Run each one and report it (done, or not possible and why) with \`vibem handoff ${task.key} "…"\` or the verify ` +
      'note (-m), repeating the check, then verify again',
    { task: task.key, missing },
  );
}

/**
 * The run's part of a split owner check (task VM-3124): a test run verifies only when its note says how each step went,
 * else 409 `verification_unreported`. The dev handoff does not count: it names the steps before anyone did them.
 */
export function checkRunStepsReported(
  run: Pick<Run, 'mode'> | undefined,
  task: Pick<Task, 'key' | 'owner_check'>,
  note: string | undefined,
): void {
  if (run?.mode !== 'test' || !task.owner_check) return;
  const missing = unreportedChecks(task.owner_check.run_steps.map((s) => `- ${s}`).join('\n'), note ?? '');
  if (!missing.length) return;
  throw new HttpError(
    409,
    'verification_unreported',
    `${task.key} has an owner check whose first part is yours; the verify note does not report: ` +
      `${missing.map((m) => `"${m}"`).join(', ')}. Do each step and verify with -m repeating it with its result; ` +
      `what you cannot do: \`vibem task wait-owner ${task.key} --run-cannot "<why>"\``,
    { task: task.key, missing },
  );
}
