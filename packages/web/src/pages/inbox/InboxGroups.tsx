/**
 * Group heads of the inbox list (task VM-929, design VM-928 `ProjectGroup`, `TaskGroup`, `FyiBundle`): project →
 * task → cards. Heads collapse (the page keeps which), show counts and urgency badges; a task group's agent decisions
 * roll into one bundle row in the All view.
 */
import type { InboxItem } from '@vibem/shared';
import { AlertTriangle, ArrowUpRight, Check, ChevronDown, ChevronRight, Clock, Lightbulb, Server } from 'lucide-react';
import { Link } from 'react-router';
import type { ReactNode } from 'react';
import { ago } from '../../ui/format.js';
import { StatusPill, toneVar } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { inText, TO_ANSWER_HINT, type ProjectGroup, type TaskGroup } from './grouping.js';

function Chevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDown size={15} aria-hidden className="shrink-0 text-tx2" />
  ) : (
    <ChevronRight size={15} aria-hidden className="shrink-0 text-tx2" />
  );
}

/** Small badge of a group head: urgent (red), blocking (orange), auto-answer soon (yellow, bold under an hour). */
export function UrgencyBadge({
  tone,
  icon,
  children,
}: {
  tone: 'red' | 'ac' | 'yellow';
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 font-mono text-[11px] whitespace-nowrap"
      style={{
        color: toneVar(tone),
        borderColor: `color-mix(in srgb, ${toneVar(tone)} 45%, transparent)`,
        background: `color-mix(in srgb, ${toneVar(tone)} 10%, transparent)`,
      }}
    >
      {icon}
      {children}
    </span>
  );
}

