/**
 * Shared UI primitives (DESIGN §4): pills, cards, KPI, resource meter, chips, empty states. Colours come from the
 * theme tokens only (styles.css); pills are text on a 14 % tint of their colour, so they read in both themes.
 */
import type { ReactNode } from 'react';
import { errorField } from '../lib/api.js';
import type { UiMode } from '@vibem/shared';
import { plainTerm, useErrorText, useKitMode } from './simple.js';

export type Tone = 'gray' | 'tx2' | 'tx3' | 'blue' | 'yellow' | 'teal' | 'green' | 'red' | 'ac';

const VAR: Record<Tone, string> = {
  gray: 'var(--gray)',
  tx2: 'var(--tx2)',
  tx3: 'var(--tx3)',
  blue: 'var(--blue)',
  yellow: 'var(--yellow)',
  teal: 'var(--teal)',
  green: 'var(--green)',
  red: 'var(--red)',
  ac: 'var(--ac)',
};

export function toneVar(tone: Tone): string {
  return VAR[tone];
}

/** Small rounded label: text in the tone colour on a 14 % tint. `mono` for modes and keys. */
/** DESIGN §4 Pill: 20 px, fully rounded (artboards; task 387). Tags and counters keep their 4 px corners. */
export function Pill({
  tone = 'gray',
  mono = false,
  children,
  title,
  wrap = false,
}: {
  tone?: Tone;
  mono?: boolean;
  children: ReactNode;
  title?: string;
  /** Long text wraps inside a narrow cell instead of running past it (task 365). */
  wrap?: boolean;
}) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-full px-2 text-[11px] leading-[20px] font-semibold ${wrap ? 'max-w-full min-w-0 whitespace-normal [overflow-wrap:anywhere]' : 'shrink-0 whitespace-nowrap'} ${mono ? 'font-mono' : ''}`}
      style={{ color: VAR[tone], background: `color-mix(in srgb, ${VAR[tone]} 14%, transparent)` }}
    >
      {children}
    </span>
  );
}

/** Run / task / job / node status colours (DESIGN §4 StatusPill). */
export function statusTone(status: string): Tone {
  switch (status) {
    case 'running':
    case 'in_progress':
    case 'starting':
      return 'blue';
    case 'review':
    case 'paused':
      return 'yellow';
    case 'verified':
      return 'teal';
    case 'done':
    case 'succeeded':
    case 'online':
    case 'answered':
    case 'ok':
    case 'active':
      return 'green';
    case 'failed':
    case 'offline':
    case 'killed':
    case 'lost': // a run lost with its node is a failure, not a quiet end (VM-400)
    case 'limited': // DESIGN §2: red = urgent, failed, limited, destructive (VM-377)
      return 'red';
    case 'blocked':
    case 'stopping':
    case 'draining':
    case 'cordoned':
      return 'ac';
    case 'queued':
    case 'ready':
    case 'waiting':
    case 'open':
      return 'tx2';
    default:
      return 'gray';
  }
}

/**
 * Where and as whom a run executes (SPEC §3.4, task 467): `host` for a systemd unit on the node (weaker isolation),
 * `root` for root runs. Nothing for the usual container run as a user.
 */
export function RunPlacePills({
  run,
}: {
  run: {
    runtime?: string;
    as_root: boolean;
    full_access?: boolean | undefined;
    test_role?: 'gate' | 'tasks' | null | undefined;
  };
}) {
  return (
    <>
      {run.full_access ? <FullAccessPill /> : null}
      {/* Parallel test sessions (VM-657): the pass's gate session runs the full quality gate. */}
      {run.test_role === 'gate' ? (
        <Pill tone="teal" mono title="Gate session: runs this pass's full quality gate; other test runs verify only">
          gate
        </Pill>
      ) : null}
      {run.runtime === 'host' ? (
        <Pill tone="blue" mono title="Runs directly on the node (systemd unit), not in a container">
          host
        </Pill>
      ) : null}
      {run.as_root ? (
        <Pill tone="yellow" mono title="Runs as root">
          root
        </Pill>
      ) : null}
    </>
  );
}

/**
 * Full machine access (decision 67, task VM-36): the loud badge on the project, the node and every run. `what` says
 * where it shows (title text).
 */
export function FullAccessPill({ what = 'run' }: { what?: 'run' | 'project' | 'node' }) {
  const title = {
    run: 'Full machine access: sudo on the host, or container root with default capabilities',
    project: 'Full machine access: every run of this project gets sudo/root and every action is allowed',
    node: 'Full machine access allowed: projects with the mode may run here with sudo/root',
  }[what];
  return (
    <Pill tone="red" mono title={title}>
      full access
    </Pill>
  );
}

/** The owner allowed test machines on the node (setting `runtime.allow_test_machines`, tasks VM-534/VM-664). */
export function allowsTestMachines(n: { effective_settings?: Record<string, unknown> | undefined }): boolean {
  return n.effective_settings?.['runtime.allow_test_machines'] === true;
}

/** The owner allowed full machine access on the node (setting `runtime.allow_full_access`, task VM-36). */
export function allowsFullAccess(n: { effective_settings?: Record<string, unknown> | undefined }): boolean {
  return n.effective_settings?.['runtime.allow_full_access'] === true;
}

export function StatusPill({ status }: { status: string }) {
  return <Pill tone={statusTone(status)}>{status.replace(/_/g, ' ')}</Pill>;
}

/**
 * A run's status: an `idle` session is shown as **sleeping** everywhere (SPEC §controller sessions, VM-957, VM-1260).
 * Simple mode (VM-2203) uses the kit's plain words: sleeping → idle, stopped → ended.
 */
export function RunStatusPill({ status }: { status: string }) {
  const mode = useKitMode();
  return <Pill tone={status === 'idle' ? 'gray' : statusTone(status)}>{runStatusWord(status, mode)}</Pill>;
}

/** The word {@link RunStatusPill} shows, for places that take text only (an `<option>`). */
export function runStatusWord(status: string, mode: UiMode): string {
  if (status === 'idle') return plainTerm('sleeping', mode);
  if (status === 'stopped') return plainTerm('stopped', mode);
  return status.replace(/_/g, ' ');
}

/** Node state (task 383): `ready` is green here — a task's `ready` stays neutral in `StatusPill`. */
export function NodeStatePill({ state }: { state: string }) {
  return <Pill tone={state === 'ready' ? 'green' : state === 'unreachable' ? 'red' : statusTone(state)}>{state}</Pill>;
}

/**
 * Run mode: dev blue, test yellow, merge teal, controller/chat gray. Expert mode shows the mode token in mono; simple
 * mode its plain word (Build, Check, Merge in; VM-2197) in the normal font.
 */
export function ModePill({ mode }: { mode: string }) {
  const tone: Tone = mode === 'dev' ? 'blue' : mode === 'test' ? 'yellow' : mode === 'merge' ? 'teal' : 'gray';
  const simple = useKitMode() === 'simple';
  return (
    <Pill tone={tone} mono={!simple}>
      {simple ? plainTerm(mode, 'simple') : mode}
    </Pill>
  );
}

export function Card({ children, className = '', id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={`min-w-0 rounded-lg border border-bd bg-s1 ${className}`}>
      {children}
    </section>
  );
}

/**
 * One line of a card of occasional actions (VM-2778): what it does and its button; `children` hold the open dialog.
 */
export function ActionRow({
  title,
  text,
  action,
  children,
}: {
  title: string;
  text: ReactNode;
  action: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-[13px]">
      <div className="min-w-0 flex-1 basis-[220px]">
        <p className="font-[600] text-tx">{title}</p>
        <p className="text-tx2">{text}</p>
      </div>
      {action}
      {children}
    </div>
  );
}

/** Card header: title, optional right side (links, counters). */
export function CardHeader({
  title,
  right,
  wrap = false,
  phone,
}: {
  title: ReactNode;
  right?: ReactNode;
  /**
   * A card that is the whole section of a page whose phone layout names the section already (VM-2779): on phones
   * `untitled` leaves the title out and keeps the right part, `hidden` leaves the whole header out.
   */
  phone?: 'untitled' | 'hidden' | undefined;
  /** The right part wraps below the title when both do not fit, instead of cutting the title (VM-763). */
  wrap?: boolean;
}) {
  return (
    <header
      className={`flex min-h-11 items-center justify-between gap-3 border-b border-bd px-4 py-2 ${wrap ? 'flex-wrap gap-y-2' : ''} ${phone === 'hidden' ? 'max-md:hidden' : ''}`}
    >
      {/* overflow: clip with a margin keeps the ellipsis but not the phone touch area of a glossary term (VM-1879); unlike
          hidden it leaves the automatic minimum width, so a long title needs min-w-0 to stay in the card (VM-3140). */}
      <h2
        className={`min-w-0 truncate text-[13px] font-[650] max-md:[overflow:clip] max-md:[overflow-clip-margin:13px] ${phone === 'untitled' ? 'max-md:hidden' : ''}`}
      >
        {title}
      </h2>
      {right ? (
        // Wrapped below the title, the right part stays within the row: long text breaks there (VM-1828).
        <div className={`flex shrink-0 items-center gap-2 text-[12px] text-tx2 ${wrap ? 'max-w-full min-w-0' : ''}`}>
          {right}
        </div>
      ) : null}
    </header>
  );
}

/** KPI tile: label, mono 24 px value, sub line. */
export function Kpi({
  label,
  value,
  sub,
  wrap = false,
  delta,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  /** The sub line may wrap to two lines instead of being cut (a breakdown that must stay readable, VM-366). */
  wrap?: boolean;
  /** The change vs a previous period, beside the value (Usage page, VM-1012). */
  delta?: ReactNode;
}) {
  return (
    <Card className="px-4 py-3">
      <div className="truncate text-[12px] text-tx2">{label}</div>
      {delta ? (
        <div className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-mono text-[24px] leading-8 font-semibold">{value}</span>
          {delta}
        </div>
      ) : (
        <div className="mt-0.5 font-mono text-[24px] leading-8 font-semibold">{value}</div>
      )}
      {sub ? <div className={`${wrap ? 'line-clamp-2' : 'truncate'} text-[12px] text-tx3`}>{sub}</div> : null}
    </Card>
  );
}

/** Label + 6 px bar + value (CPU blue, RAM teal, temperature green → yellow → red). */
export function ResourceMeter({
  label,
  pct,
  value,
  tone = 'blue',
  color,
  tick = null,
  tickTitle,
}: {
  label: string;
  pct: number | null;
  value: ReactNode;
  tone?: Tone;
  /** A CSS colour for the bar instead of the tone (an account's colour, task VM-348). */
  color?: string | undefined;
  /** A marker on the bar (e.g. a run's resource request between used and limit, task 394), in percent. */
  tick?: number | null;
  tickTitle?: string;
}) {
  const p = pct === null || !Number.isFinite(pct) ? 0 : Math.max(0, Math.min(100, pct));
  const t = tick === null || !Number.isFinite(tick) ? null : Math.max(0, Math.min(100, tick));
  return (
    <div className="grid grid-cols-[44px_1fr_auto] items-center gap-2 text-[12px]">
      <span className="text-tx2">{label}</span>
      <span
        className="relative h-1.5 overflow-hidden rounded-full bg-s3"
        role="meter"
        aria-label={label}
        aria-valuenow={Math.round(p)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="block h-full rounded-full" style={{ width: `${p}%`, background: color ?? VAR[tone] }} />
        {t !== null ? (
          <span
            className="absolute top-0 h-full w-0.5 bg-tx"
            style={{ left: `calc(${t}% - 1px)` }}
            title={tickTitle}
            data-tick=""
          />
        ) : null}
      </span>
      <span className="font-mono text-tx2">{value}</span>
    </div>
  );
}

/**
 * A group of ResourceMeters sharing one grid (VM-704): each meter is a subgrid row, so the value column is as wide as
 * the widest value and every bar of the card has the same track length.
 */
export const METER_GROUP =
  'grid grid-cols-[44px_minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 [&>*]:col-span-3 [&>*]:grid-cols-subgrid';

/**
 * Old values of a node that stopped reporting: grey, but readable (VM-2786: at 45 % opacity their contrast was 2.2 to 1);
 * only the bars are faint.
 */
export const STALE_VALUES = 'grayscale [&_*]:text-tx3! [&_[aria-hidden=true]]:opacity-60';

/**
 * Meters of a node that stopped reporting (task 327): greyed, with "last seen … ago" so old values do not read as
 * live ones.
 */
export function StaleMeters({
  stale,
  lastSeen,
  children,
}: {
  stale: boolean;
  lastSeen: string | null | undefined;
  children: ReactNode;
}) {
  if (!stale) return <div className={METER_GROUP}>{children}</div>;
  return (
    <div className="flex flex-col gap-1.5">
      <div className={`${METER_GROUP} ${STALE_VALUES}`} aria-describedby={undefined}>
        {children}
      </div>
      <span className="text-[11px] text-tx3">{lastSeen ? `last seen ${agoShort(lastSeen)}` : 'no heartbeat yet'}</span>
    </div>
  );
}

function agoShort(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

/** Temperature colour by threshold (°C). */
export function tempTone(c: number | null | undefined): Tone {
  if (c === null || c === undefined) return 'gray';
  return c >= 80 ? 'red' : c >= 70 ? 'yellow' : 'green';
}

/** Muted one-line state for loading / errors / empty sections inside a card. */
export function Note({ children, tone = 'tx3' }: { children: ReactNode; tone?: Tone }) {
  return (
    <p className="px-4 py-3 text-[13px]" style={{ color: VAR[tone] }}>
      {children}
    </p>
  );
}

/**
 * The red line under a form, dialog or panel that says why an action (save, delete, start…) or a read failed
 * (VM-2103). `role="alert"` makes screen readers announce it when it appears; `id` lets the field at fault point at
 * it (`aria-describedby`, with `aria-invalid` when `errorField(err)` names that field). Red hints that are not the
 * result of an action (a warning, an as-you-type check, a stored status) stay plain text: an alert speaks on load.
 */
export function ErrorLine({
  children,
  id,
  className = '',
  title,
  ...data
}: {
  children: ReactNode;
  id?: string | undefined;
  className?: string;
  title?: string | undefined;
} & { [key: `data-${string}`]: string | boolean | undefined }) {
  return (
    <p id={id} role="alert" title={title} className={className ? `${className} text-red` : 'text-red'} {...data}>
      {children}
    </p>
  );
}

/**
 * Props for the input `field` (one name or several the server may use for it) when `err` is a refusal that names it
 * (`errorField`, VM-2103): `aria-invalid` and `aria-describedby` pointing at the `ErrorLine` with `errorId`.
 */
export function faultProps(
  err: unknown,
  field: string | readonly string[],
  errorId: string,
): { 'aria-invalid'?: true; 'aria-describedby'?: string } {
  const named = errorField(err);
  if (!named) return {};
  const fields: readonly string[] = typeof field === 'string' ? [field] : field;
  return fields.includes(named) ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
}

/**
 * A list that could not be read (VM-2087): what failed, why and Retry, like the Inbox. `what` names the list
 * ("the projects"); `retrying` disables Retry while the request is out again.
 */
export function LoadError({
  what,
  error,
  onRetry,
  retrying = false,
}: {
  what: string;
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
}) {
  const errorText = useErrorText();
  return (
    <p className="px-4 py-3 text-[13px]" style={{ color: VAR.red }} role="alert" data-testid="load-error">
      {`Could not load ${what}: ${errorText(error)}`}{' '}
      <button
        type="button"
        className="font-semibold text-blue hover:underline disabled:opacity-50"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </p>
  );
}

/** {@link LoadError} of a query: Retry asks it again (VM-2738). The caller decides when it has nothing to show. */
export function QueryLoadError({
  what,
  q,
}: {
  what: string;
  q: { error: unknown; isFetching: boolean; refetch: () => unknown };
}) {
  return <LoadError what={what} error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />;
}

/**
 * A background refresh failed while the last loaded data is still there (VM-2568): the line above that data, which
 * stays, with its open dialogs and unsaved edits. A query keeps `data` when a refetch fails, so a view returns its
 * error state only without data and shows this otherwise. Sticky: the edits are often far down the page. Nothing while `error` is null.
 */
export function RefreshError({
  what,
  error,
  onRetry,
  retrying = false,
}: {
  what: string;
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
}) {
  const errorText = useErrorText();
  if (!error) return null;
  return (
    <p
      className="sticky top-0 z-[15] rounded-md border border-bd bg-s1 shadow-sm px-4 py-2.5 text-[13px] [overflow-wrap:anywhere] text-tx2"
      role="status"
      data-testid="refresh-error"
    >
      <span className="text-red">{`Could not refresh ${what}: ${errorText(error)}`}</span>{' '}
      {'This is the last loaded state.'}{' '}
      <button
        type="button"
        className="font-semibold text-blue hover:underline disabled:opacity-50"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </p>
  );
}

/** {@link RefreshError} of a query: only while it still has the data of an earlier load to show (VM-2575). */
export function QueryRefreshError({
  what,
  q,
}: {
  what: string;
  q: { data: unknown; error: unknown; isFetching: boolean; refetch: () => unknown };
}) {
  if (!q.error || q.data === undefined) return null;
  return <RefreshError what={what} error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />;
}

/**
 * A query's error only while it has no data (VM-2910): a failed background refresh keeps `data` beside the error, and
 * the view then keeps its content under a {@link QueryRefreshError} or the page's one `PageRefreshError`.
 */
export function errorWithoutData(q: { data: unknown; error: unknown }): unknown {
  return q.data === undefined ? q.error : null;
}

/**
 * The empty state of a whole page or tab: what will appear here and, in `action`, the button that adds the first item
 * (VM-2742: the toolbar then has neither that button nor search, filters and counters). An empty section inside a page
 * is one grey {@link Note} in the section's card instead.
 */
export function EmptyState({
  title,
  children,
  action,
  wide = false,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /** Full width of the page column, between full-width cards (VM-703: the empty Nodes page). */
  wide?: boolean;
}) {
  return (
    <section
      className={`rounded-lg border border-dashed border-bd bg-s1 p-6 text-center ${wide ? 'w-full' : 'mx-auto mt-10 w-full max-w-[520px] max-md:mt-4'}`}
    >
      <h2 className="mb-1.5 text-[16px] font-[650]">{title}</h2>
      {children ? <div className="text-tx2">{children}</div> : null}
      {action ? <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </section>
  );
}

/** Filter chip (toggle button). */
export function Chip({
  active,
  onClick,
  children,
  count,
  label,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  count?: number | undefined;
  /** Accessible name when the visible text is not enough (e.g. "urgent ✕", task 398). */
  label?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[12px] max-md:h-11 ${
        active ? 'border-tx3 bg-s3 font-semibold text-tx' : 'border-bd text-tx2 hover:bg-s2'
      }`}
    >
      {children}
      {count !== undefined ? <span className="font-mono text-tx3">{count}</span> : null}
    </button>
  );
}

/**
 * Fades the edges of a horizontally scrolling row on phones, a cue that more follows (task 342): the right edge while
 * there is more to the right, the left edge once scrolled (task 355). Styles: `.vm-scroll-fade` in styles.css.
 */
export const SCROLL_FADE = 'vm-scroll-fade';
