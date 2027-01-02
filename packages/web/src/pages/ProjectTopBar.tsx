/**
 * The phone frame of a project page (design VM-1598 `01-frame`, task VM-1625): one 48 px top bar — back · the
 * project's name with the current section and its count ("Board 39 ▾") · Needs you N · ⋮ — instead of the app bar,
 * the project's name row and the tab row. The title opens the Section sheet (the sections with their counts, then the
 * other projects); ⋮ opens the project menu sheet (Run now with its mode, Pause, Search, Rename, Pin, Copy link,
 * Project settings). Every target in the bar is at least 44 px.
 */
import type { Project } from '@vibem/shared';
import {
  ArrowLeft,
  BookOpen,
  Bot,
  ChevronDown,
  FileText,
  Images,
  Package,
  Inbox,
  MessageSquare,
  Link2,
  MoreVertical,
  Pause,
  Pencil,
  Pin,
  Play,
  Search,
  Settings,
  Brain,
  SquareKanban,
  SquareTerminal,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { PHONE_BAR_ROW, PhoneBar } from '../shell/phoneBar.js';
import { sidebarProjects, useOpenInboxByProject } from '../shell/SidebarProjects.js';
import { useCopied } from '../ui/clipboard.js';
import { recentProjects, usePinnedIds, usePins } from '../ui/pins.js';
import { resetMainScroll, riseIn } from '../ui/motion.js';
import { useProjects } from '../ui/projects.js';
import { SHEET_LABEL, SHEET_ROW, SHEET_ROW_ON, Sheet } from '../ui/Sheet.js';
import { START_RUN_LABEL, type StartMode } from './board/StartRun.js';
import { useHasBuilds } from './builds/buildQueries.js';
import { projectTabs, visibleTabs, type ProjectTabItem } from './ProjectPage.js';
import { useKitMode } from '../ui/simple.js';
import { useSimple } from '../ui/uiMode.js';
import { pauseChoices } from './pause-points/PausePoints.js';
import type { SectionExtra } from './sectionExtra.js';

/** The counts the bar and the Section sheet show (null = not loaded or nothing to say). */
export interface SectionCounts {
  openTasks: number | null;
  liveRuns: number | null;
  openInbox: number | null;
}

/** A section's count: the bar's short form ("39") and the sheet's ("39 open"); null when there is none. */
export function sectionCount(key: string, c: SectionCounts): { short: string; long: string } | null {
  if (key === 'board' && c.openTasks) return { short: String(c.openTasks), long: `${c.openTasks} open` };
  if (key === 'runs' && c.liveRuns) return { short: `${c.liveRuns} live`, long: `${c.liveRuns} live` };
  return null;
}

/**
 * Where the bar's back arrow leads from a project path (`rest` after the slug): a run back to Runs, a task page back
 * to the Board, a pipeline back to Automation, a section to the projects list.
 */
export function backTarget(slug: string, rest: string): { to: string; label: string } {
  const base = `/projects/${encodeURIComponent(slug)}`;
  const [head = '', sub = ''] = rest.split('/');
  if ((head === 'runs' || head === 'chats') && sub) {
    return head === 'runs'
      ? { to: `${base}/runs`, label: 'Back to Runs' }
      : { to: `${base}/chats`, label: 'Back to Chats' };
  }
  if (head === 'tasks' && sub) return { to: `${base}/board`, label: 'Back to the Board' };
  if (head === 'automation' && sub) return { to: `${base}/automation`, label: 'Back to Automation' };
  return { to: '/projects', label: 'Back to projects' };
}

/**
 * Where a project in the Section sheet's "Other projects" opens: the same section when that project has it (same
 * kind), else its first one.
 */
export function switchTarget(
  to: Pick<Project, 'slug' | 'kind'>,
  from: Project['kind'],
  current: ProjectTabItem,
): string {
  const base = `/projects/${encodeURIComponent(to.slug)}`;
  return to.kind === from ? `${base}/${current.to}` : base;
}

const ICONS: Record<string, LucideIcon> = {
  controller: Bot,
  board: SquareKanban,
  runs: Play,
  gallery: Images,
  builds: Package,
  workbench: SquareTerminal,
  memory: Brain,
  automation: Workflow,
  settings: Settings,
  chats: MessageSquare,
  runbooks: BookOpen,
  terminal: SquareTerminal,
};

const ICON_BUTTON = 'flex size-11 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx';

export function ProjectPhoneBar({
  project,
  current,
  rest,
  counts,
  state,
  draft,
  menu,
  extra = null,
}: {
  project: Project;
  current: ProjectTabItem;
  rest: string;
  counts: SectionCounts;
  /** The section's own rows in the sheet and its subtitle (the Controller's conversations, VM-1632). */
  extra?: SectionExtra | null;
  /** The project's state when it is not the usual "active" (paused, draining, dormant), shown after the section. */
  state: string | null;
  /** A section's "unsent draft" dot (Controller, Chat). */
  draft: (item: ProjectTabItem) => ReactNode;
  /** The ⋮ sheet's body; `close` closes the sheet. */
  menu: (close: () => void) => ReactNode;
}) {
  const [sheet, setSheet] = useState<'sections' | 'menu' | null>(null);
  const back = backTarget(project.slug, rest);
  const count = sectionCount(current.key, counts);
  const close = () => setSheet(null);
  // A section switch is visible in the bar (VM-1776): the section's name rises in when it changes.
  const label = useRef<HTMLSpanElement>(null);
  const shown = useRef(current.key);
  useLayoutEffect(() => {
    if (shown.current === current.key) return;
    shown.current = current.key;
    riseIn(label.current);
  }, [current.key]);
  return (
    <>
      <PhoneBar>
        <div className={PHONE_BAR_ROW} data-testid="project-head">
          <Link to={back.to} aria-label={back.label} title={back.label} className={ICON_BUTTON}>
            <ArrowLeft size={20} strokeWidth={1.8} aria-hidden="true" />
          </Link>
          <h1 className="sr-only">{`${project.name} · ${current.label}`}</h1>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={sheet === 'sections'}
            aria-label={`${project.name}: ${current.label}${count ? ` ${count.long}` : ''}${state ? `, ${state}` : ''}. Switch section or project`}
            onClick={() => setSheet('sections')}
            className="flex h-11 min-w-0 flex-1 flex-col justify-center rounded-md px-1 text-start leading-tight hover:bg-s2"
          >
            <span className="truncate text-[15px] font-[650]" title={project.name}>
              {project.name}
            </span>
            <span ref={label} className="flex min-w-0 items-center gap-1 text-[12px] whitespace-nowrap text-tx2">
              <span className="truncate font-semibold text-tx" data-testid="project-section">
                {extra?.subtitle ?? current.label}
              </span>
              {draft(current)}
              {count ? <span className="font-mono text-tx3">{count.short}</span> : null}
              {state ? <span className="truncate text-yellow">· {state}</span> : null}
              <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
            </span>
          </button>
          {counts.openInbox ? (
            <Link
              to={`/inbox?project=${encodeURIComponent(project.slug)}`}
              aria-label={`Needs you: ${counts.openInbox} open inbox item${counts.openInbox === 1 ? '' : 's'}`}
              title="Open inbox items of this project"
              // A 44 px target around the artboard's 32 px outlined pill.
              className="flex h-11 min-w-11 shrink-0 items-center justify-center rounded-md px-0.5"
            >
              <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-ac px-2.5 font-mono text-[12px] font-semibold text-ac">
                <Inbox size={14} aria-hidden="true" />
                {counts.openInbox}
              </span>
            </Link>
          ) : null}
          <button
            type="button"
            aria-label="Project menu"
            aria-haspopup="dialog"
            aria-expanded={sheet === 'menu'}
            onClick={() => setSheet('menu')}
            className={ICON_BUTTON}
          >
            <MoreVertical size={18} aria-hidden="true" />
          </button>
        </div>
      </PhoneBar>
      {sheet === 'sections' ? (
        <SectionSheet project={project} current={current} counts={counts} draft={draft} extra={extra} onClose={close} />
      ) : null}
      {sheet === 'menu' ? (
        <Sheet
          title={project.name}
          aside={<span className="font-mono text-[12px] text-tx3">{project.slug}</span>}
          label="Project menu"
          onClose={close}
        >
          {menu(close)}
        </Sheet>
      ) : null}
    </>
  );
}

/** The bar while the project loads (VM-2815): back and the title from the start, in the same places; no menus yet. */
export function ProjectPhoneBarLoading({ slug, rest, section }: { slug: string; rest: string; section: string }) {
  const back = backTarget(slug, rest);
  return (
    <PhoneBar>
      <div className={PHONE_BAR_ROW} data-testid="project-head">
        <Link to={back.to} aria-label={back.label} title={back.label} className={ICON_BUTTON}>
          <ArrowLeft size={20} strokeWidth={1.8} aria-hidden="true" />
        </Link>
        <h1 className="sr-only">{`${slug} · ${section}`}</h1>
        <div aria-hidden="true" className="flex h-11 min-w-0 flex-1 flex-col justify-center px-1 leading-tight">
          <span className="truncate text-[15px] font-[650]">{slug}</span>
          <span className="truncate text-[12px] font-semibold">{section}</span>
        </div>
      </div>
    </PhoneBar>
  );
}

/** Section sheet (design VM-1598 Q1): the project's sections with their counts, then a switch to other projects. */
function SectionSheet({
  project,
  current,
  counts,
  draft,
  extra,
  onClose,
}: {
  project: Project;
  current: ProjectTabItem;
  counts: SectionCounts;
  draft: (item: ProjectTabItem) => ReactNode;
  extra: SectionExtra | null;
  onClose: () => void;
}) {
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const projects = useProjects();
  const pinned = usePinnedIds();
  const inbox = useOpenInboxByProject();
  const [recent] = useState(() => recentProjects());
  const list = projects.data ?? [];
  const others = (() => {
    const { pinned: p, items } = sidebarProjects(list, [], 8, null, { pinned, recent });
    return [...p, ...items].filter((x) => x.id !== project.id).slice(0, 8);
  })();
  const kindOf = new Map(list.map((p) => [p.id, p.kind]));
  const simple = useSimple();
  const hasBuilds = useHasBuilds(project.id, simple && project.kind !== 'workshop');
  return (
    <Sheet
      title={project.name}
      aside={
        <Link to="/projects" onClick={onClose} className="text-blue hover:underline">
          All projects
        </Link>
      }
      label="Sections"
      onClose={onClose}
    >
      {extra ? (
        <nav aria-label={extra.label}>
          <div className={SHEET_LABEL}>{extra.label}</div>
          {extra.body(onClose)}
          <div className={SHEET_LABEL}>Sections</div>
        </nav>
      ) : null}
      <nav aria-label="Project sections">
        {visibleTabs(projectTabs(project.kind), project.kind, simple, current.key, hasBuilds).map((t) => {
          const Icon = t.key === 'workbench' && project.kind === 'workshop' ? FileText : (ICONS[t.key] ?? SquareKanban);
          const on = t.key === current.key;
          const c = sectionCount(t.key, counts);
          return (
            <Link
              key={t.key}
              to={`${base}/${t.to}`}
              onClick={() => {
                // Another section opens at the top (VM-1776).
                if (!on) resetMainScroll();
                onClose();
              }}
              aria-current={on ? 'page' : undefined}
              className={`${SHEET_ROW} ${on ? SHEET_ROW_ON : ''}`}
            >
              <Icon
                size={18}
                strokeWidth={1.8}
                className={`shrink-0 ${on ? 'text-ac' : 'text-tx2'}`}
                aria-hidden="true"
              />
              <span className="min-w-0 truncate">{t.label}</span>
              {draft(t)}
              {c ? (
                <span className={`ml-auto font-mono text-[12px] ${t.key === 'runs' ? 'text-green' : 'text-tx3'}`}>
                  {c.long}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
      {others.length ? (
        <nav aria-label="Other projects">
          <div className={SHEET_LABEL}>Other projects</div>
          {others.map((p) => {
            const n = inbox.data?.[p.id] ?? 0;
            return (
              <Link
                key={p.id}
                to={switchTarget({ slug: p.slug, kind: kindOf.get(p.id) ?? 'product' }, project.kind, current)}
                onClick={onClose}
                className={SHEET_ROW}
              >
                <span
                  className={`size-2 shrink-0 rounded-full ${p.dot === 'yellow' ? 'bg-yellow' : p.dot === 'green' ? 'bg-green' : 'bg-tx3'}`}
                  aria-hidden="true"
                />
                <span className="min-w-0 truncate">{p.name}</span>
                {n ? <span className="ml-auto shrink-0 font-mono text-[12px] text-ac">{n} needs you</span> : null}
              </Link>
            );
          })}
        </nav>
      ) : null}
    </Sheet>
  );
}

/** Run now in the project menu: null where a project has none (workshops). */
export interface MenuRun {
  disabled: boolean;
  /** Why it is disabled, shown under the buttons. */
  reason?: string | undefined;
  modes: readonly { mode: StartMode; label: string; hint: string }[];
  onRun: (mode: StartMode) => void;
  /** Start a run…; null in simple mode (VM-1779: no placement). */
  onChoose: (() => void) | null;
}

/** Pause / Resume in the project menu: null where there is none. */
export interface MenuPause {
  /** Not active: the button turns it active again (paused, archived or done, VM-2099). */
  paused: boolean;
  /** Resume, Unarchive or Reopen. */
  resumeLabel?: string;
  disabled: boolean;
  draining: boolean;
  onPause: () => void;
  onAfterCycle: () => void;
  /** Offered instead of Pause after cycle while the project drains (VM-3195). */
  onCancelDrain: () => void;
  onResume: () => void;
}

/**
 * The project menu sheet's body (design VM-1598 "Project menu (⋮)"): Run now ▾ and Pause ▾ as big buttons — each opens
 * its choices in the sheet (every mode and "Start a run…"; Pause now / Pause after cycle) — then Search,
 * Rename…, Pin, Copy link and Project settings as rows.
 */
export function ProjectMenuBody({
  project,
  close,
  run,
  pause,
  onRename,
  extra,
}: {
  project: Project;
  close: () => void;
  run: MenuRun | null;
  pause: MenuPause | null;
  /** Null = no Rename (a project in the trash). */
  onRename: (() => void) | null;
  /** More buttons in the action row (a workshop's Promote…). */
  extra?: ReactNode;
}) {
  const [view, setView] = useState<'main' | 'run' | 'pause'>('main');
  const [copied, copy] = useCopied();
  const pauseWords = pauseChoices(useKitMode() === 'simple', pause?.draining ?? false);
  const pins = usePins();
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const pinnable = project.status === 'active' || project.status === 'paused' || project.status === 'done';
  const pinned = pins.isPinned(project.id);
  const act = (f: () => void) => () => {
    close();
    f();
  };
  const backRow = (label: string) => (
    <button type="button" className={`${SHEET_ROW} text-tx2`} onClick={() => setView('main')}>
      <ArrowLeft size={18} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
      <span className="font-semibold text-tx">{label}</span>
    </button>
  );
  const choice = (label: string, hint: string, onClick: () => void, disabled = false) => (
    <button
      key={label}
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`${SHEET_ROW} flex-col items-start justify-center gap-0 py-1.5 disabled:opacity-50`}
    >
      <span className="font-semibold">{label}</span>
      <span className="text-[12px] text-tx3">{hint}</span>
    </button>
  );
  if (view === 'run' && run) {
    return (
      <>
        {backRow('Run now')}
        <div role="menu" aria-label="Run now">
          {run.modes.map((m) =>
            choice(
              m.label,
              m.hint,
              act(() => run.onRun(m.mode)),
            ),
          )}
          {run.onChoose ? choice(START_RUN_LABEL, 'choose mode, task and node', act(run.onChoose)) : null}
        </div>
      </>
    );
  }
  if (view === 'pause' && pause) {
    return (
      <>
        {backRow('Pause')}
        <div role="menu" aria-label="Pause">
          {choice(pauseWords.now.label, pauseWords.now.hint, act(pause.onPause))}
          {choice(
            pauseWords.after.label,
            pauseWords.after.hint,
            act(pause.draining ? pause.onCancelDrain : pause.onAfterCycle),
          )}
        </div>
      </>
    );
  }
  const button =
    'inline-flex h-11 items-center justify-center gap-1.5 rounded-md border border-bd px-3 text-[14px] text-tx hover:bg-s2 disabled:opacity-50';
  return (
    <>
      {run || pause || extra ? (
        <div className="flex flex-col gap-1.5 px-4 pb-2">
          <div className="flex gap-2">
            {run ? (
              <button
                type="button"
                aria-haspopup="menu"
                disabled={run.disabled}
                title={run.reason}
                onClick={() => setView('run')}
                className="inline-flex h-11 flex-1 items-center justify-center gap-1.5 rounded-md bg-ac px-3 text-[14px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50"
              >
                <Play size={15} aria-hidden="true" />
                Run now
                <ChevronDown size={15} aria-hidden="true" />
              </button>
            ) : null}
            {pause?.paused ? (
              <button type="button" disabled={pause.disabled} onClick={act(pause.onResume)} className={button}>
                <Play size={15} aria-hidden="true" /> {pause.resumeLabel ?? 'Resume'}
              </button>
            ) : pause ? (
              <button
                type="button"
                aria-haspopup="menu"
                disabled={pause.disabled}
                onClick={() => setView('pause')}
                className={button}
              >
                <Pause size={15} aria-hidden="true" /> Pause
                <ChevronDown size={15} aria-hidden="true" />
              </button>
            ) : null}
            {extra}
          </div>
          {run?.disabled && run.reason ? <p className="text-[12px] text-tx3">{run.reason}</p> : null}
        </div>
      ) : null}
      <Link to="/search" onClick={close} className={SHEET_ROW}>
        <Search size={18} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" /> Search
      </Link>
      {onRename ? (
        <button type="button" onClick={act(onRename)} className={SHEET_ROW}>
          <Pencil size={18} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" /> Rename…
        </button>
      ) : null}
      {pinnable ? (
        <button type="button" aria-pressed={pinned} onClick={act(() => pins.toggle(project.id))} className={SHEET_ROW}>
          <Pin size={18} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" />
          {pinned ? 'Unpin from the sidebar' : 'Pin to the sidebar'}
        </button>
      ) : null}
      <button type="button" onClick={() => copy(`${location.origin}${base}`)} className={SHEET_ROW}>
        <Link2 size={18} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" />
        <span className="flex-1">{copied ? 'Copied' : 'Copy link'}</span>
      </button>
      <Link to={`${base}/settings`} onClick={close} className={SHEET_ROW}>
        <Settings size={18} strokeWidth={1.8} className="shrink-0 text-tx2" aria-hidden="true" /> Project settings
      </Link>
    </>
  );
}
