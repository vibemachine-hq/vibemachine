/**
 * The phone status strip and Status sheet (design VM-1598 §1, task VM-1626): one 28 px line under the top bar, only
 * while something is unusual — coloured dots and short words, never wrapping, no buttons. Tapping it opens the Status
 * sheet with each item's full text and its action. Pages add their items (a project's running state, a chat's offline
 * node, a run's read-only state) through {@link usePageStatus}; the shell adds the connection, update and scheduler.
 */
import { ChevronRight } from 'lucide-react';
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { Link } from 'react-router';
import { Sheet } from './Sheet.js';
import { sortStatus, stripText, type StatusDetail, type StatusItem, type StatusTone } from './status.js';

/** One page's items and the components that show them in full in the sheet. */
export interface PageStatus {
  items: StatusItem[];
  details: Partial<Record<StatusDetail, ReactNode>>;
}

type Registry = { set: (owner: string, entry: MutableRefObject<PageStatus> | null) => void };

/** Set by the shell in the phone frame only: elsewhere pages keep their own banners and lines. */
export const StatusRegistry = createContext<Registry | null>(null);

/** Whether the phone frame's strip takes the page's status lines (the page then leaves them out). */
export function useStatusStripOn(): boolean {
  return useContext(StatusRegistry) !== null;
}

/** The shell's side: the pages' entries, re-rendered when one changes. */
export function useStatusRegistry(): [Registry, PageStatus[]] {
  const [entries, setEntries] = useState<Map<string, MutableRefObject<PageStatus>>>(() => new Map());
  const reg = useRef<Registry>({
    set: (owner, entry) =>
      setEntries((prev) => {
        const next = new Map(prev);
        if (entry) next.set(owner, entry);
        else next.delete(owner);
        return next;
      }),
  });
  return [reg.current, [...entries.values()].map((r) => r.current)];
}

/**
 * Puts a page's items into the strip while it is mounted. Returns whether the strip shows them (the phone frame):
 * then the page leaves out its own banner or line.
 */
export function usePageStatus(
  owner: string,
  items: StatusItem[],
  details: Partial<Record<StatusDetail, ReactNode>> = {},
): boolean {
  const reg = useContext(StatusRegistry);
  const ref = useRef<PageStatus>({ items, details });
  useEffect(() => {
    ref.current = { items, details };
  });
  const sig = JSON.stringify(
    items.map((i) => [
      i.key,
      i.tone,
      i.short,
      i.text,
      i.order,
      i.detail ?? null,
      i.action?.label ?? null,
      i.action?.kind === 'link' ? i.action.to : null,
    ]),
  );
  useEffect(() => {
    if (!reg) return;
    ref.current = { items, details };
    reg.set(owner, ref);
    return () => reg.set(owner, null);
    // The signature stands for the items; details and callbacks are read fresh from the ref.
  }, [reg, owner, sig]);
  return reg !== null;
}

const TONE: Record<StatusTone, string> = {
  red: 'var(--red)',
  yellow: 'var(--yellow)',
  blue: 'var(--blue)',
  green: 'var(--green)',
  gray: 'var(--tx3)',
};

function Dot({ tone }: { tone: StatusTone }) {
  return <span className="size-2 shrink-0 rounded-full" style={{ background: TONE[tone] }} aria-hidden="true" />;
}

/** The strip (nothing when all is usual) and its sheet. */
export function StatusStrip({
  items,
  details,
  onTurnOn,
  onReload,
  pending,
}: {
  items: StatusItem[];
  /** The full-view component of an item's `detail`, by item key. */
  details: Record<string, ReactNode>;
  onTurnOn: () => void;
  onReload: () => void;
  /** The scheduler switch is being set. */
  pending?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const sorted = sortStatus(items);
  if (sorted.length === 0) return null;
  const button =
    'inline-flex h-9 shrink-0 items-center rounded-md border border-bd px-3 text-[13px] font-semibold text-tx hover:bg-s2 disabled:opacity-50';
  return (
    <>
      <button
        type="button"
        data-testid="status-strip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Status: ${stripText(sorted)}`}
        onClick={() => setOpen(true)}
        className="flex h-7 w-full shrink-0 items-center gap-1 border-b border-bd bg-s1 pr-2 pl-3 text-start text-[12px] whitespace-nowrap text-tx2"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {sorted.map((it, i) => (
            <Fragment key={it.key}>
              {i > 0 ? (
                <span className="shrink-0 text-tx3" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span className="inline-flex shrink-0 items-center gap-1.5" data-status={it.key}>
                <Dot tone={it.tone} />
                {it.short}
              </span>
            </Fragment>
          ))}
        </span>
        <ChevronRight size={14} className="shrink-0 text-tx3" aria-hidden="true" />
      </button>
      {open ? (
        <Sheet title="Status" label="Status" onClose={() => setOpen(false)}>
          <ul className="flex flex-col">
            {sorted.map((it) => (
              <li
                key={it.key}
                data-status={it.key}
                className="flex min-w-0 flex-col gap-2 border-t border-bd/50 px-4 py-3 first:border-t-0"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <span className="mt-1.5">
                    <Dot tone={it.tone} />
                  </span>
                  {/* A page component that says it in full (with its own controls) replaces the text. */}
                  {details[it.key] ? (
                    <div className="min-w-0 flex-1 text-[14px] [overflow-wrap:anywhere]">{details[it.key]}</div>
                  ) : (
                    <p className="min-w-0 flex-1 text-[14px] [overflow-wrap:anywhere]">{it.text}</p>
                  )}
                  {it.action?.kind === 'turn-on' ? (
                    <button type="button" disabled={pending} onClick={onTurnOn} className={button}>
                      {it.action.label}
                    </button>
                  ) : it.action?.kind === 'reload' ? (
                    <button type="button" onClick={onReload} className={button}>
                      {it.action.label}
                    </button>
                  ) : it.action?.kind === 'link' ? (
                    <Link to={it.action.to} onClick={() => setOpen(false)} className={button}>
                      {it.action.label}
                    </Link>
                  ) : it.action?.kind === 'button' ? (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        if (it.action?.kind === 'button') it.action.onClick();
                      }}
                      className={button}
                    >
                      {it.action.label}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </Sheet>
      ) : null}
    </>
  );
}