/** "OK all n" — confirms / acknowledges / resolves FYI items in one click. */
export function OkAll({
  count,
  label,
  pending,
  onClick,
  className = '',
}: {
  count: number;
  label: string;
  pending: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      disabled={pending || count === 0}
      onClick={onClick}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s1 px-2.5 text-[12px] font-semibold whitespace-nowrap text-tx hover:bg-s2 disabled:opacity-50 max-md:h-11 ${className}`}
    >
      <Check size={13} aria-hidden />
      {pending ? 'Working…' : label}
    </button>
  );
}

export function ProjectGroupView({
  group,
  name,
  open,
  onToggle,
  okAll,
  check = null,
  inboxHref = null,
  bare = false,
  flat = false,
  children,
}: {
  group: ProjectGroup<InboxItem>;
  /** Phones (VM-1631): no project head or card; each task group names the project on its one line. */
  flat?: boolean;
  /**
   * A project's own inbox (VM-1260): the page already names the project and counts its items, so no head — just the
   * card with its task groups, always open (the page header carries OK all).
   */
  bare?: boolean;
  /** The project's own inbox (task VM-1027, `/inbox?project=<slug>` since VM-1440); null: none (Platform, or already in it). */
  inboxHref?: string | null;
  name: string;
  open: boolean;
  onToggle: () => void;
  /** The head's *OK all n FYI* (null: nothing to confirm). */
  okAll: ReactNode;
  /** Selection mode (task VM-933): the head's checkbox. */
  check?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = `inbox-project-${group.key}`;
  const platform = group.projectId === null;
  const soon = group.autoAt !== null && Date.parse(group.autoAt) - Date.now() < 3_600_000;
  const counts = (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1" data-testid="group-counts">
      {group.needs ? (
        <span className="text-[12px] whitespace-nowrap text-tx2" title={TO_ANSWER_HINT}>
          <span className="font-mono font-semibold" style={{ color: toneVar('ac') }}>
            {group.needs}
          </span>
          {' to answer'}
        </span>
      ) : null}
      {group.fyi ? (
        <span className="text-[12px] whitespace-nowrap text-tx2">
          <span className="font-mono font-semibold text-tx">{group.fyi}</span>
          {' FYI'}
        </span>
      ) : null}
      {(['answered', 'resolved', 'expired'] as const).map((status) =>
        group[status] ? (
          <span key={status} className="text-[12px] whitespace-nowrap text-tx2">
            <span className="font-mono font-semibold text-tx">{group[status]}</span>
            {` ${status}`}
          </span>
        ) : null,
      )}
      {group.urgent ? (
        <UrgencyBadge tone="red" icon={<AlertTriangle size={11} aria-hidden />}>
          {`${group.urgent} urgent`}
        </UrgencyBadge>
      ) : null}
      {group.blocking ? (
        <UrgencyBadge tone="ac" icon={<AlertTriangle size={11} aria-hidden />}>
          {`${group.blocking} blocking`}
        </UrgencyBadge>
      ) : null}
      {group.autoAt ? (
        <span className={soon ? 'font-bold' : ''} title={new Date(group.autoAt).toLocaleString()}>
          <UrgencyBadge tone="yellow" icon={<Clock size={11} aria-hidden />}>
            {`auto-answer in ${inText(group.autoAt)}`}
          </UrgencyBadge>
        </span>
      ) : null}
    </span>
  );
  // One tree for every layout (VM-1651): the body sits at the same place whether the head is the card's, the screen
  // reader's counts (phones) or none (bare), so crossing the phone breakpoint keeps the cards — an open card's picked
  // option and typed answer — instead of remounting them.
  return (
    <section
      aria-label={`Project ${name}`}
      data-testid="inbox-project"
      data-group={group.key}
      className={flat ? 'min-w-0' : 'min-w-0 overflow-hidden rounded-lg border border-bd bg-s1 max-md:rounded-xl'}
    >
      {flat ? (
        // The head's counts for screen readers: each task line names the project.
        <span className="sr-only">{counts}</span>
      ) : bare ? null : (
        <div className="flex min-w-0 items-center gap-2 bg-s2 pr-2 max-md:pr-1">
          {check ? <span className="-mr-2 pl-1">{check}</span> : null}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={onToggle}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2 pl-3 text-start max-md:min-h-12"
          >
            <Chevron open={open} />
            {platform ? (
              <Server size={14} aria-hidden className="shrink-0 text-tx2" />
            ) : (
              <span className="size-2 shrink-0 rounded-full" style={{ background: toneVar('green') }} aria-hidden />
            )}
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 max-md:flex-col max-md:items-start">
              <span className="max-w-full min-w-0 truncate text-[14px] font-semibold" title={name}>
                {name}
              </span>
              {counts}
            </span>
          </button>
          <span className="shrink-0 max-md:hidden">{okAll}</span>
          {inboxHref ? (
            <Link
              to={inboxHref}
              aria-label={`Open the ${name} inbox`}
              title={`Only ${name}: the project's inbox`}
              data-testid="project-inbox-link"
              className="grid size-8 shrink-0 place-items-center rounded-md text-tx3 hover:bg-s3 hover:text-tx max-md:size-11"
            >
              <ArrowUpRight size={15} aria-hidden />
            </Link>
          ) : null}
        </div>
      )}
      {flat || bare || open ? (
        <div
          id={bodyId}
          className={
            flat
              ? 'flex min-w-0 flex-col gap-1'
              : bare
                ? 'flex min-w-0 flex-col [&>*:first-child]:border-t-0'
                : 'flex min-w-0 flex-col'
          }
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}

export function TaskGroupView({
  group,
  platform,
  open,
  onToggle,
  check = null,
  line = null,
  children,
}: {
  group: TaskGroup<InboxItem>;
  platform: boolean;
  /** Phones (VM-1631): the project's name — the head is one line "project · KEY title", the cards follow bare. */
  line?: string | null;
  open: boolean;
  onToggle: () => void;
  /** Selection mode (task VM-933): the head's checkbox. */
  check?: ReactNode;
  children: ReactNode;
}) {
  const count = group.needs.length + group.fyi.length;
  const bodyId = `inbox-task-${group.key}`;
  const task = group.task;
  // Simple mode (VM-2202): no queue statistics ("n items · oldest x") and no "Not tied to a task / project" heading;
  // the cards of such a group sit right under their project.
  const simple = useKitMode() === 'simple';
  if (line !== null) {
    return (
      <section
        aria-label={task ? `Task ${task.key}` : platform ? 'Not tied to a project' : 'Not tied to a task'}
        data-testid="inbox-task"
        data-group={group.key}
        className="min-w-0"
      >
        <div className="flex min-w-0 items-center">
          {check ? <span className="pl-1">{check}</span> : null}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={onToggle}
            className="flex min-h-11 w-full min-w-0 items-center gap-1.5 px-1 text-start text-[12px] text-tx2"
          >
            <span className="min-w-0 flex-1 truncate">
              <span className="font-semibold text-tx">{line}</span>
              {task ? (
                <>
                  {' · '}
                  <span className="font-mono">{task.key}</span> {task.title}
                </>
              ) : simple ? null : platform ? (
                ' · Not tied to a project'
              ) : (
                ' · Not tied to a task'
              )}
            </span>
            {simple ? null : (
              <span className="sr-only" data-testid="task-counts">
                {`${count} ${count === 1 ? 'item' : 'items'} · oldest ${ago(group.oldest).replace(/ ago$/, '')}`}
              </span>
            )}
            {open ? null : <span className="shrink-0 font-mono text-tx3">{count}</span>}
            <Chevron open={open} />
          </button>
        </div>
        {open ? (
          <div id={bodyId} className="flex min-w-0 flex-col gap-2 pb-2">
            {children}
          </div>
        ) : null}
      </section>
    );
  }
  if (simple && !task) {
    return (
      <section
        aria-label={platform ? 'Not tied to a project' : 'Not tied to a task'}
        data-testid="inbox-task"
        data-group={group.key}
        className="min-w-0 border-t border-bd"
      >
        <div id={bodyId} className="flex min-w-0 flex-col gap-2 px-3 py-3 max-md:px-2">
          {children}
        </div>
      </section>
    );
  }
  return (
    <section
      aria-label={task ? `Task ${task.key}` : platform ? 'Not tied to a project' : 'Not tied to a task'}
      data-testid="inbox-task"
      data-group={group.key}
      className="min-w-0 border-t border-bd"
    >
      <div className="flex min-w-0 items-center">
        {check ? <span className="pl-1">{check}</span> : null}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex min-h-10 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start hover:bg-s2 max-md:min-h-12 max-md:items-start max-md:py-2"
        >
          <Chevron open={open} />
          <span className="flex min-w-0 flex-1 items-center gap-2 max-md:flex-col max-md:items-start max-md:gap-0.5">
            <span className="flex max-w-full min-w-0 items-center gap-2">
              {task ? (
                <>
                  <span className="shrink-0 font-mono text-[12px] text-tx2">{task.key}</span>
                  <span
                    className="min-w-0 text-[13px] font-semibold break-words md:truncate max-md:line-clamp-2"
                    title={task.title}
                  >
                    {task.title}
                  </span>
                  <span className="shrink-0">
                    <StatusPill status={task.status} />
                  </span>
                </>
              ) : (
                <span className="text-[13px] text-tx2 italic">
                  {platform ? 'Not tied to a project' : 'Not tied to a task'}
                </span>
              )}
            </span>
            {simple ? null : (
              <span className="shrink-0 text-[12px] whitespace-nowrap text-tx3 md:ml-auto" data-testid="task-counts">
                {`${count} ${count === 1 ? 'item' : 'items'}`}
                <span className="font-mono">{` · oldest ${ago(group.oldest).replace(/ ago$/, '')}`}</span>
              </span>
            )}
          </span>
        </button>
      </div>
      {open ? (
        <div id={bodyId} className="flex min-w-0 flex-col gap-2 px-3 pb-3 max-md:px-2">
          {children}
        </div>
      ) : null}
    </section>
  );
}

/** The agent decisions of one task in one row: count, when they confirm themselves, Show / Hide, OK all n. */
export function FyiBundle({
  items,
  task,
  shown,
  onToggle,
  okAll,
}: {
  items: readonly InboxItem[];
  task: string | null;
  shown: boolean;
  onToggle: () => void;
  okAll: ReactNode;
}) {
  const soonest = items
    .map((i) => (i.status === 'open' ? i.auto_resolve_at : null))
    .filter((v): v is string => !!v)
    .sort()[0];
  const n = items.length;
  const simple = useKitMode() === 'simple';
  return (
    <div
      data-testid="fyi-bundle"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-bd bg-s1 px-3 py-2 max-md:rounded-xl"
    >
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-2 text-[13px]">
        <Lightbulb size={14} aria-hidden className="mt-0.5 shrink-0 text-tx3" />
        <span className="min-w-0 break-words">
          <span className="font-semibold">{`${n} agent ${n === 1 ? 'decision' : 'decisions'}`}</span>
          {task ? <span className="text-tx2">{` on ${task}`}</span> : null}
          {soonest ? (
            <span className="text-tx3">{` · ${simple ? "OK'd automatically" : n === 1 ? 'confirms itself' : 'confirm themselves'} in ${inText(soonest)}`}</span>
          ) : null}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2 max-md:w-full">
        <button
          type="button"
          aria-expanded={shown}
          onClick={onToggle}
          className="inline-flex h-7 items-center rounded-md border border-bd bg-s1 px-2.5 text-[12px] text-tx hover:bg-s2 max-md:h-11 max-md:flex-1 max-md:justify-center"
        >
          {shown ? 'Hide' : 'Show'}
        </button>
        <span className="max-md:flex max-md:flex-1 [&>button]:max-md:w-full [&>button]:max-md:justify-center">
          {okAll}
        </span>
      </span>
    </div>
  );
}
