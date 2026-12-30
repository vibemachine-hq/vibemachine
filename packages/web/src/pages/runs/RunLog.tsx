/**
 * Run system log (VM-55 on VM-54's `GET /runs/:id/log`): the Log tab of the run page — the lifecycle steps of the
 * master and the node (placement, workspace, tools, container, session, push, end, merge) with start times, durations,
 * each step's output (stderr tail, redacted) and the fix hint of a failed step; live from `run.log` events; downloadable
 * as text. `FailedStep` is the compact form for the runs list (the step a failed run stopped at).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Run, RunLog, RunLogEntry, RunLogStep } from '@vibem/shared';
import { formatDuration, runLogText } from '@vibem/shared/light';
import { Download } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { fullTime } from '../../ui/format.js';
import { Card, CardHeader, LoadError, Note, QueryRefreshError } from '../../ui/kit.js';
import { LIVE_STATUSES, shortRun } from './model.js';
import { Link } from 'react-router';
import { CodeText, splitInlineCode } from '../../ui/CodeText.js';

export const runLogKey = (runId: string) => ['runs', runId, 'log'] as const;

/** `14:05:09` in the browser's zone (steps take seconds). */
export function clockSeconds(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

export const STEP_LABELS: Record<RunLogStep, string> = {
  queued: 'Queued',
  placement: 'Placement',
  dispatch: 'Dispatch',
  secrets: 'Secrets',
  workspace: 'Workspace',
  files: 'Project files',
  tools: 'Tools',
  image: 'Image',
  container: 'Container',
  session: 'Session',
  push: 'Push',
  end: 'End',
  merge: 'Merge',
  git: 'Git proxy',
};

/** One row of the timeline: a finished step (its `started` entry folded in) or a step still running. */
export interface LogRow {
  entry: RunLogEntry;
  /** When the step began (the `started` entry's time, else the entry's own). */
  startedAt: string;
  running: boolean;
}

/**
 * Timeline rows: a `started` entry is folded into the next entry of the same step that ends it (the row shows its start
 * time and the ending state); a `started` entry without one is a step still running. An `info` entry is a fact without
 * duration (a limit change, a VRAM warning, task VM-191): its own row, the running step stays open.
 */
export function foldSteps(items: readonly RunLogEntry[]): LogRow[] {
  const rows: LogRow[] = [];
  const open = new Map<RunLogStep, number>();
  for (const e of items) {
    const at = open.get(e.step);
    if (e.state === 'started') {
      open.set(e.step, rows.length);
      rows.push({ entry: e, startedAt: e.at, running: true });
    } else if (at !== undefined && e.state !== 'info') {
      open.delete(e.step);
      rows[at] = { entry: e, startedAt: rows[at]!.startedAt, running: false };
    } else {
      rows.push({ entry: e, startedAt: e.at, running: false });
    }
  }
  return rows;
}

/** A live entry into the loaded log (in seq order; a repeat is ignored; nothing before the log has loaded). */
export function appendLogEntry(old: RunLog | undefined, entry: RunLogEntry): RunLog | undefined {
  if (!old || old.items.some((x) => x.seq === entry.seq)) return old;
  return { ...old, items: [...old.items, entry].sort((a, b) => a.seq - b.seq) };
}

/** The run's log, kept live from `run.log` events while the page is open. */
export function useRunLog(runId: string, enabled = true) {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: runLogKey(runId),
    enabled,
    queryFn: async () => (await api.ops.getRunLog({ params: { id: runId }, query: {} })) as RunLog,
  });
  useEventListener((e) => {
    if (e.type !== 'run.log') return;
    const data = e.data as { run_id?: string; entry?: RunLogEntry } | undefined;
    if (data?.run_id !== runId || !data.entry) return;
    const entry = data.entry;
    client.setQueryData<RunLog>(runLogKey(runId), (old) => appendLogEntry(old, entry));
  });
  return q;
}

const STATE_COLOR: Record<RunLogEntry['state'], string> = {
  started: 'var(--blue)',
  ok: 'var(--green)',
  warn: 'var(--yellow)',
  failed: 'var(--red)',
  info: 'var(--tx3)',
};

