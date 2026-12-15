/**
 * Task keys in rendered text as live links (task VM-159): `TaskKeyText` splits a text run into plain text and
 * `TaskRef`s; a `TaskRef` stays plain text until the batch lookup says the task exists, then links to the task drawer
 * (`/projects/<slug>/board?task=KEY`) and shows a preview popover — on hover (desktop, short delay), on focus
 * (keyboard; Esc closes) and on the first tap (touch; the second tap opens the drawer).
 */
import type { TaskPreview } from '@vibem/shared';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useInRouterContext, useNavigate } from 'react-router';
import { api } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { useCopied } from './clipboard.js';
import { ago, fullTime } from './format.js';
import { Pill, StatusPill } from './kit.js';
import { createTaskRefStore, splitTaskKeys, type TaskRefStore } from './taskKeys.js';

/** The page-wide store: every renderer's keys share one cache and one batch request. */
export const taskRefs: TaskRefStore = createTaskRefStore({
  fetch: async (keys) => (await api.ops.lookupTasks({ query: { keys: keys.join(',') } })).items as TaskPreview[],
});

const HOVER_OPEN_MS = 350;
const HOVER_CLOSE_MS = 200;
const PRIORITY_TONE = ['red', 'ac', 'tx2', 'tx3'] as const;

/** The preview of a key once resolved: undefined while unknown/loading, null when there is no such task. */
export function useTaskPreview(key: string, store: TaskRefStore = taskRefs): TaskPreview | null | undefined {
  // The UI renders on the client only; the server snapshot is the same store (tests prime it and render to a string).
  const read = () => store.get(key);
  const entry = useSyncExternalStore(store.subscribe, read, read);
  useEffect(() => store.want([key]), [key, store]);
  return entry?.preview;
}

/** Plain text with task keys as `TaskRef`s (unknown keys stay text). */
export function TaskKeyText({ text }: { text: string }): ReactNode {
  const parts = splitTaskKeys(text);
  if (parts.length === 1 && typeof parts[0] === 'string') return parts[0];
  return parts.map((p, i) => (typeof p === 'string' ? p : <TaskRef key={i} taskKey={p.key} />));
}

export function taskHref(p: Pick<TaskPreview, 'project_slug' | 'key'>): string {
  return `/projects/${encodeURIComponent(p.project_slug)}/board?task=${encodeURIComponent(p.key)}`;
}

/** One task key: text until resolved, then a link with the preview popover. */
export function TaskRef({ taskKey }: { taskKey: string }) {
  const preview = useTaskPreview(taskKey);
  const inRouter = useInRouterContext();
  if (!preview) return <>{taskKey}</>;
  return inRouter ? (
    <RoutedTaskLink preview={preview} label={taskKey} />
  ) : (
    <TaskLink preview={preview} label={taskKey} />
  );
}

function RoutedTaskLink(props: { preview: TaskPreview; label: string }) {
  const navigate = useNavigate();
  return <TaskLink {...props} navigate={navigate} />;
}

function TaskLink({
  preview,
  label,
  navigate,
}: {
  preview: TaskPreview;
  label: string;
  navigate?: (to: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLAnchorElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touch = useRef(false);
  const refocus = useRef(false);
  const popId = useId();
  const href = taskHref(preview);

  const later = useCallback((fn: () => void, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(fn, ms);
  }, []);
  const show = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(true);
  }, []);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  const go = () => {
    hide();
    if (navigate) navigate(href);
    else window.location.assign(href);
  };

  return (
    <>
      <a
        ref={anchor}
        href={href}
        data-task-ref={preview.key}
        aria-describedby={open ? popId : undefined}
        className="rounded-sm text-blue underline decoration-blue/40 decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-blue"
        onPointerDown={(e) => {
          touch.current = e.pointerType === 'touch' || e.pointerType === 'pen';
        }}
        onMouseEnter={() => {
          if (!touch.current) later(() => setOpen(true), HOVER_OPEN_MS);
        }}
        onMouseLeave={() => {
          if (!touch.current) later(() => setOpen(false), HOVER_CLOSE_MS);
        }}
        onFocus={() => {
          if (!touch.current && !refocus.current) show();
        }}
        onBlur={(e) => {
          const to = e.relatedTarget as Node | null;
          if (!to || !document.getElementById(popId)?.contains(to)) later(() => setOpen(false), HOVER_CLOSE_MS);
        }}
        onClick={(e) => {
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          // Touch: the first tap previews, the second opens.
          if (touch.current && !open) show();
          else go();
        }}
      >
        {label}
      </a>
      {open ? (
        <TaskPopover
          id={popId}
          preview={preview}
          anchor={anchor}
          onOpen={go}
          onClose={() => {
            // Focus inside the popover goes back to the key (without opening the popover again).
            const inside = document.getElementById(popId)?.contains(document.activeElement) ?? false;
            hide();
            refocus.current = true;
            if (inside) anchor.current?.focus();
            refocus.current = false;
          }}
          onEnter={() => clearTimeout(timer.current)}
          onLeave={() => {
            if (!touch.current) later(() => setOpen(false), HOVER_CLOSE_MS);
          }}
        />
      ) : null}
    </>
  );
}

