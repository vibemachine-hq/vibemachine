// Run commands (API.md "Runs"). Task 39: `vibem run log` prints a run's transcript; task 183: `vibem run top`;
// task 267: `vibem run start|ls|show|stop`.
import type {
  ControllerChat,
  ControllerChatList,
  MessageAttachment,
  PauseState,
  Run,
  RunAgentActivity,
  RunControlAction,
  RunLog,
  RunMonitor,
  RunPushResult,
  RunTranscript,
} from '@vibem/shared';
import {
  callInput,
  chatRightsNote,
  CONTROLLER_REQUEST_ACTIONS,
  CONTROLLER_REQUEST_CAUSES,
  cutLine,
  firstErrorLine,
  parseTranscript,
  redactLoose,
  runLogEntryLines,
  runScanLines,
  runEnded,
  scanTotalsLines,
  scanTranscript,
  toolCallLine,
  toolErrorLine,
  type RunScan,
  type ToolCall,
} from '@vibem/shared/light';
import { readAttachments } from '../attachments.js';
import { attachmentUploader } from '../raw.js';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { controllerEventCommands } from './controller-events.js';
import { projectOpt, textArg } from './inbox.js';
import { clean, detail, line, oneLine } from '../output.js';
import { taskKeys } from './slugs.js';

const globalControllerOpt = { type: 'boolean', description: 'the global controller' } as const;
/** VM-2117: one of the global controller's chats (implies --global). */
const chatOpt = {
  type: 'string',
  value: '<chat>',
  description: "the global controller's chat: its id, main, or its title (implies --global; default the main chat)",
} as const;

/**
 * The `?chat=` of a global controller call (VM-2117): `--chat` as an id, `main`, or a chat's exact title (any case);
 * undefined without it (the main chat).
 */
export async function chatQuery(ctx: Context): Promise<{ chat: string } | undefined> {
  const want = ctx.str('chat')?.trim();
  return want ? chatOf(ctx, want) : undefined;
}

/** A chat named by its id, `main` or its exact title (any case) or the end of its id (6+ characters). */
async function chatOf(ctx: Context, name: string): Promise<{ chat: string }> {
  const want = name.trim();
  if (want === 'main') return { chat: want };
  const list = await ctx.call('getControllerChats', {});
  const hit =
    list.items.find((c) => c.id === want) ??
    list.items.find((c) => c.title.toLowerCase() === want.toLowerCase()) ??
    list.items.find((c) => c.id.toLowerCase().endsWith(want.toLowerCase()) && want.length >= 6);
  if (!hit) {
    throw new UsageError(
      `the global controller has no open chat ${want} (vibem controller chat ls lists them)`,
      ctx.command,
    );
  }
  return { chat: hit.id };
}

/** The global controller is meant: `--global`, or `--chat` (one of its chats, VM-2117). */
const globalOf = (ctx: Context) => ctx.flag('global') || Boolean(ctx.str('chat'));

/** A chat's state in the list (VM-2117): working (a turn runs), active, waiting (messages held), sleeping, starting, or no session. */
export function chatState(c: Pick<ControllerChat, 'status' | 'working' | 'waiting'>): string {
  if (c.working) return 'working';
  if (c.waiting && c.status !== 'running') return 'waiting';
  switch (c.status) {
    case 'running':
      return 'active';
    case 'idle':
      return 'sleeping';
    case 'queued':
    case 'starting':
      return 'starting';
    case null:
      return 'no session';
    default:
      return c.status;
  }
}

/** One row of `vibem controller chat ls`: id, main mark, state, last activity, title. */
export function chatLine(c: ControllerChat): string {
  return line(c.id, c.main ? 'main' : '-', chatState(c), c.last_activity_at ?? '-', c.title);
}

/** The global controller's chats by id (VM-2117), for labels; empty when the caller may not list them. */
async function chatTitles(ctx: Context): Promise<{ internal: string | null; titles: Map<string | null, string> }> {
  const titles = new Map<string | null, string>();
  const list: ControllerChatList | null = await ctx.call('getControllerChats', {}).catch(() => null);
  if (!Array.isArray(list?.items)) return { internal: null, titles };
  for (const c of list.items) titles.set(c.main ? null : c.id, c.title);
  const internal = await ctx
    .call('listProjects', { query: { limit: 200, internal: 'true' } as never })
    .then((p) => p.items.find((x) => x.internal)?.id ?? null)
    .catch(() => null);
  return { internal, titles };
}
/** Task VM-177: start although the node's allocatable resources are taken (owner; other placement rules still apply). */
const forceOpt = {
  type: 'boolean',
  description: "start anyway when the node's allocatable resources are taken (overcommit; owner only)",
} as const;
/** `--instructions <text>` of the compact commands (task VM-79). */
const instructionsOpt = {
  type: 'string',
  value: '<text>',
  description: 'what the summary should keep (sent as /compact <text>)',
} as const;

/** `--attach <file>` (repeatable) on the commands that send a message. */
export const attachOpt = {
  type: 'string',
  multiple: true,
  value: '<file>',
  description:
    'attach a file to the message (repeatable): images (png, jpeg, gif, webp) reach the agent as images, other files land in its workspace under attachments/',
} as const;

/**
 * The message of a command: its text (`-` = stdin, `@file`) plus the `--attach` files; text may be empty when files
 * are attached.
 */
export async function messageOf(
  ctx: Context,
  value: string | undefined,
): Promise<{ text: string; attachments?: MessageAttachment[] }> {
  const text = ((await textArg(ctx, value)) ?? '').trim();
  const files = ctx.strs('attach');
  if (!text && files.length === 0) throw new UsageError('empty message', ctx.command);
  const attachments = files.length ? await readAttachments(ctx.io, files, attachmentUploader(ctx)) : [];
  return { text, ...(attachments.length ? { attachments } : {}) };
}
const MODES = ['dev', 'test', 'merge'];
/**
 * `--mode research|design` (VM-1841): research and design are task types of dev runs (VM-1727), not run modes. The
 * refusal says what to type instead.
 */
export function sideModeHint(mode: string): string | null {
  if (mode !== 'research' && mode !== 'design') return null;
  return (
    `${mode} is a task type, not a run mode: ${mode} tasks run in dev runs, which follow the task type's rules ` +
    `(task_types.${mode}). Start one with \`vibem run start --task <KEY>\` (the task's type decides) or ` +
    '`--mode dev`.'
  );
}

