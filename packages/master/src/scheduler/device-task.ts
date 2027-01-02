import type { TaskService } from '../tasks/service.js';
import { deviceWants, wantsDevices } from '../nodes/devices.js';

/**
 * The scheduler's device question ({@link SchedulerOptions.deviceTask}): the task a planned start of a stream should
 * take because it needs hardware — devices (VM-2) or GPUs (VM-435) for a dev start, a review task whose hardware a
 * ready node can give now for a test start (VM-502) — else null.
 *
 * `lane` is the stream: a lane id or `null` for the main stream, also in a project without lanes (VM-2024): the dev
 * question is then the main-stream question, so VM-1644's parallel guard (no task linked to or overlapping a task in
 * progress in another run) and the run-profile filter (profiled tasks get their own start, VM-1912) apply to it too.
 */
export function deviceTaskFor(
  tasks: TaskService,
  projectId: string,
  lane: string | null,
  mode: 'dev' | 'test' = 'dev',
): string | null {
  if (mode === 'test') return tasks.next(projectId, 'test', { hardware: true }).task?.key ?? null;
  const task = tasks.next(projectId, 'dev', { lane, answers: false }).task;
  return task && (wantsDevices(deviceWants(task)) || task.requirements?.gpu) ? task.key : null;
}
