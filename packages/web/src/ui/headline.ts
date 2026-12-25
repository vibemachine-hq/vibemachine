/**
 * The project header's one status line (VM-2756): the most important fact in one line — what blocks the project, a node
 * that stopped reporting, an account at its limit, else what runs and where the work cycle stands. The rest opens on a
 * click on it. Pure, so the order is tested without a browser.
 */
import type { SchedulerStatus, UiMode } from '@vibem/shared';
import { plainRefusal, reasonWords, refusalText } from './runRefusal.js';
import { WORK_MODES } from './slots.js';
import type { StatusItem } from './status.js';

export type HeadlineKind = 'blocked' | 'node' | 'limited' | 'running' | 'draining' | 'review' | 'state' | 'none';

export interface Headline {
  kind: HeadlineKind;
  tone: 'red' | 'yellow' | null;
  text: string;
  /** The page that fixes a blocked project. */
  action?: { label: string; to: string };
}

interface LiveRun {
  project_id: string | null;
  status: string;
  mode: string;
  task_ids: readonly string[];
}

/** The live run the line names (work runs first, then one with a task) and how many more run. */
export function headlineRun<R extends LiveRun>(runs: readonly R[], projectId: string): { run: R; more: number } | null {
  const live = runs.filter((r) => r.project_id === projectId && (r.status === 'running' || r.status === 'starting'));
  const rank = (r: R) => (WORK_MODES.has(r.mode) ? 0 : 2) + (r.task_ids.length ? 0 : 1);
  const run = [...live].sort((a, b) => rank(a) - rank(b))[0];
  return run ? { run, more: live.length - 1 } : null;
}

/** `Dev run on SM-1 · 1 more run`; simple mode `Working on SM-1 Checkout page`. */
export function runText(
  live: { run: Pick<LiveRun, 'mode'>; more: number },
  task: { key: string; title: string } | null,
  simple: boolean,
): string {
  if (simple) return task ? `Working on ${task.key} ${task.title}` : 'Working';
  const mode = `${live.run.mode[0]?.toUpperCase() ?? ''}${live.run.mode.slice(1)}`;
  const what = `${mode} ${WORK_MODES.has(live.run.mode) ? 'run' : 'session'}${task ? ` on ${task.key}` : ''}`;
  return live.more ? `${what} · ${live.more} more run${live.more === 1 ? '' : 's'}` : what;
}

const LABEL = { running: 'Running', ready: 'Next', idle: 'Idle', waiting: 'Waiting' } as const;

export function projectHeadline(input: {
  slug: string;
  /** The project's status items (`projectStatusItems`). */
  items: readonly StatusItem[];
  entry: SchedulerStatus['projects'][number] | undefined;
  /** "codex-pi limited until 02:51" (`limitedText`), else null. */
  limited: string | null;
  /** What runs (`runText`), else null. */
  running: string | null;
  /** `36 min of 4 h dev phase` (`phaseText().short`; null in simple and parallel mode). */
  phase: string | null;
  /** The entry waits only for the scheduler the banner above says is off. */
  bannerSaysIt: boolean;
  /** Simple mode words the reasons (VM-3031). */
  mode?: UiMode;
}): Headline {
  const { entry, items, mode = 'expert' } = input;
  const find = (test: (i: StatusItem) => boolean) => items.find(test);
  if (entry?.cannot_start) {
    const plain = plainRefusal(entry.cannot_start.reason, mode);
    return {
      kind: 'blocked',
      tone: 'red',
      text: `Runs cannot start: ${plain?.text ?? reasonWords(refusalText(entry.cannot_start.reason, mode), mode)}`,
      action: {
        label: plain?.fix?.label ?? 'Settings',
        to: plain?.fix?.href ?? `/projects/${encodeURIComponent(input.slug)}/settings`,
      },
    };
  }
  const nodes = items.filter((i) => i.key.startsWith('node-'));
  if (nodes.length) return { kind: 'node', tone: 'red', text: nodes.map((n) => n.text).join(' · ') };
  if (input.limited) return { kind: 'limited', tone: 'red', text: input.limited };
  const withPhase = (text: string) => (input.phase ? `${text} · ${input.phase}` : text);
  if (input.running) return { kind: 'running', tone: null, text: withPhase(input.running) };
  const draining = find((i) => i.key === 'draining');
  if (draining) return { kind: 'draining', tone: 'yellow', text: draining.text };
  const review = find((i) => i.key === 'review-queue') ?? find((i) => i.key === 'review-skipped');
  if (review) return { kind: 'review', tone: 'yellow', text: review.text };
  if (entry && !input.bannerSaysIt)
    return { kind: 'state', tone: null, text: `${LABEL[entry.state]}: ${reasonWords(entry.reason, mode)}` };
  return { kind: 'none', tone: null, text: withPhase('No run now') };
}