function download(run: Run, items: readonly RunLogEntry[]): void {
  const url = URL.createObjectURL(new Blob([runLogText(items)], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `run-${shortRun(run.id)}-log.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The Log tab's empty text (VM-371): a live run's steps are still to come. Chat and controller runs are sessions
 * whatever their status (VM-623; an idle session is one of them).
 */
export function emptyLogText(run: Pick<Run, 'status'> & { mode?: Run['mode'] }): string {
  const session = run.mode === 'chat' || run.mode === 'controller' || run.status === 'idle';
  if (LIVE_STATUSES.has(run.status))
    return session ? 'Log lines appear as the session starts.' : "Log lines appear as the run's steps start.";
  return session ? 'No system log for this session.' : 'No system log was recorded for this run.';
}

/**
 * Identifiers in a step's detail (VM-623, DESIGN §6: ids, paths, commands always mono): branch names and paths
 * (`vibem/run-…`), image tags (`name:tag`), `name@version`, ENV_NAMES and versions (`2.1.332`) become code spans. The
 * master's step texts carry no backticks; parts already in backticks stay as they are.
 */
const IDENT =
  /(?<![\w`./:@-])(?:[A-Za-z0-9._-]*[A-Za-z0-9][/:@][A-Za-z0-9._/:@-]*[A-Za-z0-9_]|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|\d+\.\d+\.\d+(?:[A-Za-z0-9.+-]*[A-Za-z0-9])?)(?![\w`/:@-])/g;

export function markIdentifiers(text: string): string {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part) => (part.startsWith('`') && part.endsWith('`') && part.length > 1 ? part : part.replace(IDENT, '`$&`')))
    .join('');
}

/** http(s) URLs in a step's detail (the merge step's pull request, VM-775); a trailing `.`/`,`/`)` is not part of it. */
const URL_RE = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)]/g;

/** A detail split into plain text and URLs. */
export function splitUrls(text: string): (string | { url: string })[] {
  const out: (string | { url: string })[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ url: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * A step's detail: plain text with its identifiers in mono, each kept whole on a line where it fits (VM-623); URLs are
 * links (the merge step's "pull request #n opened into main: <url>", VM-775).
 */
function StepDetail({ text }: { text: string }) {
  return splitUrls(text).map((part, i) =>
    typeof part === 'string' ? (
      <PlainDetail key={i} text={part} />
    ) : (
      <a
        key={i}
        href={part.url}
        target="_blank"
        rel="noreferrer"
        className="font-mono text-[0.92em] text-blue [overflow-wrap:anywhere] hover:underline"
      >
        {part.url}
      </a>
    ),
  );
}

function PlainDetail({ text }: { text: string }) {
  return splitInlineCode(markIdentifiers(text)).map((p, i) =>
    typeof p === 'string' ? (
      p
    ) : (
      <code
        key={i}
        className="inline-block max-w-full rounded-sm bg-s2 px-1 font-mono text-[0.92em] [overflow-wrap:anywhere]"
      >
        {p.code}
      </code>
    ),
  );
}

/** Log viewers stay dark in both themes (DESIGN §2 terminal surface, VM-623). */
const TERMINAL = 'border border-[#2A303A] bg-[#0B0D10] text-[#D7DBE0]';

/** The Log tab. */
export function RunLogView({ run }: { run: Run }) {
  const q = useRunLog(run.id);
  const items = q.data?.items ?? [];
  const rows = foldSteps(items);
  return (
    <Card>
      <CardHeader
        title="System log"
        right={
          items.length ? (
            <button
              type="button"
              onClick={() => download(run, items)}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2.5 text-[12px] text-tx hover:bg-s3 max-md:h-9"
            >
              <Download size={13} aria-hidden="true" />
              Download
            </button>
          ) : null
        }
      />
      <QueryRefreshError what="the log" q={q} />
      {q.error && !q.data ? (
        <LoadError what="the log" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <Note>{emptyLogText(run)}</Note>
      ) : (
        <ol aria-label="Run steps" className="flex flex-col divide-y divide-bd">
          {rows.map((r) => (
            <LogRowView key={r.entry.seq} row={r} />
          ))}
        </ol>
      )}
    </Card>
  );
}

function LogRowView({ row }: { row: LogRow }) {
  const e = row.entry;
  const state = row.running ? 'running' : e.state;
  const color = STATE_COLOR[row.running ? 'started' : e.state];
  return (
    <li className="flex min-w-0 flex-col gap-1.5 px-4 py-2.5" data-step={e.step} data-state={state}>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <span className="w-[68px] shrink-0 font-mono text-[11px] text-tx3" title={fullTime(row.startedAt)}>
          {clockSeconds(row.startedAt)}
        </span>
        {/* One width for every step + state (VM-623): 'Workspace failed' no longer pushes its detail right. */}
        <span className="flex w-[160px] shrink-0 items-center gap-2 max-md:w-auto">
          <span
            className={`size-2 shrink-0 rounded-full ${row.running ? 'animate-pulse' : ''}`}
            style={{ background: color }}
            aria-hidden="true"
          />
          <span className="text-[13px] font-semibold">{STEP_LABELS[e.step]}</span>
          <span className="font-mono text-[11px]" style={{ color }}>
            {state}
          </span>
        </span>
        <span className="min-w-0 flex-1 text-[12px] break-words text-tx2 max-md:order-last max-md:basis-full">
          {e.detail ? <StepDetail text={e.detail} /> : null}
        </span>
        <span className="ml-auto shrink-0 font-mono text-[11px] text-tx3">
          {e.duration_ms !== null ? formatDuration(e.duration_ms) : row.running ? '…' : ''}
        </span>
      </div>
      {e.output ? (
        <details open={e.state === 'failed'} className="min-w-0 pl-[80px] max-md:pl-0">
          <summary className="cursor-pointer text-[12px] text-tx3 select-none">
            Output ({e.output.split('\n').length} {e.output.split('\n').length === 1 ? 'line' : 'lines'})
          </summary>
          <pre
            className={`mt-1 max-h-72 overflow-auto rounded-md p-2 font-mono text-[11.5px] leading-[1.45] break-words whitespace-pre-wrap ${TERMINAL}`}
          >
            {e.output}
          </pre>
        </details>
      ) : null}
      {e.hint ? (
        <p
          className="ml-[80px] rounded-md px-2.5 py-1.5 text-[12px] break-words text-tx max-md:ml-0"
          style={{ background: 'color-mix(in srgb, var(--yellow) 14%, transparent)' }}
        >
          <strong className="font-semibold">Fix: </strong>
          <CodeText text={e.hint} />
        </p>
      ) : null}
    </li>
  );
}

/** The lines of a step's output that say what went wrong (fatal/error/denied/…), else its last lines; at most 6. */
export function errorLines(output: string): string {
  const lines = output.split('\n').filter((l) => l.trim());
  const errors = lines.filter((l) => /fatal|error|denied|not allowed|failed|refused|cannot|could not/i.test(l));
  return (errors.length ? errors.slice(0, 6) : lines.slice(-6)).join('\n');
}

/**
 * Runs list (failed and lost runs): the step the run failed at, the error lines of its output and the hint, with a
 * link to the log. A run without such a step shows its recorded reason instead and no link to an empty log (VM-390).
 */
export function FailedStep({ run, href }: { run: Pick<Run, 'id' | 'reason'>; href: string }) {
  const q = useRunLog(run.id);
  if (q.error && !q.data)
    return (
      <span role="alert" className="text-[12px] text-red">
        {errorMessage(q.error)}
      </span>
    );
  if (!q.data) return <span className="text-[12px] text-tx3">Loading…</span>;
  const failed = [...q.data.items].reverse().find((e) => e.state === 'failed' && e.step !== 'end');
  const end = [...q.data.items].reverse().find((e) => e.step === 'end');
  const shown = failed ?? end;
  if (!shown) {
    return run.reason ? (
      <span className="text-[12px] break-words">
        <strong className="font-semibold">Cause</strong>
        <span className="text-tx2">
          {' — '}
          <CodeText text={run.reason} />
        </span>
      </span>
    ) : (
      <span className="text-[12px] text-tx3">No reason was recorded and the run has no system log.</span>
    );
  }
  const tail = shown.output ? errorLines(shown.output) : '';
  return (
    <div className="flex min-w-0 flex-col gap-1 text-[12px]">
      <span className="break-words">
        <strong className="font-semibold">{`${STEP_LABELS[shown.step]} ${shown.state === 'failed' ? 'failed' : shown.state}`}</strong>
        {shown.detail ? (
          <span className="text-tx2">
            {' — '}
            <CodeText text={shown.detail} />
          </span>
        ) : null}
      </span>
      {tail ? (
        <pre
          className={`max-h-32 overflow-auto rounded-md p-2 font-mono text-[11px] break-words whitespace-pre-wrap ${TERMINAL}`}
        >
          {tail}
        </pre>
      ) : null}
      {shown.hint ? (
        <span className="break-words text-tx2">
          <CodeText text={`Fix: ${shown.hint}`} />
        </span>
      ) : null}
      <Link to={`${href}?tab=log`} className="text-blue hover:underline">
        Open the run log
      </Link>
    </div>
  );
}
