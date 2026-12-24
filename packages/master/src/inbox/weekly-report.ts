/**
 * The weekly report per project (task VM-1778, owner request 2026-12-13): once a week every active project gets one
 * inbox item of type `report` in plain language — what got done by milestone (with the screenshots of UI changes),
 * what is next, what is stuck and why, spend against the week before and the decisions taken. Built by code from stored
 * state (tasks, milestones, artifacts, usage, memory, the inbox), no provider usage, so it works while limits or the
 * controller are down.
 *
 * - When: `notifications.weekly_report` `day` at `time` (owner timezone). Inside the quiet hours it waits until they
 *   end, on the next day when they end after midnight (VM-2395); a master that was down at that minute catches up later
 *   the same day. One item per project and report day (`dedup_key` `report:<project id>:<YYYY-MM-DD>`, the day that was
 *   set). The period is the 7 days before the report.
 * - Who: projects that are active (status `active`, not internal, not in the trash, not dormant) and whose effective
 *   config (global + project layer) has the report on. A project with nothing to say (nothing done, decided, spent or
 *   stuck) gets none.
 * - Life: low urgency, option `read` (the default); it resolves itself after 7 days, and the project's next report
 *   resolves the previous unread one. A push goes to the channels of the `digest` route (`announce`).
 */
