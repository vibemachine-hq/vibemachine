/**
 * The one card of an open inbox item (owner decision 2026-12-23, VM-2767): Needs me and the Inbox list draw the same
 * item with it — the coloured left edge, the pills, the title and the answer controls. What differs is passed in: the
 * Inbox makes the head a button that expands the card, Needs me adds what the item blocks and a link to the Inbox.
 */
import { recordedWithoutCard, type InboxItem, type InboxType, type Urgency } from '@vibem/shared';
import { aboutMinutes } from '@vibem/shared/light';
import { BellOff, CalendarRange, Check, CircleArrowUp, HeartPulse, Newspaper } from 'lucide-react';
import type { ComponentProps, HTMLAttributes, ReactNode } from 'react';
import { ENTITY_HIT, ENTITY_TRUNCATE, EntityLink } from '../../ui/EntityLink.js';
import { ago, clock, fullTime, sameDay } from '../../ui/format.js';
import { Pill, toneVar, type Tone } from '../../ui/kit.js';
import { RowButton } from '../../ui/rowlink.js';
import { ExpertOnly } from '../../ui/simple.js';
import { CardAnswers } from './CardAnswers.js';
import { itemTitle } from './reasons.js';

/** An item's project as a link target (VM-2160): slug, the internal project, deleted = `exists: false`. */
export type ProjectInfo = { slug: string; internal: boolean; exists: boolean };

/** Colour of the type pill: approvals and blocked orange, questions/decisions blue, proposals yellow, limits red. */
export function typeTone(type: InboxType): Tone {
  switch (type) {
    case 'approval':
    case 'blocked':
    case 'owner_task':
      return 'ac';
    // Updates (task VM-486), the morning digest (task VM-200) and notices (task VM-882) are calm information, never
    // red: failures are `health` items.
    case 'question':
    case 'decision':
    case 'update':
    case 'digest':
    case 'report':
    case 'notice':
      return 'blue';
    case 'proposal':
      return 'yellow';
    case 'limit':
    case 'health':
      return 'red';
    default:
      return 'gray';
  }
}

/** Colour of the card's left edge: urgent items red, else the type colour. */
export function edgeTone(type: InboxType, urgency: Urgency): Tone {
  return urgency === 'urgent' ? 'red' : typeTone(type);
}

export function typeLabel(type: InboxType): string {
  // Health items (task VM-125) read as "System health".
  if (type === 'health') return 'system health';
  // `vibem task wait-owner` items: the name the filters and Needs me use (VM-2813).
  if (type === 'owner_task') return 'owner check';
  // `vibem assume` items (task VM-97) read as "agent decision".
  if (type === 'assumption') return 'agent decision';
  // The updates digest and the summary of automatic updates (task VM-486).
  if (type === 'update') return 'updates';
  // The morning digest item (task VM-200).
  if (type === 'digest') return 'morning digest';
  // The weekly project report (task VM-1778).
  if (type === 'report') return 'weekly report';
  return type.replace(/_/g, ' ');
}

/**
 * How a system health item's episode ended (task VM-145): the "Recovered after <duration>" line the health helper
 * appends when the check passes again, or the owner's mute while it lasts. Null for other items and open episodes.
 */
export type HealthOutcome =
  | { kind: 'recovered'; after: string }
  | { kind: 'muted'; until: string }
  | { kind: 'acknowledged'; by: string }
  | { kind: 'expired' };
export function healthOutcome(
  item: Pick<InboxItem, 'type' | 'status' | 'context' | 'muted_until'> & Partial<Pick<InboxItem, 'answer'>>,
  now = Date.now(),
): HealthOutcome | null {
  if (item.type !== 'health') return null;
  // "Got it" (task VM-447): acknowledged by the owner (its quiet period is not a mute); one-shot items expire.
  if (item.status === 'resolved' && item.answer?.option === 'acknowledged') {
    return { kind: 'acknowledged', by: item.answer.by };
  }
  if (item.status === 'resolved' && item.answer?.option === 'expired') return { kind: 'expired' };
  if (item.muted_until && Date.parse(item.muted_until) > now) return { kind: 'muted', until: item.muted_until };
  if (item.status === 'open') return null;
  const all = [...item.context.matchAll(/(?:^|\n)Recovered after ([^:.\n]+)/g)];
  const after = all.at(-1)?.[1]?.trim();
  return after ? { kind: 'recovered', after } : null;
}