const pad2 = (n: number) => String(n).padStart(2, '0');
/** Local `HH:MM` of an ISO time. */
const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
/** `in 17 min`, `in 1h05`, `due now`. */
function inText(iso: string, now: number): string {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  if (m <= 0) return 'due now';
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)}h${pad2(m % 60)}`;
}
const OPEN_BG = new Set(['started', 'running']);
const bgName = (b: RunAgentActivity['background'][number]) =>
  cut(oneLine(b.description ?? b.command ?? b.task_id ?? b.id), 60);

/**
 * The session's waiting state (task VM-241): `waiting · background: <task> · wakes at 23:05 (in 17 min) — <reason>`;
 * undefined while it works.
 */
export function waitingText(a: RunAgentActivity, now = Date.now()): string | undefined {
  const left = leftoverText(a, now);
  if (left) return left;
  if (!a.waiting) return undefined;
  const open = a.background.filter((b) => OPEN_BG.has(b.status));
  const parts = ['waiting'];
  if (open.length) parts.push(`background: ${open.map(bgName).join(', ')}`);
  if (a.wake) parts.push(`wakes at ${hhmm(a.wake.at)} (${inText(a.wake.at, now)})`);
  return `${parts.join(' · ')}${a.wake?.reason ? ` — ${oneLine(a.wake.reason)}` : ''}`;
}

/**
 * A finished session kept alive by what it left running (task VM-966): `finished, waiting for 2 leftover background
 * commands (kills at 18:05, in 4 min)`, then `finished; leftover background commands killed at 18:05`.
 */
export function leftoverText(a: RunAgentActivity, now = Date.now()): string | undefined {
  const l = a.leftover;
  if (!l) return undefined;
  const n = l.commands.length;
  const what = n ? `${n} leftover background command${n === 1 ? '' : 's'}` : 'the session to exit';
  const list = n ? `: ${l.commands.map((c) => cut(oneLine(c), 60)).join(', ')}` : '';
  if (l.killed_at) return `finished; leftover background commands killed at ${hhmm(l.killed_at)}${list}`;
  return `finished, waiting for ${what} (kills at ${hhmm(l.until)}, ${inText(l.until, now)})${list}`;
}

/** One line per background task (task VM-241): `[running 3m05s] Run the gate — scripts/gate.sh`, `[failed, exit 1] …`. */
export function backgroundLines(a: RunAgentActivity, now = Date.now()): string[] {
  return a.background.map((b) => {
    const open = OPEN_BG.has(b.status);
    const end = open ? now : Date.parse(b.ended_at ?? b.started_at);
    const secs = Math.max(0, Math.round((end - Date.parse(b.started_at)) / 1000));
    const state = open
      ? `${b.status} ${duration(secs)}`
      : `${b.status}${b.exit_code !== null ? `, exit ${b.exit_code}` : ''}, ${duration(secs)}`;
    const what = b.description ?? b.command ?? b.task_id ?? b.id;
    const cmd = b.description && b.command ? ` — ${cut(oneLine(b.command), 80)}` : '';
    return `[${state}] ${cut(oneLine(what), 80)}${cmd}`;
  });
}

/** `vibem run push` text (task VM-154): one line per repo. */
export function pushLines(r: RunPushResult): string[] {
  if (r.repos.length === 0) return [`run ${r.run_id}: no writable repos to push`];
  return r.repos.map((p) => {
    const sha = p.sha ? p.sha.slice(0, 12) : '';
    switch (p.status) {
      case 'pushed':
        return `${p.repo}: pushed ${p.branch} at ${sha} (${p.commits} commit${p.commits === 1 ? '' : 's'})`;
      case 'up_to_date':
        return `${p.repo}: ${p.branch} already pushed at ${sha}`;
      case 'nothing':
        return `${p.repo}: nothing to push (no commits on ${p.branch} yet)`;
      default:
        return `${p.repo}: error: ${oneLine(p.error ?? 'unknown error')}`;
    }
  });
}

/** `queued`, `running 3m05s`, `failed: reason`. */
export function runState(r: Run, now = Date.now()): string {
  const since = r.started_at ?? r.created_at;
  if (r.status === 'running' || r.status === 'starting') {
    const age = (at: string) => duration(Math.max(0, Math.round((now - Date.parse(at)) / 1000)));
    const paused = r.status === 'running' && r.control?.paused_at ? `, paused ${age(r.control.paused_at)}` : '';
    return `${r.status} ${age(since)}${paused}`;
  }
  return r.reason && r.status !== 'succeeded' ? `${r.status}: ${oneLine(r.reason, 80)}` : r.status;
}

/** Manual control of a live run (task 318): paused since, live limits, time limit; undefined when untouched. */
export function controlDetail(r: Run): string | undefined {
  const c = r.control;
  if (!c) return undefined;
  const parts = [
    c.paused_at ? `paused since ${c.paused_at}` : null,
    c.max_run_minutes !== null ? `time limit ${c.max_run_minutes} min` : null,
    c.cpus !== null ? `${c.cpus} CPUs` : null,
    c.memory_mb !== null ? `${c.memory_mb} MB` : null,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(', ') : undefined;
}

/** Runs `vibem run scan` reads by default. */
export const SCAN_DEFAULT_RUNS = 10;

type Item = RunTranscript['items'][number];
type Ev = { kind: string; [k: string]: unknown };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One normalised event as a readable line (text messages keep their line breaks). */
export function eventLine(seq: number, ev: Ev): string {
  const s = (k: string) => (typeof ev[k] === 'string' ? clean(ev[k]) : '');
  switch (ev.kind) {
    case 'session':
      return `#${seq} session ${s('sessionId')}`;
    case 'text':
      return `#${seq} ${s('text')}`;
    case 'tool':
      return `#${seq} → ${s('name')} ${cut(oneLine(JSON.stringify(ev.input ?? {})), 160)}`;
    case 'usage': {
      const u = (ev.usage ?? {}) as Record<string, number>;
      return `#${seq} usage ${s('model') || '(run model)'}: in ${u.input ?? 0}, out ${u.output ?? 0}, cache read ${u.cache_read ?? 0}, write ${u.cache_write ?? 0}`;
    }
    case 'limit':
      return `#${seq} limit (${s('reason') || 'usage'})${s('resetAt') ? `, resets ${s('resetAt')}` : ''}: ${oneLine(s('message'))}`;
    case 'result':
      return `#${seq} result ${ev.ok === true ? 'ok' : 'failed'}${s('summary') ? `: ${cut(oneLine(s('summary')), 200)}` : ''}`;
    case 'error':
      return `#${seq} error: ${oneLine(s('message'))}`;
    default:
      return `#${seq} ${ev.kind} ${cut(oneLine(JSON.stringify(ev)), 160)}`;
  }
}