import {
  DEFAULT_CONFIG,
  isQuietTime,
  localDayOfWeek,
  localMinuteOfDay,
  ownerTimeZone,
  parseTimeRange,
  parseUiShot,
  resolveConfig,
  WEEKDAYS,
  type Artifact,
  type Config,
  type ConfigOverrides,
  type InboxItem,
  type JsonObject,
  type Milestone,
  type Project,
  type Task,
  type Weekday,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { localDay } from './morning-digest.js';

export const REPORT_OPTION = 'read';
/** A report resolves itself after this long. */
export const REPORT_TTL_MS = 7 * 24 * 60 * 60_000;
/** The period of a report: the week before it. */
export const REPORT_WEEK_MS = 7 * 24 * 60 * 60_000;
/** The calendar day before a `YYYY-MM-DD` day. */
const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
export const reportKey = (projectId: string, day: string) => `report:${projectId}:${day}`;
/** Lines listed per list before "… and N more" (short enough for a phone). */
const LIST_MAX = 6;
/** Screenshots per report. */
const SHOTS_MAX = 8;
/** Open item types that wait for the owner (as in the morning digest). */
const WAITING_TYPES = new Set(['question', 'decision', 'approval', 'blocked', 'owner_task', 'proposal']);

type Repos = Pick<
  Repositories,
  'inbox' | 'tasks' | 'projects' | 'events' | 'usage' | 'config' | 'milestones' | 'memory' | 'artifacts'
>;

export interface WeeklyReportDeps {
  repos: Repos;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
  /** Announces a new report (the push service). Never throws. */
  announce?: (item: InboxItem) => unknown;
  /**
   * Sends a message to the project controller (task VM-1939, `notifications.weekly_report.summary: controller`): the
   * controller's delivery, skipped (not held) while its account is limited. Errors are swallowed.
   */
  tellController?: (project: Project, text: string, item: InboxItem) => Promise<unknown> | unknown;
}

export interface ReportLine {
  text: string;
  url: string | null;
}

export interface ReportMilestone {
  /** Null = tasks without a milestone. */
  key: string | null;
  title: string;
  /** Finished in the period. */
  finished: boolean;
  /** Progress now (done of all but cancelled). */
  done_total: number;
  total: number;
  tasks: ReportLine[];
}

export interface ReportStuck extends ReportLine {
  why: string;
}

/** Everything a project's report says (pure data; `renderWeeklyReport` turns it into text). */
export interface ReportFacts {
  slug: string;
  name: string;
  since: string;
  until: string;
  done: ReportMilestone[];
  shots: ReportLine[];
  next: ReportLine[];
  /** The next open milestone with its progress, e.g. `M33 Phone polish: 12 of 20 done`. */
  next_milestone: ReportLine | null;
  stuck: ReportStuck[];
  /** Open inbox items of the project waiting for the owner. */
  waiting: number;
  spend: { week: number; previous: number; unpriced: boolean; tokens: number; previous_tokens: number };
  decisions: ReportLine[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s: string, n = 100) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const linkText = (s: string, n = 100) => clip(s, n).replace(/[[\]]/g, '');
const md = (l: ReportLine) => (l.url ? `[${linkText(l.text)}](${l.url})` : clip(l.text));
const usd = (n: number) => `$${n < 100 ? n.toFixed(2) : n.toFixed(0)}`;

function list(lines: readonly string[], more = (n: number) => `- … and ${n} more`): string[] {
  const out = lines.slice(0, LIST_MAX);
  if (lines.length > LIST_MAX) out.push(more(lines.length - LIST_MAX));
  return out;
}

function doneCount(f: ReportFacts): number {
  return f.done.reduce((n, m) => n + m.tasks.length, 0);
}

/** Whether the report has anything to say (what is next alone is not news). */
export function reportHasNews(f: ReportFacts): boolean {
  return (
    doneCount(f) > 0 ||
    f.done.some((m) => m.finished) ||
    f.stuck.length > 0 ||
    f.decisions.length > 0 ||
    f.spend.week > 0 ||
    f.spend.tokens > 0
  );
}

/** The spend line: this week against the week before, with the change in percent. */
export function spendLine(s: ReportFacts['spend']): string {
  if (s.week === 0 && s.previous === 0) {
    if (s.tokens === 0 && s.previous_tokens === 0) return 'No provider usage this week or the week before.';
    return `${tokens(s.tokens)} tokens (the week before: ${tokens(s.previous_tokens)}); no known price.`;
  }
  const change =
    s.previous > 0
      ? ` (${s.week >= s.previous ? '+' : '−'}${Math.round((Math.abs(s.week - s.previous) / s.previous) * 100)} %)`
      : '';
  return `${usd(s.week)} this week, ${usd(s.previous)} the week before${change}.${
    s.unpriced ? ' Some usage has no known price.' : ''
  }`;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** Title and markdown body of a report (pure), null when it has nothing to say. */
export function renderWeeklyReport(
  f: ReportFacts,
  periodLabel: string,
): { title: string; context: string; summary: string } | null {
  if (!reportHasNews(f)) return null;
  const done = doneCount(f);
  const head = [
    done ? `${plural(done, 'task')} done` : 'nothing done',
    f.stuck.length ? `${f.stuck.length} stuck` : null,
    f.spend.week > 0 ? usd(f.spend.week) : null,
  ].filter(Boolean);
  const title = `Weekly report: ${clip(f.name, 60)} — ${head.join(' · ')}`.slice(0, 200);
  const lines: string[] = [`${periodLabel}. Built from tasks, usage and memory; nothing to answer.`];

  lines.push('', '### Done');
  if (!done && !f.done.some((m) => m.finished)) lines.push('', 'No task was finished this week.');
  for (const m of f.done) {
    const label = m.key ? `${m.key} ${m.title}` : m.title;
    const state = m.key ? (m.finished ? ' — finished ✓' : ` — ${m.done_total} of ${m.total} done`) : '';
    lines.push('', `**${linkText(label, 80)}** (${m.tasks.length})${state}`, ...list(m.tasks.map((t) => `- ${md(t)}`)));
  }

  lines.push('', '### Next');
  if (f.next_milestone) lines.push('', `Milestone: ${md(f.next_milestone)}`);
  if (f.next.length) lines.push('', ...list(f.next.map((t) => `- ${md(t)}`)));
  else lines.push('', 'No task is ready or in progress.');

  lines.push('', '### Stuck');
  if (f.stuck.length) lines.push('', ...list(f.stuck.map((t) => `- ${md(t)}: ${clip(t.why, 140)}`)));
  else lines.push('', 'Nothing is stuck.');
  if (f.waiting) {
    lines.push(
      '',
      `${plural(f.waiting, 'item')} ${f.waiting === 1 ? 'waits' : 'wait'} for you · [Inbox](/inbox?project=${encodeURIComponent(f.slug)})`,
    );
  }

  lines.push('', '### Spend', '', `${spendLine(f.spend)} · [Usage](/usage)`);

  lines.push('', '### Decisions');
  if (f.decisions.length) lines.push('', ...list(f.decisions.map((d) => `- ${md(d)}`)));
  else lines.push('', 'No new decisions.');

  // Links the UI turns into thumbnails (`ReportBody`); channels without the UI get the links.
  if (f.shots.length) lines.push('', '### Screenshots', '', ...f.shots.map((s) => `- ${md(s)}`));

  return { title, context: lines.join('\n').slice(0, 65_536), summary: head.join(', ') };
}

/**
 * The message to the project controller with a new report (task VM-1939): the report itself (so the controller chat
 * shows it) and the ask to add two or three plain sentences to the item.
 */
export function summaryRequest(item: Pick<InboxItem, 'id' | 'title' | 'context'>): string {
  return [
    `The weekly report of this project is in the owner's inbox (item ${item.id}): "${item.title}".`,
    '',
    'Add a short summary for the owner to it: two or three plain sentences — what moved, what needs the owner, what ' +
      'comes next — without repeating the lists or the numbers. Post it with ' +
      `\`vibem inbox say ${item.id} "<summary>"\` and change nothing else. The report:`,
    '',
    item.context
      .split('\n')
      .filter((l) => !/^- \[[^\]]*\]\(\/api\/v1\/artifacts\//.test(l) && l !== '### Screenshots')
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  ]
    .join('\n')
    .slice(0, 16_000);
}

/** Whether a project gets reports at all (active, not internal, not trashed, awake). */
export function reportable(p: Project): boolean {
  return p.status === 'active' && !p.internal && p.deleted_at === null && p.dormant_since === null;
}

/** `mon` … `sun` of `ts` in `timeZone`. */
export function localWeekday(ts: number, timeZone: string): Weekday {
  // localDayOfWeek: 0 = Sunday; WEEKDAYS starts on Monday.
  return WEEKDAYS[(localDayOfWeek(ts, timeZone) + 6) % 7]!;
}

/**
 * The minute of the day a report set to `time` is due, and whether that is on the day after the set one (VM-2395): the
 * quiet hours began on the set day before `time` and end after midnight.
 */
export function reportDue(time: string, quietHours: string | null): { minute: number; nextDay: boolean } {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const minute = h * 60 + m;
  try {
    const quiet = quietHours ? parseTimeRange(quietHours) : null;
    if (quiet && quiet.start > quiet.end && minute >= quiet.start) return { minute: quiet.end, nextDay: true };
  } catch {
    // an invalid range never silences anything
  }
  return { minute, nextDay: false };
}

/** `Mon 7 Dec` in the owner's timezone. */
function dayLabel(ts: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(
    new Date(ts),
  );
}

export class WeeklyReport {
  constructor(private readonly deps: WeeklyReportDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get repos(): Repos {
    return this.deps.repos;
  }

  private globalLayer(): ConfigOverrides | undefined {
    return this.repos.config.get()?.data as ConfigOverrides | undefined;
  }

  private settings(project?: Project): Config {
    try {
      const global = this.globalLayer();
      return resolveConfig({
        ...(global ? { global } : {}),
        ...(project ? { project: project.config_overrides as ConfigOverrides } : {}),
      }).config;
    } catch {
      // A broken project layer falls back to the global one.
      if (project) return this.settings();
      return DEFAULT_CONFIG;
    }
  }

  /** What a project's report of `[since, until)` says. */
  collect(project: Project, since: string, until: string): ReportFacts {
    const { repos } = this;
    const slug = encodeURIComponent(project.slug);
    const board = (key: string) => `/projects/${slug}/board?task=${encodeURIComponent(key)}`;
    const inPeriod = (ts: string | null | undefined) => ts != null && ts >= since && ts < until;
    const tasks = repos.tasks.list(project.id);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const milestones = repos.milestones.list(project.id).sort((a, b) => a.order - b.order);
    const progress = (m: Milestone) => {
      const own = tasks.filter((t) => t.milestone_id === m.id && t.status !== 'cancelled');
      return { done: own.filter((t) => t.status === 'done').length, total: own.length };
    };

    // Done by milestone, milestones in their order, tasks without one last.
    const finished = new Set(
      repos.events
        .list({ types: ['milestone.done'], since, until, order: 'asc', limit: 500 })
        .filter((e) => e.project_id === project.id)
        .map((e) => (e.data as { milestone?: { id?: string } }).milestone?.id ?? (e.data as { id?: string }).id)
        .filter((id): id is string => !!id),
    );
    const doneTasks = tasks
      .filter((t) => t.status === 'done' && t.type !== 'merge' && inPeriod(t.done_at))
      .sort((a, b) => a.priority - b.priority || (a.done_at ?? '').localeCompare(b.done_at ?? ''));
    const done: ReportMilestone[] = [];
    for (const m of milestones) {
      const own = doneTasks.filter((t) => t.milestone_id === m.id);
      const isFinished = finished.has(m.id) || (m.status === 'done' && own.length > 0);
      if (!own.length && !isFinished) continue;
      const p = progress(m);
      done.push({
        key: m.key,
        title: m.title,
        finished: isFinished,
        done_total: p.done,
        total: p.total,
        tasks: own.map((t) => ({ text: `${t.key} ${t.title}`, url: board(t.key) })),
      });
    }
    const known = new Set(milestones.map((m) => m.id));
    const loose = doneTasks.filter((t) => !t.milestone_id || !known.has(t.milestone_id));
    if (loose.length) {
      done.push({
        key: null,
        title: 'Other tasks',
        finished: false,
        done_total: 0,
        total: 0,
        tasks: loose.map((t) => ({ text: `${t.key} ${t.title}`, url: board(t.key) })),
      });
    }

    // Screenshots of the UI changes of the done tasks (task VM-1777's `ui-<phase>-<width>-<screen>` names): one per
    // task and screen, the test run's or the dev run's after shot, desktop first.
    const doneIds = new Map(doneTasks.map((t) => [t.id, t]));
    const best = new Map<string, { a: Artifact; task: Task; rank: number }>();
    for (const a of repos.artifacts.list({ project_id: project.id })) {
      const shot = parseUiShot(a.name);
      if (!shot || shot.phase === 'before') continue;
      for (const id of a.task_ids) {
        const task = doneIds.get(id);
        if (!task) continue;
        const key = `${task.id}\u0000${shot.screen}`;
        // Lower is better: the test run's shot, then the dev run's; desktop before phone.
        const rank = (shot.phase === 'test' ? 0 : 2) + (shot.width >= 768 ? 0 : 1);
        const had = best.get(key);
        if (!had || rank < had.rank || (rank === had.rank && a.created_at > had.a.created_at))
          best.set(key, { a, task, rank });
      }
    }
    const shots = [...best.values()]
      .sort((x, y) => x.task.key.localeCompare(y.task.key, undefined, { numeric: true }))
      .slice(0, SHOTS_MAX)
      .map(({ a, task }) => ({
        text: `${task.key} · ${parseUiShot(a.name)?.screen ?? a.name}`,
        url: `/api/v1/artifacts/${encodeURIComponent(a.id)}/content`,
      }));

    // Next: what runs now, then what is ready, by priority.
    const rank: Partial<Record<Task['status'], number>> = { in_progress: 0, review: 1, ready: 2 };
    const next = tasks
      .filter((t) => rank[t.status] !== undefined && t.type !== 'merge')
      .sort(
        (a, b) =>
          rank[a.status]! - rank[b.status]! || a.priority - b.priority || a.created_at.localeCompare(b.created_at),
      )
      .map((t) => ({
        text: `${t.key} ${t.title}${t.status === 'in_progress' ? ' (in progress)' : t.status === 'review' ? ' (in review)' : ''}`,
        url: board(t.key),
      }));
    const openMilestone = milestones.find((m) => m.status !== 'done');
    let nextMilestone: ReportLine | null = null;
    if (openMilestone) {
      const p = progress(openMilestone);
      nextMilestone = {
        text: `${openMilestone.key} ${openMilestone.title}: ${p.done} of ${p.total} done`,
        url: `/projects/${slug}/board?view=milestones`,
      };
    }

    // Stuck and why: blocked tasks (the open blocked item or question on them, else their handoff), waiting tasks and
    // tasks their run profile holds back.
    const items = repos.inbox.list({ project_id: project.id, status: 'open' });
    const askedAbout = (t: Task) =>
      items.find((i) => i.task_ids.includes(t.id) && (i.type === 'blocked' || i.type === 'question'))?.title;
    const firstLine = (s: string | null) =>
      s
        ?.split('\n')
        .find((l) => l.trim())
        ?.trim() ?? null;
    const stuck: ReportStuck[] = [];
    for (const t of tasks) {
      const line = { text: `${t.key} ${t.title}`, url: board(t.key) };
      if (t.status === 'blocked') {
        stuck.push({ ...line, why: askedAbout(t) ?? firstLine(t.handoff) ?? 'blocked, no reason recorded' });
      } else if (t.status === 'waiting') {
        const on = t.waiting_on ? (byId.get(t.waiting_on)?.key ?? t.waiting_on) : null;
        stuck.push({ ...line, why: on ? `waits on ${on}` : 'waiting, nothing recorded what for' });
      } else if (t.run_wait && (t.status === 'ready' || t.status === 'in_progress')) {
        stuck.push({ ...line, why: t.run_wait.reason });
      }
    }
    const waiting = items.filter((i) => WAITING_TYPES.has(i.type)).length;

    // Spend: this week and the week before.
    const prevSince = new Date(Date.parse(since) - REPORT_WEEK_MS).toISOString();
    const sum = (from: string, to: string) => {
      let cost = 0;
      let tok = 0;
      let unpriced = false;
      for (const row of repos.usage.series({ since: from, until: to, by: 'day', project_id: project.id })) {
        cost += row.cost_usd;
        tok += row.input + row.output;
        if (row.unpriced > 0) unpriced = true;
      }
      return { cost: Math.round(cost * 100) / 100, tok, unpriced };
    };
    const week = sum(since, until);
    const previous = sum(prevSince, since);

    const decisions = repos.memory
      .list(project.id, { kind: 'decision' })
      .filter((m) => inPeriod(m.created_at))
      .reverse()
      .map((m) => ({ text: m.title, url: `/projects/${slug}/memory?entry=${encodeURIComponent(m.id)}` }));

    return {
      slug: project.slug,
      name: project.name,
      since,
      until,
      done,
      shots,
      next,
      next_milestone: nextMilestone,
      stuck,
      waiting,
      spend: {
        week: week.cost,
        previous: previous.cost,
        unpriced: week.unpriced,
        tokens: week.tok,
        previous_tokens: previous.tok,
      },
      decisions,
    };
  }

  /** Every minute: creates the reports that are due (see the module comment). Returns the new items. Never throws. */
  tick(): InboxItem[] {
    try {
      return this.maybeCreate();
    } catch {
      return [];
    }
  }

  /** Report days already handled per project (a project with nothing to say must not be re-checked all day). */
  private handled = new Set<string>();

  private maybeCreate(): InboxItem[] {
    const global = this.settings();
    const now = this.now();
    const tz = ownerTimeZone(global.schedule.timezone);
    try {
      if (isQuietTime(now, global.schedule.quiet_hours, tz)) return [];
    } catch {
      // an invalid range never silences anything
    }
    // Day and time are owner settings (the global layer); a project layer may turn the report off for its project.
    const { day: weekday, time } = global.notifications.weekly_report;
    const due = reportDue(time, global.schedule.quiet_hours);
    const today = WEEKDAYS.indexOf(localWeekday(now, tz));
    if (WEEKDAYS[(today + (due.nextDay ? 6 : 0)) % 7] !== weekday) return [];
    if (localMinuteOfDay(now, tz) < due.minute) return [];
    // The key keeps the day that was set, so a changed time or quiet hours give no second report.
    const day = due.nextDay ? dayBefore(localDay(now, tz)) : localDay(now, tz);
    const created: InboxItem[] = [];
    for (const p of this.repos.projects.list()) {
      if (!reportable(p)) continue;
      const key = reportKey(p.id, day);
      if (this.handled.has(key)) continue;
      if (!this.settings(p).notifications.weekly_report.enabled) continue;
      if (this.reports(p.id).some((r) => r.dedup_key === key)) {
        this.handled.add(key);
        continue;
      }
      const item = this.create(p, day);
      if (item) created.push(item);
    }
    return created;
  }

  /** A project's reports, newest first. */
  private reports(projectId: string, status?: 'open'): InboxItem[] {
    return this.repos.inbox
      .list({ project_id: projectId, type: 'report', ...(status ? { status } : {}) })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  /** Builds and stores a project's report of the week before now; null when it has nothing to say. */
  create(project: Project, day: string): InboxItem | null {
    const tz = ownerTimeZone(this.settings().schedule.timezone);
    const now = this.now();
    const sinceMs = now - REPORT_WEEK_MS;
    const facts = this.collect(project, new Date(sinceMs).toISOString(), new Date(now).toISOString());
    const text = renderWeeklyReport(facts, `${dayLabel(sinceMs, tz)} – ${dayLabel(now, tz)}`);
    this.handled.add(reportKey(project.id, day));
    if (!text) return null;
    // The project's new report replaces its previous unread one.
    for (const old of this.reports(project.id, 'open')) this.resolve(old, 'A newer report replaced it.');
    const item = this.repos.inbox.create({
      project_id: project.id,
      type: 'report',
      title: text.title,
      context: text.context,
      options: [{ key: REPORT_OPTION, label: 'Read' }],
      default_option: REPORT_OPTION,
      urgency: 'low',
      dedup_key: reportKey(project.id, day),
      auto_resolve_at: new Date(now + REPORT_TTL_MS).toISOString(),
      created_by: 'system',
    });
    this.deps.events?.publish({
      type: 'inbox.created',
      actor: 'system',
      project_id: project.id,
      summary: item.title,
      data: item as never,
    });
    try {
      this.deps.announce?.(item);
    } catch {
      // the item stands without its push
    }
    if (this.deps.tellController && this.settings(project).notifications.weekly_report.summary === 'controller') {
      try {
        void Promise.resolve(this.deps.tellController(project, summaryRequest(item), item)).catch(() => undefined);
      } catch {
        // the report stands without its summary
      }
    }
    return item;
  }

  private resolve(item: InboxItem, note: string): void {
    const at = new Date(this.now()).toISOString();
    const updated =
      this.repos.inbox.update(item.id, {
        status: 'resolved',
        answer: { option: REPORT_OPTION, text: null, by: 'auto', at },
        thread: [...item.thread, { by: 'auto', text: note, at }],
      }) ?? item;
    this.deps.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      project_id: item.project_id,
      summary: `${item.title} (${note.toLowerCase().replace(/\.$/, '')})`.slice(0, 500),
      data: updated as unknown as JsonObject,
    });
  }
}