/** When a mute ends: the time today, else `3 Dec, 14:05`. */
export function untilText(iso: string, now = Date.now()): string {
  if (sameDay(iso, new Date(now).toISOString())) return clock(iso);
  return new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

export function Pills({
  item,
  project,
  projectLink = null,
  beside = false,
}: {
  item: InboxItem;
  project?: string;
  /** The project's page (VM-2160): the expanded card only; a list card's pills sit inside its open button. */
  projectLink?: ProjectInfo | null;
  /** Beside the task's name on a wide card (VM-2760): one line, as wide as its content. */
  beside?: boolean;
}) {
  const outcome = healthOutcome(item);
  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 text-[12px] text-tx3 ${beside ? '@min-[640px]:flex-nowrap' : ''}`}
    >
      <Pill tone={typeTone(item.type)}>
        {item.type === 'health' ? <HeartPulse size={12} aria-hidden="true" /> : null}
        {item.type === 'update' ? <CircleArrowUp size={12} aria-hidden="true" /> : null}
        {item.type === 'digest' ? <Newspaper size={12} aria-hidden="true" /> : null}
        {item.type === 'report' ? <CalendarRange size={12} aria-hidden="true" /> : null}
        {typeLabel(item.type)}
      </Pill>
      {item.urgency === 'urgent' ? <Pill tone="red">urgent</Pill> : null}
      {item.urgency === 'low' ? (
        <ExpertOnly>
          <Pill tone="gray">low</Pill>
        </ExpertOnly>
      ) : null}
      {item.blocking ? <Pill tone="ac">blocking</Pill> : null}
      {item.status === 'open' && item.stale_reason ? (
        <Pill tone="gray" title={`Stale: ${item.stale_reason}`}>
          stale
        </Pill>
      ) : null}
      {item.status === 'open' && item.handled_by ? (
        <Pill
          tone="tx2"
          title="The Controller is doing this check (inbox.owner_checks: controller first); it comes back to you only if it needs you"
        >
          with the Controller
        </Pill>
      ) : null}
      {outcome?.kind === 'recovered' ? (
        <Pill tone="green" title="The check passed again and the item resolved itself">
          {`recovered after ${outcome.after}`}
        </Pill>
      ) : outcome?.kind === 'acknowledged' ? (
        <Pill tone="tx2" title="You resolved it with Got it; the check stays quiet until it recovers (at most 24 h)">
          <Check size={12} aria-hidden="true" />
          {`acknowledged by ${outcome.by}`}
        </Pill>
      ) : outcome?.kind === 'expired' ? (
        <Pill tone="gray" title="A one-shot report nobody answered: resolved after 7 days">
          expired
        </Pill>
      ) : outcome?.kind === 'muted' ? (
        <Pill tone="gray" title={`Muted until ${fullTime(outcome.until)}`}>
          <BellOff size={12} aria-hidden="true" />
          {`muted until ${untilText(outcome.until)}`}
        </Pill>
      ) : recordedWithoutCard(item) ? (
        <Pill
          tone="gray"
          title="Never an inbox card: a wrong guess is easy to change, so it was only listed in the digest"
        >
          recorded
        </Pill>
      ) : item.status !== 'open' ? (
        <Pill tone="tx2">{item.status}</Pill>
      ) : null}
      {(item.tasks?.length ?? 0) > 1 ? (
        <span
          className="rounded border border-bd px-1 font-mono text-[11px] text-tx2"
          title={item
            .tasks!.slice(1)
            .map((t) => `${t.key} ${t.title}`)
            .join('\n')}
        >
          {`+${item.tasks!.length - 1} task${item.tasks!.length > 2 ? 's' : ''}`}
        </span>
      ) : null}
      <span
        className={`flex min-w-0 flex-1 basis-32 items-center gap-1 md:justify-end ${beside ? '@min-[640px]:flex-none' : ''}`}
      >
        {project ? (
          <>
            {projectLink ? (
              // One line (VM-2534): beside the pills on a phone a long name would wrap into a narrow column.
              <span className={ENTITY_TRUNCATE}>
                <EntityLink
                  to={{ kind: 'project', slug: projectLink.slug, internal: projectLink.internal }}
                  exists={projectLink.exists}
                  className={ENTITY_HIT}
                  title={project}
                >
                  {project}
                </EntityLink>
              </span>
            ) : (
              <span className="min-w-0 truncate" title={project}>
                {project}
              </span>
            )}
            <span aria-hidden>·</span>
          </>
        ) : null}
        <time
          dateTime={item.created_at}
          title={fullTime(item.created_at)}
          className="shrink-0 font-mono whitespace-nowrap"
        >
          {ago(item.created_at)}
        </time>
      </span>
    </div>
  );
}

/** An owner check in short (task VM-3124): where, how long, and why a run could not do it. */
function CheckLine({ check }: { check: NonNullable<InboxItem['owner_check']> }) {
  const where = [check.place, check.minutes ? aboutMinutes(check.minutes) : null].filter(Boolean).join(' · ');
  if (!where && !check.cannot) return null;
  return (
    <span className="flex min-w-0 flex-col gap-0.5 text-[12px] text-tx2 [overflow-wrap:anywhere]">
      {where ? <span data-testid="check-where">{where}</span> : null}
      {check.cannot ? (
        <span className="line-clamp-3">
          <span className="text-tx3">A run could not do it:</span> {check.cannot}
        </span>
      ) : null}
    </span>
  );
}

/** The card's frame: the left edge in the item's tone. */
export function CardFrame({
  tone,
  className = '',
  children,
  ...rest
}: HTMLAttributes<HTMLElement> & { tone: Tone; [data: `data-${string}`]: string | undefined }) {
  return (
    <article
      {...rest}
      className={`@container relative min-w-0 overflow-hidden rounded-lg border border-l-[3px] max-md:rounded-xl ${className}`}
      style={{ borderLeftColor: toneVar(tone) }}
    >
      {children}
    </article>
  );
}

export function ItemCard({
  item,
  frame,
  corner,
  cornerRoom = '',
  onOpen,
  current = false,
  pills,
  children,
  actions,
  answers,
  footer,
}: {
  item: InboxItem;
  /** Attributes and classes of the frame (row click target, focus ring, test ids). */
  frame: Omit<ComponentProps<typeof CardFrame>, 'tone' | 'children'>;
  /** Placed by the caller in the top right corner; `cornerRoom` = the head's padding that keeps it free. */
  corner?: ReactNode;
  cornerRoom?: string;
  /** The whole head is a button that opens the card (Inbox); without it the head may hold links (Needs me). */
  onOpen?: () => void;
  current?: boolean;
  /** The first line. */
  pills: ReactNode;
  /** Under the title, inside the head. */
  children?: ReactNode;
  /** Between the head and the answers (Got it, Open, …). */
  actions?: ReactNode;
  /** The answer controls; left out where the item is answered elsewhere. */
  answers?: Omit<ComponentProps<typeof CardAnswers>, 'item'> | undefined;
  footer?: ReactNode;
}) {
  const head = 'flex w-full min-w-0 flex-col gap-1.5 px-3 py-2.5 text-start';
  const title = 'text-[13px] leading-[1.45] font-semibold break-words [overflow-wrap:anywhere] max-md:text-[14px]';
  return (
    <CardFrame {...frame} tone={edgeTone(item.type, item.urgency)}>
      {corner}
      {onOpen ? (
        <RowButton
          onClick={onOpen}
          aria-current={current ? 'true' : undefined}
          className={`${head} hover:bg-s2 max-md:min-h-12 ${cornerRoom}`}
        >
          {pills}
          <span className={title}>{itemTitle(item)}</span>
          {item.owner_check ? <CheckLine check={item.owner_check} /> : null}
          {children}
        </RowButton>
      ) : (
        <div className={`${head} ${cornerRoom}`}>
          {pills}
          <h3 className={title}>{itemTitle(item)}</h3>
          {item.owner_check ? <CheckLine check={item.owner_check} /> : null}
          {children}
        </div>
      )}
      {actions}
      {answers ? <CardAnswers item={item} {...answers} /> : null}
      {footer}
    </CardFrame>
  );
}