/** `1h02m`, `3m05s`, `42s`. */
function duration(s: number): string {
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

/** `vibem run top` text: header, agent line, process table (background jobs marked), ports, child containers. */
/** `peak 3900 MB of 4096 MB (killed for memory)` for an ended run (task VM-441); undefined while it runs. */
export function memoryUsed(r: Pick<Run, 'ended_at' | 'resources' | 'resources_used'>): string | undefined {
  if (!r.ended_at) return undefined;
  const used = r.resources_used;
  const limit = used?.limit_mb ?? r.resources?.limits.memory_mb ?? null;
  const peak = used?.peak_memory_mb ?? null;
  if (peak === null && limit === null) return undefined;
  return (
    `peak ${peak === null ? '—' : `${Math.round(peak)} MB`}${limit === null ? '' : ` of ${limit} MB`}` +
    (used?.oom ? ' (killed for memory)' : '')
  );
}

/** `peak 912 of 1024 (limit hit: 3 refused)` for an ended run that measured its processes/threads (VM-758). */
export function pidsUsed(r: Pick<Run, 'ended_at' | 'resources' | 'resources_used'>): string | undefined {
  if (!r.ended_at) return undefined;
  const used = r.resources_used;
  if (!used || (used.pids_peak === undefined && used.pids_refused === undefined)) return undefined;
  const limit = used.pids_limit ?? r.resources?.limits.pids ?? null;
  const refused = used.pids_refused ?? 0;
  return (
    `peak ${used.pids_peak ?? '—'}${limit === null ? '' : ` of ${limit}`}` +
    (refused > 0 ? ` (limit hit: ${refused} refused — raise resources.limits.pids)` : '')
  );
}

export function monitorLines(m: RunMonitor, now = Date.now()): string[] {
  const c = m.container;
  const out = [
    `run ${m.run_id} on ${m.node_name}  ${m.status}` +
      (c
        ? `  container ${c.state}${c.memory_mb !== null ? `, ${c.memory_mb}${c.memory_limit_mb ? `/${c.memory_limit_mb}` : ''} MB` : ''}${c.memory_peak_mb !== undefined ? ` (peak ${c.memory_peak_mb} MB)` : ''}${c.pids !== null ? `, ${c.pids} pids` : ''}`
        : ''),
  ];
  const tool = m.agent.last_tool;
  out.push(
    `agent: ${tool ? `last tool ${tool.name} (${duration(Math.max(0, Math.round((now - Date.parse(tool.at)) / 1000)))} ago)` : 'no tool calls yet'}` +
      (m.agent.subagent_calls ? `, ${m.agent.subagent_calls} subagent calls` : ''),
  );
  // Waiting between turns and the session's background tasks (task VM-241).
  const wait = waitingText(m.agent, now);
  if (wait) out.push(wait);
  for (const b of backgroundLines(m.agent, now)) out.push(`background ${b}`);
  if (m.error) out.push(`error: ${m.error}`);
  if (m.processes.length) {
    out.push('PID     PPID    CPU%   RSS MB  TIME     CMD');
    for (const p of m.processes) {
      out.push(
        `${String(p.pid).padEnd(8)}${String(p.ppid).padEnd(8)}${String(p.cpu_pct).padEnd(7)}${String(p.rss_mb).padEnd(8)}${duration(p.elapsed_s).padEnd(9)}${p.background ? '[bg] ' : ''}${cut(oneLine(p.cmd), 120)}`,
      );
    }
  }
  const preview = new Map(m.previews.map((p) => [p.port, p.path]));
  for (const p of m.ports) {
    out.push(
      `port ${p.port} on ${p.address}${p.pid !== null ? ` (pid ${p.pid})` : ''}${preview.has(p.port) ? `  preview ${preview.get(p.port)}` : ''}`,
    );
  }
  for (const ch of m.children) out.push(`child ${ch.name}  ${ch.image}  ${ch.state}${ch.kind ? `  ${ch.kind}` : ''}`);
  return out;
}

/** `vibem run mode`: a project never tested counts from its first dev run — say so instead of a fake test time. */
function lastTest(at: string | null, everTested: boolean | undefined): string {
  if (!at) return 'never';
  // The time trigger counts from the oldest untested work, shown beside it (VM-771).
  if (everTested === false) return 'never';
  return at;
}

export const runCommands: Command[] = [
  {
    path: ['run', 'start'],
    summary: 'start a run now in the current project (mode: chosen like the scheduler, see `vibem run mode`)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' },
      mode: {
        type: 'string',
        value: '<dev|test|merge>',
        description: 'force this mode once (default: merge → due test → dev, SPEC §6.2)',
      },
      node: { type: 'string', value: '<node>', description: 'run on this node' },
      task: { type: 'string', value: '<KEY>', description: 'the task to work on' },
      lane: { type: 'string', value: '<lane>', description: 'a dev run of this open lane (key or id; vibem lane ls)' },
      force: forceOpt,
    },
    async run(ctx) {
      const mode = ctx.str('mode');
      if (mode !== undefined && !MODES.includes(mode)) {
        throw new UsageError(sideModeHint(mode) ?? '--mode must be dev, test or merge', ctx.command);
      }
      const r = await ctx.call('startRun', {
        params: { id: ctx.project() },
        body: {
          ...(mode ? { mode: mode as 'dev' | 'test' | 'merge' } : {}),
          ...(ctx.str('node') ? { node: ctx.str('node') } : {}),
          ...(ctx.str('task') ? { task: ctx.str('task') } : {}),
          ...(ctx.str('lane') ? { lane: ctx.str('lane') } : {}),
          ...(ctx.flag('force') ? { force: true } : {}),
        },
      });
      ctx.print(r, () => [line(r.id, r.mode, runState(r), `${r.provider} ${r.model}`), ...overcommitLines(r)]);
    },
  },
  {
    path: ['run', 'mode'],
    summary: 'the mode a run started now would get, and why (merge → cycle ready to test → dev with room)',
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' },
    },
    async run(ctx) {
      const r = await ctx.call('getNextMode', { params: { id: ctx.project() } });
      ctx.print(r, () => {
        const i = r.inputs;
        return [
          `${r.mode ?? 'none'}  ${r.reason}`,
          ...(i
            ? [
                `work: ${(['merge', 'dev', 'test'] as const).filter((m) => i[`${m}_work`]).join(', ') || 'none'}` +
                  `  cycle: ${i.cycle.in_progress} in progress + ${i.cycle.review} in review` +
                  `  last test: ${lastTest(i.last_test_at, i.ever_tested)}` +
                  `  oldest in review: ${i.cycle.oldest_review_at ?? 'none'} (max ${i.cycle.max_hours} h)`,
              ]
            : []),
          ...reviewQueueLines(r.review_queue),
          // The review tasks no test run takes now, and why (VM-2175).
          ...(i?.review_skipped?.length
            ? ['review tasks not tested now:', ...i.review_skipped.map((s) => `  ${s.reason}`)]
            : []),
          // workflow.mode direct (VM-1785): the phase that chose it.
          ...(r.phase
            ? [
                `phase: ${r.phase.current}` +
                  (r.phase.dev_since ? `  dev phase since ${r.phase.dev_since} (max ${r.phase.max_hours} h)` : ''),
              ]
            : []),
          ...pauseLines(r.pause),
        ];
      });
    },
  },
  {
    path: ['run', 'scheduler'],
    summary: 'whether the scheduler starts runs and why each project runs, starts next or waits',
    async run(ctx) {
      const r = await ctx.call('getSchedulerStatus', {});
      ctx.print(r, () => [
        `scheduler ${r.enabled ? 'on' : 'off'}  setting: ${r.setting}` +
          (r.locked_by ? `  locked by ${r.locked_by}` : '') +
          (r.reason ? `  — ${r.reason}` : ''),
        ...r.projects.flatMap((p) => [
          line(p.slug, p.state, p.reason),
          // The side slots (VM-224): research runs beside the work run.
          ...(p.side ?? []).map((s) => `  ${s.mode}: ${s.state} — ${s.reason}`),
          // Lanes and the main stream (VM-184): why each one runs, starts next or waits.
          ...(p.streams ?? []).map(
            (s) => `  ${s.stream === 'main' ? 'main stream' : `lane ${s.stream}`}: ${s.state} — ${s.reason}`,
          ),
          ...pauseLines(p.pause, true).map((l) => `  ${l}`),
        ]),
      ]);
    },
  },
  {
    path: ['run', 'ls'],
    summary: 'list runs, newest first (--project, --node, --status, --mode, --since)',
    list: true,
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only this project' },
      node: { type: 'string', value: '<node>', description: 'only this node' },
      status: {
        type: 'string',
        multiple: true,
        value: '<status,…>',
        description: 'queued, running, succeeded, failed, … (repeatable or a,b)',
      },
      mode: {
        type: 'string',
        multiple: true,
        value: '<mode,…>',
        description: 'dev, test, merge, controller, chat (a,b; older runs also research, design)',
      },
      since: { type: 'string', value: '<iso-time>', description: 'created at or after' },
    },
    async run(ctx) {
      const extra: Record<string, unknown> = ctx.anyOf('status', 'mode');
      for (const k of ['project', 'node', 'since']) {
        const v = ctx.str(k);
        if (v) extra[k] = v;
      }
      // Running runs show when they wait for a wake-up or background task (task VM-241; text output only).
      const waiting = new Map<string, string>();
      // The global controller's sessions name their chat (VM-2117; text output only): the chats are read once a page
      // holds a controller session.
      let chats: Awaited<ReturnType<typeof chatTitles>> | null = null;
      const modeOf = (r: Run) => {
        if (r.mode !== 'controller' || !chats || (!r.chat_id && r.project_id !== chats.internal)) return r.mode;
        const title = chats.titles.get(r.chat_id ?? null);
        const name = title ? cutLine(title, 40) : `chat ${r.chat_id ?? 'main'} (closed)`;
        return `controller · ${r.chat_id ? '' : 'main: '}${name}`;
      };
      await ctx.list(
        async (query) => {
          const page = await ctx.call('listRuns', { query: query as never });
          if (!ctx.json && !chats && page.items.some((r) => r.mode === 'controller')) chats = await chatTitles(ctx);
          if (!ctx.json) {
            await Promise.all(
              page.items
                .filter((r) => r.status === 'running')
                .slice(0, 20)
                .map((r) =>
                  ctx
                    .call('getRunActivity', { params: { id: r.id } })
                    .then((a) => {
                      const w = waitingText(a);
                      if (w) waiting.set(r.id, w);
                    })
                    .catch(() => undefined),
                ),
            );
          }
          return page;
        },
        (r) =>
          line(
            r.id,
            modeOf(r),
            waiting.has(r.id) ? `${runState(r)}, ${waiting.get(r.id)}` : runState(r),
            `${r.provider} ${r.model}`,
            r.task_ids.length === 1 ? '1 task' : `${r.task_ids.length} tasks`,
            r.created_at,
          ),
        extra,
      );
    },
  },
  {
    path: ['run', 'stats'],
    summary: 'runs grouped by stamps: --by model,cli_version,… with outcome counts and usage (filters as run ls)',
    options: {
      by: {
        type: 'string',
        value: '<fields>',
        description: 'comma-separated: model, provider, cli_version, prompt_hash, …',
      },
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only this project' },
      node: { type: 'string', value: '<node>', description: 'only this node' },
      status: { type: 'string', value: '<status>', description: 'only runs with this status' },
      mode: {
        type: 'string',
        value: '<mode>',
        description: 'dev, test, merge, controller, chat (older runs also research, design)',
      },
      since: { type: 'string', value: '<iso-time>', description: 'created at or after' },
    },
    async run(ctx) {
      const by = ctx.str('by');
      if (!by) throw new UsageError('--by <fields> is required (e.g. --by model or --by cli_version,prompt_hash)');
      const query: Record<string, string> = { group_by: by };
      for (const k of ['project', 'node', 'status', 'mode', 'since']) {
        const v = ctx.str(k);
        if (v) query[k] = v;
      }
      const s = await ctx.call('getRunStats', { query: query as never });
      ctx.print(s, () => [
        line(
          ...s.group_by,
          'runs',
          'ok',
          'failed',
          'other',
          'active',
          'sessions',
          'tokens out',
          'cost $',
          'peak MB p50/p95/max',
          'pids p95/max hit',
          'tasks/test run',
          'ended <1 min (limited)',
        ),
        ...s.groups.map((g) =>
          line(
            ...s.group_by.map((f) => g.key[f] ?? '-'),
            String(g.runs),
            String(g.succeeded),
            String(g.failed),
            String(g.other),
            String(g.active),
            String(g.sessions),
            String(g.output),
            g.cost_usd.toFixed(4),
            // Peak memory of the runs that measured it (task VM-442).
            g.peak_memory
              ? `${Math.round(g.peak_memory.p50_mb)}/${Math.round(g.peak_memory.p95_mb)}/${Math.round(g.peak_memory.max_mb)} (${g.peak_memory.runs})`
              : '-',
            // Peak processes/threads and runs that hit their pids limit (VM-758).
            g.peak_pids ? `${g.peak_pids.p95}/${g.peak_pids.max} ${g.peak_pids.limit_hit}` : '-',
            // Tasks verified or rejected per ended test run (task VM-511).
            g.test_tasks?.runs ? `${(g.test_tasks.tasks / g.test_tasks.runs).toFixed(1)} (${g.test_tasks.runs})` : '-',
            // Unattended runs that ended within a minute of their start, and how many of them limited (VM-1655).
            g.quick_ends ? `${g.quick_ends.runs} (${g.quick_ends.limited})` : '-',
          ),
        ),
        `${s.total} run${s.total === 1 ? '' : 's'}`,
      ]);
    },
  },
  {
    path: ['run', 'memory'],
    summary:
      "peak memory of a project's last runs per mode (p50/p95/max, controllers and chats too), each mode's measured default request/limit, and a suggestion to apply with vibem config set",
    options: {
      project: { type: 'string', short: 'p', value: '<slug>', description: 'the project (default $VIBEM_PROJECT)' },
      last: { type: 'string', value: '<n>', description: 'newest ended runs to look at (default 50, max 500)' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.project();
      const last = ctx.int('last', { min: 1, max: 500 });
      const m = await ctx.call('getProjectMemoryStats', {
        params: { id: project },
        ...(last ? { query: { last } as never } : {}),
      });
      const row = (
        label: string,
        p: { runs: number; p50_mb: number; p95_mb: number; max_mb: number; oom: number },
        def: string,
      ) =>
        line(
          label,
          String(p.runs),
          String(Math.round(p.p50_mb)),
          String(Math.round(p.p95_mb)),
          String(Math.round(p.max_mb)),
          p.oom ? `${p.oom} OOM` : '-',
          def,
        );
      // Per mode: the request/limit its runs get while the config leaves memory unset (task VM-974).
      const def = (x: (typeof m.modes)[number]) =>
        x.suggestion ? `${x.suggestion.request_mb}/${x.suggestion.limit_mb}` : '-';
      ctx.print(m, () => [
        line('mode', 'measured', 'p50 MB', 'p95 MB', 'max MB', 'oom', 'default req/limit MB'),
        ...m.modes.map((x) => row(x.mode, x, def(x))),
        ...(m.overall ? [row('all', m.overall, '')] : ['no run measured its peak memory yet']),
        ...(m.suggestion
          ? [
              `suggested: request ${m.suggestion.request_mb} MB (p50 × 1.25), limit ${m.suggestion.limit_mb} MB (p95 × 1.25)`,
              `apply: vibem config set resources.requests.memory_mb ${m.suggestion.request_mb} -p ${project}`,
              `       vibem config set resources.limits.memory_mb ${m.suggestion.limit_mb} -p ${project}`,
            ]
          : [`no suggestion: ${m.reason ?? 'too few measured runs'}`]),
        'per-mode defaults apply while resources.requests/limits.memory_mb are unset; a set value wins',
      ]);
    },
  },
  {
    path: ['run', 'show'],
    summary: 'show a run',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const r = await ctx.call('getRun', { params: { id: ctx.arg('id') as string } });
      // Readable names for text output (task 275); ids stay with --json or when an object is not visible.
      const name = <T>(id: string | null, get: (id: string) => Promise<T>, pick: (o: T) => string) =>
        id && !ctx.json
          ? get(id)
              .then(pick)
              .catch(() => id)
          : Promise.resolve(id);
      // The session's waiting state and background tasks (task VM-241), for live and idle runs.
      const activity =
        !ctx.json && ['starting', 'running', 'idle'].includes(r.status)
          ? await ctx.call('getRunActivity', { params: { id: r.id } }).catch(() => undefined)
          : undefined;
      const [project, node, account, tasks] = await Promise.all([
        name(
          r.project_id,
          (id) => ctx.call('getProject', { params: { id } }),
          (p) => p.slug,
        ),
        name(
          r.node_id,
          (id) => ctx.call('getNode', { params: { id } }),
          (n) => n.name,
        ),
        name(
          r.account_id,
          (id) => ctx.call('getAccount', { params: { id } }),
          (a) => a.name,
        ),
        taskKeys(ctx, r.task_ids),
      ]);
      const usage =
        r.usage.input || r.usage.output
          ? `in ${r.usage.input}, out ${r.usage.output}, cache read ${r.usage.cache_read}` +
            (r.usage.cost_usd ? `, $${r.usage.cost_usd.toFixed(4)}` : '')
          : undefined;
      ctx.print(r, () =>
        detail([
          ['run', `${r.id} (${r.mode})`],
          ['status', runState(r)],
          ['waiting', activity ? waitingText(activity) : undefined],
          ['background', activity?.background.length ? backgroundLines(activity) : undefined],
          ['project', project],
          ['node', node],
          ['account', account],
          // Why this account (VM-968): the strategy and the candidates' scores.
          ['account choice', r.stamps.account_reason ?? undefined],
          ['provider', `${r.provider} ${r.model} (effort ${r.effort})`],
          ['as root', r.as_root ? 'yes' : undefined],
          // Parallel test sessions (VM-657): `gate` runs the pass's full quality gate, `tasks` targeted checks.
          [
            'test role',
            r.test_role === 'gate'
              ? 'gate (runs the full quality gate)'
              : r.test_role === 'tasks'
                ? 'tasks (targeted checks)'
                : undefined,
          ],
          ['control', controlDetail(r)],
          ['tasks', tasks],
          ['created', r.created_at],
          ['started', r.started_at],
          ['ended', r.ended_at],
          ['branches', Object.entries(r.branches).map(([repo, b]) => `${repo}: ${String(b)}`)],
          ['commits', r.commits.length || undefined],
          ['usage', usage],
          // Peak memory against the limit (task VM-441); `—` when the node did not measure it.
          ['memory', memoryUsed(r)],
          ['pids', pidsUsed(r)],
          ['session', r.session_ref],
          // Version stamps (SPEC §17.7, task 156).
          [
            'image',
            r.stamps.image
              ? `${r.stamps.image}${r.image_digest ? ` (${shortDigest(r.image_digest)})` : ''}`
              : undefined,
          ],
          ['cli', r.stamps.cli_version ? `${r.stamps.cli_version} (${r.stamps.cli_source ?? '?'})` : undefined],
          [
            'vibem',
            r.stamps.vibem_version
              ? `master ${r.stamps.vibem_version}, node ${r.stamps.node_version ?? '?'}`
              : undefined,
          ],
          // The run's `vibem` (task 302): the node's bundle (hash) or the image's own CLI (null).
          [
            'vibem cli',
            r.stamps.vibem_cli === undefined
              ? undefined
              : r.stamps.vibem_cli
                ? `node bundle ${r.stamps.vibem_cli.slice(0, 8)}`
                : 'image',
          ],
          ['prompt', r.stamps.prompt_hash],
          ['config', r.stamps.config_hash],
          ['mcp', r.stamps.mcp.map((m) => `${m.name}@${m.version ?? `r${m.revision}`}`)],
          // Skills delivered to the session (`name@version`, task 145/416).
          ['skills', r.stamps.skills ?? []],
          // The node's automatic mounts and env names (task VM-135) and what its settings capped (task VM-134).
          [
            'node mounts',
            (r.stamps.node_mounts ?? []).map(
              (m) => `${m.source} → ${m.target} (${m.mode}${m.skipped ? `, skipped: ${m.skipped}` : ''})`,
            ),
          ],
          ['node env', r.stamps.node_env ?? []],
          ['node caps', r.stamps.node_caps ?? []],
          // What the host runtime could not enforce (VM-2167: macOS host runs).
          ['not enforced', r.stamps.isolation_gaps ?? []],
          // Fixed at dispatch (task VM-900): the role and the overrides it had then; details with permissions show.
          [
            'permissions',
            r.stamps.permissions
              ? `${r.stamps.permissions.role}, fixed ${r.stamps.permissions.at}` +
                `${permissionOverrides(r.stamps.permissions)} (vibem permissions show --run ${r.id})`
              : undefined,
          ],
        ]).concat(
          // A worker run's summary lives on the run (VM-1925): printed in full after the details.
          r.summary?.trim()
            ? [
                '',
                'summary:',
                ...r.summary
                  .trim()
                  .split('\n')
                  .map((l) => `  ${l}`),
              ]
            : [],
        ),
      );
    },
  },
  {
    path: ['run', 'stop'],
    summary:
      'stop a run (queued: at once; running: interrupt + grace period, --kill: at once; --finish: after its current task)',
    args: [{ name: 'id', required: true }],
    options: {
      kill: { type: 'boolean', description: 'kill the session at once (no time to commit or hand off)' },
      finish: {
        type: 'boolean',
        description:
          'Finish and stop: the run finishes its current task (tests, commit, review or handoff), takes no ' +
          'new one and ends; a soft stop after modes.<mode>.finish_timeout_minutes (30)',
      },
      'cancel-finish': { type: 'boolean', description: 'lift a pending --finish: the run carries on' },
    },
    write: 'unversioned',
    async run(ctx) {
      const picked = ['kill', 'finish', 'cancel-finish'].filter((f) => ctx.flag(f));
      if (picked.length > 1) {
        throw new UsageError(`give one of --kill, --finish, --cancel-finish (got ${picked.join(', ')})`, ctx.command);
      }
      const r = await ctx.call('stopRun', {
        params: { id: ctx.arg('id') as string },
        body: ctx.flag('kill')
          ? { kill: true }
          : ctx.flag('finish')
            ? { finish: true }
            : ctx.flag('cancel-finish')
              ? { cancel_finish: true }
              : {},
      });
      ctx.print(r, () => [stopLine(r)]);
    },
  },
  {
    path: ['run', 'takeover'],
    summary:
      'take over a running dev/test/merge run: the agent stops, the session is kept and the loop pauses; talk with `vibem run say <id>`',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const r = await ctx.call('takeoverRun', { params: { id: ctx.arg('id') as string } });
      ctx.print(r, () => [`${r.id} taken over — vibem run say ${r.id} "…" · vibem run release ${r.id} when done`]);
    },
  },
  {
    path: ['run', 'release'],
    summary: 'release a taken-over run: the session ends, its commits merge, the loop resumes',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const r = await ctx.call('releaseRun', { params: { id: ctx.arg('id') as string } });
      ctx.print(r, () => [`${r.id} released (${r.status}) — the project loop resumes`]);
    },
  },
  {
    path: ['run', 'steer'],
    summary: 'send a message into a running Claude session (no takeover); the agent sees it at its next turn',
    options: { attach: attachOpt },
    args: [
      { name: 'id', required: true },
      { name: 'text', required: true },
    ],
    write: 'unversioned',
    async run(ctx) {
      const body = await messageOf(ctx, ctx.arg('text'));
      const r = await ctx.call('steerRun', { params: { id: ctx.arg('id') as string }, body });
      ctx.print(r, () => [`${r.id} message delivered (the agent sees it at its next turn)`]);
    },
  },
  {
    path: ['controller', 'say'],
    options: { project: projectOpt, global: globalControllerOpt, chat: chatOpt, attach: attachOpt },
    summary:
      "message the project's pinned controller, or the global controller with --global / one of its chats with --chat (starts or resumes its session)",
    args: [{ name: 'text', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const body = await messageOf(ctx, ctx.arg('text'));
      const query = globalOf(ctx) ? ((await chatQuery(ctx)) ?? {}) : null;
      const r = query
        ? await ctx.call('sayGlobalController', { body, query })
        : await ctx.call('sayProjectController', { params: { id: ctx.project() }, body });
      // Still asleep or ended: the message may wait on the master (a usage limit, no room on the node; VM-3181).
      const asleep = query && !['running', 'starting', 'queued'].includes(r.status);
      const held = asleep ? (await ctx.call('getGlobalControllerPending', { query }).catch(() => null))?.items : null;
      if (held?.length) {
        ctx.print(r, () => [
          `the message waits and goes in by itself: ${held.at(-1)!.reason ?? 'no session can run now'}`,
        ]);
        return;
      }
      ctx.print(r, () => [
        `${r.id} ${r.status === 'running' ? 'message delivered' : 'controller session starting'} (vibem run log ${r.id})`,
      ]);
    },
  },
  {
    path: ['controller', 'request'],
    summary:
      "from a run: ask the project controller for an action the run cannot do (cancel/reprioritise others' tasks, " +
      'merge, settings) — an inbox item sent to the controller, else left to the owner',
    args: [{ name: 'summary', required: true }],
    options: {
      details: { type: 'string', short: 'd', value: '<text|-|@file>', description: 'why, and what to decide' },
      action: {
        type: 'string',
        value: '<a>',
        description: `${CONTROLLER_REQUEST_ACTIONS.join('|')} (optional)`,
      },
      cause: {
        type: 'string',
        value: '<c>',
        description:
          'why the run needs the controller: missing_right (the run should be able to do it itself), platform (a ' +
          'VibeMachine bug or gap), decision (a real decision), config (configuration), other (default)',
      },
      task: { type: 'string', multiple: true, value: '<KEY>', description: 'a task it is about (repeatable)' },
      urgent: { type: 'boolean', description: 'blocking or security: taken before the other waiting requests' },
      run: { type: 'string', value: '<id>', description: 'the run (default $VIBEM_RUN_ID)' },
    },
    write: 'unversioned',
    async run(ctx) {
      const id = ctx.str('run') ?? ctx.io.env.VIBEM_RUN_ID;
      if (!id) throw new UsageError('no run: run inside a run ($VIBEM_RUN_ID) or give --run', ctx.command);
      const action = ctx.str('action');
      if (action !== undefined && !(CONTROLLER_REQUEST_ACTIONS as readonly string[]).includes(action)) {
        throw new UsageError(`--action must be one of ${CONTROLLER_REQUEST_ACTIONS.join(', ')}`, ctx.command);
      }
      const cause = ctx.str('cause');
      if (cause !== undefined && !(CONTROLLER_REQUEST_CAUSES as readonly string[]).includes(cause)) {
        throw new UsageError(`--cause must be one of ${CONTROLLER_REQUEST_CAUSES.join(', ')}`, ctx.command);
      }
      // Task VM-888: the cause is how run requests are measured; one sent without it counts as `other`.
      if (cause === undefined) {
        ctx.err(`vibem: no --cause given, counted as other (${CONTROLLER_REQUEST_CAUSES.join('|')})`);
      }
      const details = await textArg(ctx, ctx.str('details'));
      const r = await ctx.call('requestController', {
        params: { id },
        body: {
          summary: ctx.arg('summary') as string,
          ...(details?.trim() ? { details } : {}),
          ...(action ? { action: action as (typeof CONTROLLER_REQUEST_ACTIONS)[number] } : {}),
          ...(cause ? { cause: cause as (typeof CONTROLLER_REQUEST_CAUSES)[number] } : {}),
          ...(ctx.strs('task').length ? { task_ids: ctx.strs('task') } : {}),
          ...(ctx.flag('urgent') ? { urgent: true } : {}),
        },
      });
      ctx.print(r, () => [
        r.routed_to === 'controller'
          ? `request ${r.item.id} sent to the project controller (session ${r.controller_run_id}); it answers the item`
          : r.routed_to === 'controller_queued'
            ? `request ${r.item.id} queued for the project controller: ${r.reason ?? 'it is at its usage limit'}`
            : `request ${r.item.id} left for the owner: ${r.reason ?? 'the controller cannot take it'}`,
      ]);
    },
  },
  ...controllerEventCommands,
  {
    path: ['controller', 'show'],
    options: { project: projectOpt, global: globalControllerOpt, chat: chatOpt },
    summary: "the project's controller session, or the global controller's with --global (one chat's with --chat)",
    async run(ctx) {
      const r = globalOf(ctx)
        ? await ctx.call('getGlobalController', { query: (await chatQuery(ctx)) ?? {} })
        : await ctx.call('getProjectController', { params: { id: ctx.project() } });
      ctx.print(r, () => [`${r.id} ${r.status} ${r.provider} ${r.model}${r.reason ? ` — ${r.reason}` : ''}`]);
    },
  },
  {
    path: ['chat', 'new'],
    options: {
      project: projectOpt,
      provider: {
        type: 'string',
        value: '<claude|codex>',
        description: 'provider (default: the dev profile)',
      },
      model: { type: 'string', value: '<model>', description: 'model (default: the profile of the provider)' },
      effort: { type: 'string', value: '<effort>', description: 'low, medium, high, …' },
      node: { type: 'string', value: '<node>', description: 'run on this node' },
      attach: attachOpt,
      force: forceOpt,
    },
    summary:
      'start a manual chat in the project on its own vibem/chat-<id> branch, merged when it ends; then `vibem run say|log|stop <id>`, list with `vibem run ls --mode chat`',
    args: [{ name: 'text', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const body: Record<string, unknown> = { ...(await messageOf(ctx, ctx.arg('text'))) };
      for (const k of ['provider', 'model', 'effort', 'node']) {
        const v = ctx.str(k);
        if (v) body[k] = v;
      }
      if (ctx.flag('force')) body.force = true;
      const r = await ctx.call('startChat', { params: { id: ctx.project() }, body: body as never });
      // Which rights the chat has (VM-893): a chat of the global controller's project is not the global controller.
      const internal = ctx.flag('json')
        ? false
        : await ctx
            .call('getProject', { params: { id: r.project_id } })
            .then((p) => p.internal === true)
            .catch(() => false);
      ctx.print(r, () => [
        `${r.id} chat starting (${r.provider} ${r.model}) — vibem run log ${r.id} · vibem run say ${r.id} "…"`,
        `rights: ${chatRightsNote(internal)}`,
        ...overcommitLines(r),
      ]);
    },
  },
  {
    path: ['controller', 'chat', 'ls'],
    summary: "the global controller's open chats: id, main, state (working / active / sleeping), last activity, title",
    async run(ctx) {
      const r = await ctx.call('getControllerChats', {});
      ctx.print(r, () => [
        ...r.items.map(chatLine),
        ...r.items.flatMap((c) => (c.waiting ? [`${c.id} waits: ${c.waiting}`] : [])),
        `${r.items.length} of ${r.limit} chats open — vibem controller say --chat <id> "…"`,
      ]);
    },
  },
  {
    path: ['controller', 'chat', 'new'],
    summary:
      'a new chat with the global controller; the text starts it (most open at once: config sessions.global_controller_chats, `vibem controller chat ls` shows it)',
    options: {
      title: { type: 'string', value: '<title>', description: 'its title (default: the first line of the text)' },
    },
    args: [{ name: 'text', required: false }],
    write: 'unversioned',
    async run(ctx) {
      const text = ctx.arg('text') ? await textArg(ctx, ctx.arg('text')) : undefined;
      const title = ctx.str('title');
      const c = await ctx.call('createControllerChat', {
        body: { ...(title ? { title } : {}), ...(text?.trim() ? { text } : {}) },
      });
      const held = !!text?.trim() && !c.run_id && !c.last_run_id;
      ctx.print(c, () => [
        `${c.id} chat "${c.title}" open — vibem controller say --chat ${c.id} "…"`,
        ...(held ? [`the message waits in the chat and goes in by itself${c.waiting ? `: ${c.waiting}` : ''}`] : []),
      ]);
    },
  },
  {
    path: ['controller', 'chat', 'rename'],
    summary: "rename one of the global controller's chats (main for the main chat)",
    args: [
      { name: 'chat', required: true },
      { name: 'title', required: true },
    ],
    write: 'unversioned',
    async run(ctx) {
      const chat = (await chatOf(ctx, ctx.arg('chat') as string)).chat;
      const c = await ctx.call('patchControllerChat', {
        params: { chat },
        body: { title: ctx.arg('title') as string },
      });
      ctx.print(c, () => [`${c.id} renamed to "${c.title}"`]);
    },
  },
  {
    path: ['controller', 'chat', 'main'],
    summary:
      'make one of the chats the main chat (inbox cards, health items and notices land there); the former main chat stays open and can be closed then',
    args: [{ name: 'chat', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const chat = (await chatOf(ctx, ctx.arg('chat') as string)).chat;
      const c = await ctx.call('patchControllerChat', { params: { chat }, body: { main: true } });
      ctx.print(c, () => [`"${c.title}" is the main chat now (id main)`]);
    },
  },
  {
    path: ['controller', 'chat', 'close'],
    summary:
      "close one of the global controller's chats: its session ends after a summary; the main chat cannot be closed",
    args: [{ name: 'chat', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const chat = (await chatOf(ctx, ctx.arg('chat') as string)).chat;
      const c = await ctx.call('closeControllerChat', { params: { chat } });
      ctx.print(c, () => [`${c.id} chat "${c.title}" closed`]);
    },
  },
  {
    path: ['controller', 'refresh'],
    options: { project: projectOpt, global: globalControllerOpt, chat: chatOpt },
    summary:
      "end the controller's session after a summary (open items, decisions, last messages); the next message starts a fresh one",
    write: 'unversioned',
    async run(ctx) {
      const r = globalOf(ctx)
        ? await ctx.call('refreshGlobalController', { query: (await chatQuery(ctx)) ?? {} })
        : await ctx.call('refreshProjectController', { params: { id: ctx.project() } });
      ctx.print(r, () => [`${r.id} refreshed — the next message starts a fresh controller session`]);
    },
  },
  {
    path: ['controller', 'sleep'],
    options: { project: projectOpt, global: globalControllerOpt, chat: chatOpt },
    summary:
      "put the controller's session to sleep after its current turn: its container goes and frees the node, the session is kept and the next message wakes it",
    write: 'unversioned',
    async run(ctx) {
      const current = globalOf(ctx)
        ? await ctx.call('getGlobalController', { query: (await chatQuery(ctx)) ?? {} })
        : await ctx.call('getProjectController', { params: { id: ctx.project() } });
      if (current.status === 'idle') {
        ctx.print(current, () => [`${current.id} is asleep already — the next message wakes it`]);
        return;
      }
      const r = await ctx.call('controlRun', { params: { id: current.id }, body: { action: 'sleep' } });
      ctx.print(r, () => [sleepLine(r)]);
    },
  },
  {
    path: ['controller', 'compact'],
    options: { project: projectOpt, global: globalControllerOpt, chat: chatOpt, instructions: instructionsOpt },
    summary:
      "compact the controller's session in place (same session, shorter context); unlike refresh it does not start a new one",
    write: 'unversioned',
    async run(ctx) {
      const instructions = ctx.str('instructions');
      const body = instructions ? { instructions } : {};
      const r = globalOf(ctx)
        ? await ctx.call('compactGlobalController', { body, query: (await chatQuery(ctx)) ?? {} })
        : await ctx.call('compactProjectController', { params: { id: ctx.project() }, body });
      ctx.print(r, () => [compactedLine(r)]);
    },
  },
  {
    path: ['run', 'compact'],
    summary: 'compact a controller/chat session in place (Claude /compact); an idle session is resumed with it',
    options: { instructions: instructionsOpt },
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const instructions = ctx.str('instructions');
      const r = await ctx.call('compactRun', {
        params: { id: ctx.arg('id') as string },
        body: instructions ? { instructions } : {},
      });
      ctx.print(r, () => [compactedLine(r)]);
    },
  },
  {
    path: ['run', 'say'],
    summary: 'send a message to a controller/chat session; an idle session is resumed with it',
    options: { attach: attachOpt },
    args: [
      { name: 'id', required: true },
      { name: 'text', required: true },
    ],
    write: 'unversioned',
    async run(ctx) {
      const body = await messageOf(ctx, ctx.arg('text'));
      const r = await ctx.call('inputRun', { params: { id: ctx.arg('id') as string }, body });
      ctx.print(r, () => [
        r.status === 'starting' ? `${r.id} resuming the session with your message` : `${r.id} message delivered`,
      ]);
    },
  },
  {
    path: ['run', 'push'],
    summary:
      "push on demand: the node pushes this run's branch of every writable repo now (committed work only, never " +
      'force; at most once a minute); post-run git still pushes and merges at the end',
    args: [{ name: 'id', required: false }],
    write: 'unversioned',
    async run(ctx) {
      const id = (ctx.arg('id') as string | undefined) ?? ctx.io.env.VIBEM_RUN_ID;
      if (!id) throw new UsageError('no run: give its id or run inside a run ($VIBEM_RUN_ID)', ctx.command);
      const r = await ctx.call('pushRun', { params: { id } });
      return ctx.printOutcome(
        r,
        r.repos.some((p) => p.status === 'error'),
        () => pushLines(r),
      );
    },
  },
  {
    path: ['guard', 'raise'],
    summary:
      "inside a run: raise this run's own tasks_created limit once, to exactly the tasks you will file (research runs, " +
      'at most task_types.research.guards.self_raise_max = 50)',
    args: [
      { name: 'key', required: true },
      { name: 'n', required: true },
    ],
    options: {
      message: { type: 'string', short: 'm', value: '<reason>', description: 'why (e.g. "36 findings in the audit")' },
    },
    write: 'unversioned',
    async run(ctx) {
      const id = ctx.io.env.VIBEM_RUN_ID;
      if (!id) throw new UsageError('only inside a run ($VIBEM_RUN_ID): a run raises its own guard', ctx.command);
      if (ctx.arg('key') !== 'tasks_created') throw new UsageError('only tasks_created can be raised', ctx.command);
      const to = Number(ctx.arg('n'));
      if (!Number.isInteger(to) || to < 1) throw new UsageError('<n> must be a whole number', ctx.command);
      const reason = ctx.str('message')?.trim();
      if (!reason) throw new UsageError('give the reason: -m "<why>"', ctx.command);
      const r = await ctx.call('raiseRunGuard', { params: { id }, body: { key: 'tasks_created', to, reason } });
      ctx.print(r, () => [`tasks_created limit raised ${r.from} → ${r.to} for this run (once per run)`]);
    },
  },
  {
    path: ['guard', 'decide'],
    summary:
      'decide a run paused at a guard (controller or owner): raise <n> lifts its limit once (at most the ' +
      "hold's maximum), end stops it cleanly (it commits, hands off and pushes)",
    args: [{ name: 'run', required: true }, { name: 'decision', required: true }, { name: 'n' }],
    options: {
      message: { type: 'string', short: 'm', value: '<reason>', description: 'why (shown on the run and its card)' },
    },
    write: 'unversioned',
    async run(ctx) {
      const id = ctx.arg('run') as string;
      const decision = ctx.arg('decision');
      if (decision !== 'raise' && decision !== 'end') throw new UsageError('decision: raise <n> or end', ctx.command);
      const n = ctx.arg('n');
      const to = n === undefined ? undefined : Number(n);
      if (decision === 'raise' && (to === undefined || !Number.isInteger(to) || to < 1)) {
        throw new UsageError('raise needs the new limit: raise <n>', ctx.command);
      }
      if (decision === 'end' && n !== undefined) throw new UsageError('end takes no number', ctx.command);
      const reason = ctx.str('message')?.trim();
      if (!reason) throw new UsageError('give the reason: -m "<why>"', ctx.command);
      const r = await ctx.call('decideRunGuard', {
        params: { id },
        body: { decision, ...(to === undefined ? {} : { to }), reason },
      });
      ctx.print(r, () => [
        r.decision === 'raise'
          ? `${r.guard} limit of run ${r.run_id} raised ${r.from} → ${r.to}`
          : `run ${r.run_id} ends cleanly (${r.guard} guard, limit ${r.from})`,
      ]);
    },
  },
  // ── Manual control of a running run (SPEC §17.29, task 184) ─────────────
  controlCommand(
    ['run', 'pause'],
    'freeze a running run (cgroup freezer); long pauses may time out the provider',
    () => ({
      action: 'pause',
    }),
  ),
  controlCommand(['run', 'resume'], 'continue a paused run', () => ({ action: 'resume' })),
  {
    path: ['run', 'sleep'],
    summary:
      'put a controller or chat session to sleep after its current turn: its container goes and frees the node, the session is kept and the next message (vibem run say) wakes it',
    args: [{ name: 'id', required: true }],
    write: 'unversioned',
    async run(ctx) {
      const r = await ctx.call('controlRun', { params: { id: ctx.arg('id') as string }, body: { action: 'sleep' } });
      ctx.print(r, () => [sleepLine(r)]);
    },
  },
  {
    ...controlCommand(
      ['run', 'kill'],
      'signal a process of a running run (TERM, then KILL after --grace seconds); see vibem run top for pids',
      (ctx) => ({
        action: 'kill',
        pid: Number(ctx.arg('pid')),
        ...(ctx.flag('group') ? { group: true } : {}),
        ...(ctx.str('signal') ? { signal: signalOf(ctx) } : {}),
        ...(ctx.int('grace', { min: 0, max: 120 }) !== undefined ? { grace_s: ctx.int('grace')! } : {}),
      }),
      [{ name: 'pid', required: true }],
    ),
    options: {
      group: { type: 'boolean', description: 'the whole process group of pid' },
      signal: { type: 'string', value: '<TERM|KILL|INT>', description: 'first signal (default TERM)' },
      grace: { type: 'string', value: '<seconds>', description: 'wait before KILL (default 5)' },
    },
  },
  controlCommand(
    ['run', 'stop-container'],
    'stop and remove a child container the run started (a test stack)',
    (ctx) => ({ action: 'stop_container', container: ctx.arg('container') as string }),
    [{ name: 'container', required: true }],
  ),
  {
    ...controlCommand(
      ['run', 'limit'],
      "change a running run's CPU/memory limits (within the node's per-run max)",
      (ctx) => {
        const cpus = ctx.str('cpus');
        const memory = ctx.int('memory', { min: 64 });
        if (cpus === undefined && memory === undefined)
          throw new UsageError('give --cpus and/or --memory', ctx.command);
        if (cpus !== undefined && !(Number(cpus) > 0))
          throw new UsageError('--cpus must be a positive number', ctx.command);
        return {
          action: 'limits',
          ...(cpus !== undefined ? { cpus: Number(cpus) } : {}),
          ...(memory !== undefined ? { memory_mb: memory } : {}),
        };
      },
    ),
    options: {
      cpus: { type: 'string', value: '<n>', description: 'CPUs (e.g. 1.5)' },
      memory: { type: 'string', value: '<MB>', description: 'memory limit in MB' },
    },
  },
  controlCommand(
    ['run', 'time'],
    "set a running run's time limit in minutes from its start (shorter than it ran: it stops now)",
    (ctx) => {
      const minutes = Number(ctx.arg('minutes'));
      if (!Number.isInteger(minutes) || minutes < 1)
        throw new UsageError('minutes must be an integer ≥ 1', ctx.command);
      return { action: 'time_limit', max_run_minutes: minutes };
    },
    [{ name: 'minutes', required: true }],
  ),
  {
    path: ['run', 'top'],
    summary: 'what an active run is doing now: processes, background jobs, ports (preview links), child containers',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const m = await ctx.call('getRunMonitor', { params: { id: ctx.arg('id') as string } });
      ctx.print(m, () => monitorLines(m));
    },
  },
  {
    path: ['run', 'log'],
    summary:
      'print the transcript of a run (normalised events; --raw for the provider output lines; --tools/--errors for ' +
      'its tool calls; --system for its lifecycle steps: placement, workspace, container, push, merge, with output ' +
      'and fix hints)',
    args: [{ name: 'id', required: true }],
    options: {
      raw: { type: 'boolean', description: 'provider output lines instead of normalised events' },
      tools: {
        type: 'boolean',
        description: 'one line per tool call: seq, name, short input, ok/error (from the raw lines, Claude and Codex)',
      },
      errors: { type: 'boolean', description: 'only failed tool calls, with their first error line' },
      grep: {
        type: 'string',
        value: '<re>',
        description: 'only lines matching this regular expression (case-insensitive)',
      },
      tail: { type: 'string', value: '<n>', description: 'only the last n lines (entries with --json)' },
      after: { type: 'string', value: '<seq>', description: 'only entries after this seq' },
      system: { type: 'boolean', description: "the run's system log (lifecycle steps) instead of the transcript" },
      follow: {
        type: 'boolean',
        short: 'f',
        description: 'with --system: keep printing new steps until the run ends (Ctrl-C stops)',
      },
    },
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const view = (['raw', 'tools', 'errors', 'system'] as const).filter((f) => ctx.flag(f));
      if (view.length > 1) throw new UsageError(`pick one of --${view.join(', --')}`, ctx.command);
      const tail = ctx.int('tail', { min: 1 });
      const pattern = ctx.str('grep');
      let re: RegExp | undefined;
      try {
        re = pattern === undefined ? undefined : new RegExp(pattern, 'i');
      } catch {
        throw new UsageError(`--grep: not a valid regular expression: ${pattern}`, ctx.command);
      }
      if (ctx.flag('system')) {
        if (tail !== undefined || re) throw new UsageError('--grep and --tail work on the transcript', ctx.command);
        return systemLog(ctx, id);
      }
      if (ctx.flag('follow')) throw new UsageError('--follow works with --system', ctx.command);
      const after = ctx.int('after', { min: 0 }) ?? 0;
      // Filters keep the entries (or calls) whose text matches, then the last n of them.
      const pick = <T>(entries: T[], text: (e: T) => string[]): T[] => {
        const kept = re ? entries.filter((e) => text(e).some((l) => re.test(l))) : entries;
        return tail === undefined ? kept : kept.slice(-tail);
      };
      if (ctx.flag('tools') || ctx.flag('errors')) {
        const { items, last } = await transcriptPages(ctx, id, 'raw', after);
        const raw = items.filter((i): i is Extract<Item, { line: string }> => 'line' in i);
        const parsed = parseTranscript(
          raw.map((i) => i.line),
          raw.map((i) => i.seq),
        );
        const errorsOnly = ctx.flag('errors');
        const shown = (c: ToolCall) => [errorsOnly ? toolErrorLine(c) : toolCallLine(c)];
        const calls = pick(errorsOnly ? parsed.calls.filter((c) => c.result?.isError) : parsed.calls, shown);
        const out = calls.map((c) => ({
          seq: c.seq ?? null,
          id: c.id,
          name: c.name,
          input: cutLine(redactLoose(callInput(c)), 500),
          subagent: c.sub === true,
          status: !c.result ? 'no_result' : c.result.isError ? 'error' : 'ok',
          ...(c.result?.isError ? { error: cutLine(redactLoose(firstErrorLine(c.result.text)), 500) } : {}),
        }));
        ctx.print({ run_id: id, provider: parsed.provider, calls: out, last_seq: last }, () =>
          calls.length
            ? calls.flatMap(shown)
            : [errorsOnly ? 'no failed tool calls' : `no tool calls (${parsed.provider} transcript)`],
        );
        return;
      }
      const format = ctx.flag('raw') ? 'raw' : 'normalized';
      const { items: all, last } = await transcriptPages(ctx, id, format, after);
      const text = (item: Item) =>
        'line' in item ? [`#${item.seq} ${item.line}`] : item.events.map((ev) => eventLine(item.seq, ev));
      if (ctx.json) {
        ctx.print({ run_id: id, format, items: pick(all, text), last_seq: last }, () => []);
        return;
      }
      // Text: filters work on output lines (an entry may print several).
      const lines = all.flatMap(text);
      const kept = re ? lines.filter((l) => re.test(l)) : lines;
      for (const l of tail === undefined ? kept : kept.slice(-tail)) ctx.out(l);
    },
  },
  {
    path: ['run', 'scan'],
    summary:
      'tool-call statistics of runs from their raw transcripts: tools, MCP/Skill calls, shell workarounds by class, ' +
      'vibem errors and retries (default: the newest controller and chat runs)',
    args: [{ name: 'id', required: false }],
    options: {
      mode: {
        type: 'string',
        multiple: true,
        value: '<mode,…>',
        description: 'run modes to scan (default controller,chat; a,b)',
      },
      project: { type: 'string', short: 'p', value: '<slug>', description: 'only runs of this project' },
      since: { type: 'string', value: '<iso-time>', description: 'runs created at or after' },
      limit: { type: 'string', value: '<n>', description: `newest n runs (default ${SCAN_DEFAULT_RUNS}, max 100)` },
    },
    async run(ctx) {
      const one = ctx.arg('id');
      let runs: { id: string; mode: string; project_id: string | null }[];
      if (one) {
        const r = await ctx.call('getRun', { params: { id: one } });
        runs = [r];
      } else {
        const modes = ctx.listValues('mode');
        const wanted = modes.length ? modes : ['controller', 'chat'];
        const query: Record<string, unknown> = {
          limit: ctx.int('limit', { min: 1, max: 100 }) ?? SCAN_DEFAULT_RUNS,
          ...(wanted.length === 1 ? { mode: wanted[0] } : { filter: { mode: wanted.join(',') } }),
          ...(ctx.str('project') ? { project: ctx.str('project') } : {}),
          ...(ctx.str('since') ? { since: ctx.str('since') } : {}),
        };
        runs = (await ctx.call('listRuns', { query: query as never })).items;
      }
      const scans: (RunScan & { mode: string; project_id: string | null; lines: number })[] = [];
      for (const r of runs) {
        const { items } = await transcriptPages(ctx, r.id, 'raw', 0);
        const lines = items.flatMap((i) => ('line' in i ? [i.line] : []));
        scans.push({ ...scanTranscript(r.id, lines), mode: r.mode, project_id: r.project_id, lines: lines.length });
      }
      ctx.print({ runs: scans }, () => [
        ...(scans.length ? [] : ['no runs to scan']),
        ...scans.flatMap((s) => runScanLines(s, `${s.id}  ${s.mode}  ${s.lines} lines`)),
        ...(scans.length > 1 ? scanTotalsLines(scans) : []),
      ]);
    },
  },
];