const POP_WIDTH = 320;
const MARGIN = 8;

/** Where the popover goes: below the key (above when it does not fit), inside the viewport. */
export function popoverPlace(
  rect: { left: number; top: number; bottom: number },
  size: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number; width: number } {
  const width = Math.min(POP_WIDTH, view.width - 2 * MARGIN);
  const left = Math.max(MARGIN, Math.min(rect.left, view.width - width - MARGIN));
  const below = rect.bottom + 6;
  const above = rect.top - 6 - size.height;
  const top = below + size.height <= view.height - MARGIN || above < MARGIN ? below : above;
  return { left, top: Math.max(MARGIN, top), width };
}

function TaskPopover({
  id,
  preview: p,
  anchor,
  onOpen,
  onClose,
  onEnter,
  onLeave,
}: {
  id: string;
  preview: TaskPreview;
  anchor: React.RefObject<HTMLAnchorElement | null>;
  onOpen: () => void;
  onClose: () => void;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number } | null>(null);
  const [copied, copy] = useCopied();

  useLayoutEffect(() => {
    const update = () => {
      const a = anchor.current?.getBoundingClientRect();
      if (!a) return;
      const h = box.current?.offsetHeight ?? 180;
      setPlace(popoverPlace(a, { width: POP_WIDTH, height: h }, { width: innerWidth, height: innerHeight }));
    };
    update();
    addEventListener('resize', update);
    addEventListener('scroll', update, true);
    return () => {
      removeEventListener('resize', update);
      removeEventListener('scroll', update, true);
    };
  }, [anchor]);

  useEffect(() => {
    // Capture phase: Esc closes only the popover, not a drawer or dialog around the text.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    addEventListener('keydown', key, true);
    addEventListener('pointerdown', down);
    return () => {
      removeEventListener('keydown', key, true);
      removeEventListener('pointerdown', down);
    };
  }, [anchor, onClose]);

  const tone = PRIORITY_TONE[Math.max(0, Math.min(3, p.priority))]!;
  return createPortal(
    <div
      ref={box}
      id={id}
      role="tooltip"
      aria-label={`${p.key} ${p.title}`}
      data-task-popover={p.key}
      data-row-stop=""
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      // React events bubble through the portal: a click here must not reach a clickable row around the key.
      onClick={(e) => e.stopPropagation()}
      style={
        place ? { left: place.left, top: place.top, width: place.width } : { left: -9999, top: 0, width: POP_WIDTH }
      }
      className="fixed z-50 flex flex-col gap-2 rounded-lg border border-bd bg-s1 p-3 text-start text-[13px] font-normal whitespace-normal text-tx shadow-xl"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[12px] font-semibold text-tx2">{p.key}</span>
        <StatusPill status={p.status} />
        <Pill tone={tone} mono>
          P{p.priority}
        </Pill>
        <Pill tone="gray">{p.type}</Pill>
      </div>
      <div className="text-[14px] leading-snug font-semibold [overflow-wrap:anywhere]">{p.title}</div>
      {p.excerpt ? (
        <p className="line-clamp-3 text-[12px] whitespace-pre-line text-tx2 [overflow-wrap:anywhere]">{p.excerpt}</p>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx3">
        {p.milestone ? (
          <span className="min-w-0 truncate" title={p.milestone.title}>
            {p.milestone.key} · {p.milestone.title}
          </span>
        ) : null}
        {p.run_id ? <span className="font-mono">run {p.run_id.slice(-8).toLowerCase()}</span> : null}
        <span title={fullTime(p.updated_at)}>updated {ago(p.updated_at)}</span>
      </div>
      <div className="flex gap-2">
        <Button kind="primary" onClick={onOpen}>
          Open
        </Button>
        <Button onClick={() => copy(p.key)}>{copied ? 'Copied' : 'Copy key'}</Button>
      </div>
    </div>,
    document.body,
  );
}
