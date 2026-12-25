// The condition of a follow-up (task VM-1002) without zod: its parts, the words for it and the `--when` parser of
// `vibem chat follow-up` (the CLI loads no zod; the schema is FollowUpWhen in chat-request-follow-up.ts).

/** The item of a follow-up's result (`vibem chat follow-up result`). */
export const FOLLOW_UP_RESULT_ITEM = 'result';

/** Events a follow-up waits for (besides `time` and `cron`). */
export const FOLLOW_UP_EVENTS = [
  'run_pushed',
  'run_ended',
  'task_review',
  'task_merged',
  'task_verified',
  'task_done',
  'inbox_answered',
  'job_finished',
  'deployed',
  'ci_finished',
] as const;
export type FollowUpEvent = (typeof FOLLOW_UP_EVENTS)[number];

/** How far ahead a follow-up may wait (and its time be): 30 days, the longest a chat request lives. */
export const FOLLOW_UP_MAX_AHEAD_S = 30 * 24 * 3600;

/** A follow-up's condition as sent (the schema FollowUpWhen checks it). */
export type FollowUpWhenInput =
  | { on: 'time'; at: string }
  | { on: 'cron'; cron: string; tz?: string | undefined; at?: string | undefined }
  | { on: 'run_pushed' | 'run_ended'; run: string }
  | { on: 'task_review' | 'task_merged' | 'task_verified' | 'task_done'; task: string; task_id?: string | undefined }
  | { on: 'inbox_answered'; item: string }
  | { on: 'job_finished'; job: string }
  | {
      on: 'deployed';
      pipeline?: string | undefined;
      pipeline_id?: string | undefined;
      project?: string | undefined;
      project_id?: string | null | undefined;
    }
  | {
      /**
       * The next completed run of a CI workflow (VM-1421: GitHub Actions), by its name or file name (VM-1710), on a
       * branch (any if absent); `ci_run` pins one run by the host's run id.
       */
      on: 'ci_finished';
      workflow: string;
      branch?: string | undefined;
      ci_run?: string | undefined;
      project?: string | undefined;
      project_id?: string | undefined;
    };

/** `CI workflow Nightly on develop` / `CI workflow Nightly` (any branch) / `… (run 123)`. */
function workflowText(w: {
  workflow: string;
  branch?: string | undefined;
  project?: string | undefined;
  ci_run?: string | undefined;
}): string {
  return (
    `CI workflow ${w.workflow}${w.branch ? ` on ${w.branch}` : ''}${w.project ? ` of ${w.project}` : ''}` +
    (w.ci_run ? ` (run ${w.ci_run})` : '')
  );
}

/** The condition in words: `VM-806 merged`, `at 2026-12-07 05:00 UTC`, `cron 0 9 * * *`. */
export function followUpWhenText(w: FollowUpWhenInput): string {
  switch (w.on) {
    case 'time':
      return `at ${timeText(w.at)}`;
    case 'cron':
      return `cron ${w.cron}${w.tz ? ` (${w.tz})` : ''}${w.at ? `, at ${timeText(w.at)}` : ''}`;
    case 'run_pushed':
      return `run ${w.run} pushed`;
    case 'run_ended':
      return `run ${w.run} ended`;
    case 'task_review':
      return `${w.task} in review`;
    case 'task_merged':
      return `${w.task} merged`;
    case 'task_verified':
      return `${w.task} verified`;
    case 'task_done':
      return `${w.task} done`;
    case 'inbox_answered':
      return `inbox item ${w.item} answered`;
    case 'job_finished':
      return `job ${w.job} finished`;
    case 'deployed': {
      const of = w.project ? ` of ${w.project}` : '';
      return w.pipeline ? `pipeline ${w.pipeline}${of} succeeded` : `a pipeline run${of} succeeded`;
    }
    case 'ci_finished':
      return `${workflowText(w)} finished`;
  }
}

/**
 * The condition as a sentence for `vibem chat follow-up ls` (VM-1413): `when VM-1385 is merged`,
 * `at 2026-12-10 03:00 UTC`, `after the next deploy of my-app`, `at the next match of cron 0 3 * * * (2026-12-10 03:00 UTC)`.
 */
export function followUpConditionText(w: FollowUpWhenInput): string {
  switch (w.on) {
    case 'time':
      return `at ${timeText(w.at)}`;
    case 'cron':
      return `at the next match of cron ${w.cron}${w.tz ? ` (${w.tz})` : ''}${w.at ? `, ${timeText(w.at)}` : ''}`;
    case 'run_pushed':
      return `when run ${w.run} pushes`;
    case 'run_ended':
      return `when run ${w.run} ends`;
    case 'task_review':
      return `when ${w.task} is in review`;
    case 'task_merged':
      return `when ${w.task} is merged`;
    case 'task_verified':
      return `when ${w.task} is verified`;
    case 'task_done':
      return `when ${w.task} is done`;
    case 'inbox_answered':
      return `when inbox item ${w.item} is answered`;
    case 'job_finished':
      return `when job ${w.job} finishes`;
    case 'deployed': {
      const of = w.project ? ` of ${w.project}` : w.project_id === null ? ' of the global pipelines' : '';
      return w.pipeline ? `after the next succeeded run of pipeline ${w.pipeline}${of}` : `after the next deploy${of}`;
    }
    case 'ci_finished':
      return `when ${workflowText(w)} finishes`;
  }
}