/** Every transcript entry of a run after `after` (pages of 1000). */
async function transcriptPages(
  ctx: Context,
  id: string,
  format: 'raw' | 'normalized',
  after: number,
): Promise<{ items: Item[]; last: number }> {
  const items: Item[] = [];
  let next: number | null = after;
  let last = 0;
  while (next !== null) {
    const page: RunTranscript = await ctx.call('getRunTranscript', {
      params: { id },
      query: { format, after_seq: next, limit: 1000 },
    });
    items.push(...page.items);
    last = page.last_seq;
    next = page.next_after_seq;
  }
  return { items, last };
}

/** Seconds between polls of `vibem run log --system --follow`. */
export const SYSTEM_LOG_POLL_MS = 2000;

/**
 * `vibem run log <id> --system [-f]` (task VM-56): the run's system log (GET /runs/:id/log) as the Log tab shows it;
 * `--follow` polls for new steps until the run has ended and its log stopped growing.
 */
async function systemLog(ctx: Context, id: string): Promise<void> {
  const after = ctx.int('after', { min: 0 }) ?? 0;
  const follow = ctx.flag('follow');
  if (follow && ctx.json) throw new UsageError('--follow streams plain text; drop --json', ctx.command);
  const fetchLog = () => ctx.call('getRunLog', { params: { id }, query: {} }) as Promise<RunLog>;
  const log = await fetchLog();
  const fresh = (items: RunLog['items'], from: number) => items.filter((e) => e.seq > from);
  if (!follow) {
    const items = fresh(log.items, after);
    ctx.print({ run_id: id, items }, () => (items.length ? items.flatMap(runLogEntryLines) : ['(no steps yet)']));
    return;
  }
  let last = after;
  const show = (items: RunLog['items']) => {
    for (const e of fresh(items, last)) {
      for (const l of runLogEntryLines(e)) ctx.out(l);
      last = e.seq;
    }
  };
  show(log.items);
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const patient = outlast(ctx.io);
  for (;;) {
    const run = await patient(() => ctx.call('getRun', { params: { id } }));
    // A work run kept idle on a usage limit resumes later (VM-1794): it has not ended.
    const ended = runEnded(run);
    show((await patient(fetchLog)).items);
    // The end step comes last (merge entries may follow shortly after for merged runs: one more poll).
    if (ended) {
      await sleep(SYSTEM_LOG_POLL_MS);
      show((await patient(fetchLog)).items);
      return;
    }
    await sleep(SYSTEM_LOG_POLL_MS);
  }
}

