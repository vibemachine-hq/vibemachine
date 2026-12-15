/**
 * The health item of a side mode that cannot start (task VM-770): ready design/research tasks, but every node refuses
 * the mode's runs for a reason the owner must fix (most often `runtime.allowed_modes`). One per project and mode and
 * episode (key `placement:<project id>:<mode>`); it resolves when a run of the mode starts or no ready task is left.
 */
import { configModeOf, type Project, type SideMode } from '@vibem/shared';

export interface SideStuckInput {
  project: Pick<Project, 'id' | 'name'>;
  mode: SideMode;
  /** The refusal, `<mode> run: no node can take the run: <node>: <why>; …`. */
  reason: string;
  since: number;
  /** Keys of the mode's ready tasks. */
  waiting: readonly string[];
  /** Parents held back by them: `VM-425 (waits for VM-712)`. */
  parents: readonly string[];
}

const list = (keys: readonly string[], max = 10) =>
  keys.length ? `${keys.slice(0, max).join(', ')}${keys.length > max ? ` and ${keys.length - max} more` : ''}` : '—';

/** `2026-12-05 16:56 UTC`: the item stays in the inbox for days, so the date is always there (VM-792). */
export const utcStamp = (ms: number) => {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

export const sideStuckKey = (projectId: string, mode: SideMode) => `placement:${projectId}:${mode}`;

export function sideStuckItem(i: SideStuckInput): { key: string; title: string; context: string } {
  const Mode = `${i.mode[0]!.toUpperCase()}${i.mode.slice(1)}`;
  const fix = /runs not allowed/.test(i.reason)
    ? // Design variant runs are dev runs (VM-1839): the mode to allow is dev (VM-2041).
      `Fix: allow ${configModeOf(i.mode)} runs on a node (node page → Placement → Allowed modes), or change the task's type.`
    : "Fix: give a node what the run needs (the nodes above say what is missing), or change the task's type.";
  return {
    key: sideStuckKey(i.project.id, i.mode),
    title: `${Mode} runs cannot start in ${i.project.name}`,
    context: [
      `Since ${utcStamp(i.since)} no ${i.mode} run of ${i.project.name} could start, though ${i.mode} tasks are ready:`,
      '',
      `> ${i.reason.slice(0, 2000)}`,
      '',
      `Waiting ${i.mode} tasks: ${list(i.waiting)}.`,
      ...(i.parents.length ? [`Parents held back by them: ${list(i.parents)}.`] : []),
      '',
      fix,
      '',
      `This item resolves itself when a ${i.mode} run of the project starts or no ready ${i.mode} task is left.`,
    ].join('\n'),
  };
}