/** `2026-12-07 05:00 UTC`. */
function timeText(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

const DURATION = /^(\d{1,5})\s*(s|m|min|h|d)$/;
const UNIT_S: Record<string, number> = { s: 1, m: 60, min: 60, h: 3600, d: 86400 };

/**
 * `vibem chat follow-up --when` (VM-1002): `in:30m` · `at:<ISO time>` · `cron:<5 fields>[@<tz>]` · `pushed:<run>` ·
 * `ended:<run>` · `review:<KEY>` · `merged:<KEY>` · `verified:<KEY>` · `done:<KEY>` · `answered:<inbox id>` ·
 * `job:<id>` · `deployed[:<pipeline>][@<project>]` · `ci:<workflow>[@<branch>][#<project>][:<run id>]` (VM-1421,
 * VM-1710). Throws an Error
 * naming the accepted forms.
 */
export function parseFollowUpWhen(raw: string, now: number): FollowUpWhenInput {
  const text = raw.trim();
  // `deployed[:<pipeline>][@<project>]` (VM-1112): the project after the last @.
  if (/^deployed(?:[:@]|$)/i.test(text)) {
    const at = text.lastIndexOf('@');
    const project = at > 0 ? text.slice(at + 1).trim() : '';
    if (at > 0 && !project) throw new Error('--when deployed@: needs a project (deployed[:<pipeline>]@<project>)');
    const head = at > 0 ? text.slice(0, at) : text;
    const pipeline = head.includes(':') ? head.slice(head.indexOf(':') + 1).trim() : '';
    return { on: 'deployed', ...(pipeline ? { pipeline } : {}), ...(project ? { project } : {}) };
  }
  // `ci:<workflow>[@<branch>][#<project>][:<run id>]` (VM-1421): a workflow name may hold spaces and colons; a trailing
  // `:<digits>` pins one run (VM-1710).
  if (/^ci(?::|$)/i.test(text)) {
    let rest = text.slice(3).trim();
    let ciRun = '';
    const pin = /:\s*(\d{1,20})$/.exec(rest);
    if (pin) {
      ciRun = pin[1]!;
      rest = rest.slice(0, pin.index).trim();
    }
    let project = '';
    const hash = rest.lastIndexOf('#');
    if (hash >= 0) {
      project = rest.slice(hash + 1).trim();
      rest = rest.slice(0, hash).trim();
      if (!project) throw new Error('--when ci:…#: needs a project (ci:<workflow>[@<branch>]#<project>)');
    }
    let branch = '';
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      branch = rest.slice(at + 1).trim();
      rest = rest.slice(0, at).trim();
      if (!branch) throw new Error('--when ci:…@: needs a branch (ci:<workflow>@<branch>)');
    }
    if (!rest)
      throw new Error(
        '--when ci: needs a workflow name (ci:<workflow>[@<branch>][#<project>][:<run id>], e.g. ci:Nightly@develop)',
      );
    return {
      on: 'ci_finished',
      workflow: rest,
      ...(branch ? { branch } : {}),
      ...(project ? { project } : {}),
      ...(ciRun ? { ci_run: ciRun } : {}),
    };
  }
  const i = text.indexOf(':');
  const head = (i < 0 ? text : text.slice(0, i)).toLowerCase();
  const rest = i < 0 ? '' : text.slice(i + 1).trim();
  const need = (what: string): string => {
    if (!rest) throw new Error(`--when ${head}: needs ${what} (${head}:<${what}>)`);
    return rest;
  };
  switch (head) {
    case 'in': {
      const m = DURATION.exec(need('duration').toLowerCase());
      if (!m) throw new Error(`--when in:${rest}: a duration like 45m, 2h or 1d`);
      return { on: 'time', at: new Date(now + Number(m[1]) * UNIT_S[m[2]!]! * 1000).toISOString() };
    }
    case 'at': {
      const t = Date.parse(need('time'));
      if (Number.isNaN(t)) throw new Error(`--when at:${rest}: an ISO time like 2026-12-07T09:00Z`);
      return { on: 'time', at: new Date(t).toISOString() };
    }
    case 'cron': {
      const at = need('expression').lastIndexOf('@');
      return at > 0
        ? { on: 'cron', cron: rest.slice(0, at).trim(), tz: rest.slice(at + 1).trim() }
        : { on: 'cron', cron: rest };
    }
    case 'pushed':
      return { on: 'run_pushed', run: need('run id') };
    case 'ended':
      return { on: 'run_ended', run: need('run id') };
    case 'review':
    case 'merged':
    case 'verified':
    case 'done':
      return { on: `task_${head}`, task: need('task') };
    case 'answered':
      return { on: 'inbox_answered', item: need('inbox id') };
    case 'job':
      return { on: 'job_finished', job: need('job id') };
    default:
      throw new Error(
        `--when ${text}: one of in:<45m|2h|1d>, at:<ISO time>, cron:<expr>[@<tz>], pushed:<run>, ended:<run>, ` +
          'review:<KEY>, merged:<KEY>, verified:<KEY>, done:<KEY>, answered:<inbox id>, job:<id>, ' +
          'deployed[:<pipeline>][@<project>], ci:<workflow>[@<branch>][#<project>][:<run id>]',
      );
  }
}