/** `sha256:` + 12 hex of an image id or RepoDigest (`repo@sha256:…`) (task 275). */
export function shortDigest(digest: string): string {
  const m = /sha256:([0-9a-f]{12})/.exec(digest);
  return m ? `sha256:${m[1]}` : digest.slice(0, 19);
}

/** `vibem run stop` output: a running run ends once its node stopped the session, so it says `stopping` (task 275). */
export function stopLine(r: Run): string {
  const f = r.stamps?.finish_request;
  if (f && (r.status === 'running' || r.status === 'starting')) {
    return (
      `${r.id} finishing${f.task_key ? ` ${f.task_key}` : ''}: stops after this task (${f.reason}; soft stop at ${f.until})` +
      (f.delivered === false ? ' — the session takes no live input: its next `vibem next` tells it' : '')
    );
  }
  // A stop no node took (VM-2014, VM-2288): sent again when the node is back and every 30 s, then it stops the session.
  if (r.stamps?.stop_pending && (r.status === 'running' || r.status === 'starting')) {
    return `${r.id} stopping: the node is not connected or did not answer; the stop is sent again`;
  }
  return `${r.id} ${r.status === 'running' || r.status === 'starting' ? 'stopping (the node stops the session)' : runState(r)}`;
}

/** `vibem run <action> <id> …`: POST /runs/:id/control, prints the run's control state. */
function controlCommand(
  path: string[],
  summary: string,
  body: (ctx: Context) => RunControlAction,
  extraArgs: { name: string; required: boolean }[] = [],
): Command {
  return {
    path,
    summary,
    args: [{ name: 'id', required: true }, ...extraArgs],
    write: 'unversioned',
    async run(ctx) {
      const action = body(ctx);
      if (action.action === 'kill' && !(Number.isInteger(action.pid) && action.pid > 1)) {
        throw new UsageError('pid must be a process id > 1 (see vibem run top)', ctx.command);
      }
      const r = await ctx.call('controlRun', { params: { id: ctx.arg('id') as string }, body: action });
      ctx.print(r, () => [controlLine(r)]);
    },
  };
}

/** `<id> goes to sleep after its current turn — the next message wakes it` (task VM-957). */
function sleepLine(r: Run): string {
  return `${r.id} goes to sleep after its current turn — the next message wakes it`;
}

export function controlLine(r: Run): string {
  const c = r.control;
  const parts = [
    c?.paused_at ? `paused since ${c.paused_at}` : 'running',
    c?.max_run_minutes ? `time limit ${c.max_run_minutes} min` : null,
    c?.cpus ? `${c.cpus} CPUs` : null,
    c?.memory_mb ? `${c.memory_mb} MB` : null,
  ].filter(Boolean);
  return `${r.id} ${parts.join(', ')}`;
}

function signalOf(ctx: Context): 'TERM' | 'KILL' | 'INT' {
  const sig = (ctx.str('signal') ?? '').toUpperCase().replace(/^SIG/, '');
  if (sig === 'TERM' || sig === 'KILL' || sig === 'INT') return sig;
  throw new UsageError('--signal must be TERM, KILL or INT', ctx.command);
}

/** What `compact` did (task VM-79): delivered to a running session, or resuming an idle one with it. */
function compactedLine(r: { id: string; status: string }): string {
  return r.status === 'starting'
    ? `${r.id} resuming the session to compact it — vibem run log ${r.id}`
    : `${r.id} compacting in place (after the current turn, if one is running) — vibem run log ${r.id}`;
}

/** The warning of a run started anyway on a full node (task VM-177). */
function overcommitLines(r: { stamps?: { overcommit?: string | null } | null }): string[] {
  const o = r.stamps?.overcommit;
  return o ? [`warning: started anyway, the node is overcommitted — ${o}; the run may be OOM-killed`] : [];
}

/** The review-queue limit of `run mode` (VM-2126): at it dev is paused and test runs start at once. */
export function reviewQueueLines(q: { review: number; limit: number; full: boolean } | undefined): string[] {
  if (!q) return [];
  return [
    `review queue: ${q.review} in review, limit ${q.limit}` + (q.full ? '  dev paused: test runs verify first' : ''),
  ];
}

/**
 * Pause points in `vibem run mode` / `run scheduler` (task VM-175): the one that paused the project and the pending
 * ones (`after VM-12 done [focus]`). `pendingOnly` skips "paused by" where the reason already says it.
 */
export function pauseLines(pause: PauseState | undefined, pendingOnly = false): string[] {
  if (!pause) return [];
  const out: string[] = [];
  if (pause.paused_by && !pendingOnly) out.push(`paused by pause point: ${pause.paused_by} (vibem project resume)`);
  if (pause.pending.length > 0) {
    out.push(`pause points: ${pause.pending.map((p) => `${p.label}${p.focus ? ' [focus]' : ''}`).join(' · ')}`);
  }
  // Pause after cycle (VM-945): draining, with what the drain waits for.
  if (pause.draining) {
    const w = pause.draining.waiting;
    out.push(
      `draining since ${pause.draining.since}: no new tasks, pauses when the cycle ends` +
        (w.length ? `; waits for: ${w.join('; ')}` : '') +
        ' (cancel: vibem project resume)',
    );
  }
  return out;
}

/** `, overrides: global {…}, project {…}` of a run's permission snapshot, or `, shipped defaults` (VM-900). */
function permissionOverrides(p: { global: object | null; project: object | null }): string {
  const parts = [
    ...(p.global && Object.keys(p.global).length ? [`global ${JSON.stringify(p.global)}`] : []),
    ...(p.project && Object.keys(p.project).length ? [`project ${JSON.stringify(p.project)}`] : []),
  ];
  return parts.length ? `, overrides: ${parts.join(', ')}` : ', shipped defaults';
}
