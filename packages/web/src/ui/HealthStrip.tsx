/**
 * Dashboard status strip (task VM-1760): the open health causes at a glance — one line per cause (a cause keeps one
 * live item, `inbox/health.ts`), with its project, since when it lasts, how often it came back and when its check last
 * saw it. Nothing is shown while no cause is open. Each line opens its inbox item.
 */
import { healthEpisode, type InboxItem } from '@vibem/shared';
import { HeartPulse } from 'lucide-react';
import { ENTITY_HIT, EntityLink } from './EntityLink.js';
import { ago } from './format.js';
import { ROW, RowLink, rowProps } from './rowlink.js';

export interface HealthStatus {
  id: string;
  title: string;
  urgency: InboxItem['urgency'];
  project_id: string | null;
  /** How often the cause came back in this item (1 = first time). */
  count: number;
  /** When the current occurrence started. */
  since: string;
  /** When its check last saw it (the start when it was not seen again yet). */
  last_seen: string;
  first_seen: string;
}

const URGENCY_RANK: Record<InboxItem['urgency'], number> = { urgent: 0, normal: 1, low: 2 };

/** The open health items as causes, most urgent first, then the longest-lasting. */
export function healthStatuses(items: readonly InboxItem[]): HealthStatus[] {
  return items
    .filter((i) => i.type === 'health' && i.status === 'open')
    .map((i) => {
      const e = healthEpisode(i);
      return {
        id: i.id,
        title: i.title.replace(/ \(\d+×\)$/, ''),
        urgency: i.urgency,
        project_id: i.project_id,
        count: e.count,
        since: e.since,
        last_seen: e.last_seen ?? e.since,
        first_seen: i.created_at,
      };
    })
    .sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] || a.since.localeCompare(b.since));
}

/** "since 2 h · 3× since Dec 12 · seen 4 min ago" (the parts that say something). */
export function statusFacts(s: HealthStatus, now = Date.now()): string {
  const since = ago(s.since, now).replace(/ ago$/, '');
  return [
    since === 'just now' ? 'just now' : `for ${since}`,
    s.count > 1 ? `${s.count}× since ${new Date(s.first_seen).toLocaleDateString()}` : '',
    s.last_seen !== s.since ? `seen ${ago(s.last_seen, now)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const DOT: Record<InboxItem['urgency'], string> = { urgent: 'bg-red', normal: 'bg-yellow', low: 'bg-tx3' };

export function HealthStrip({
  items,
  projectRef,
  noteOf,
  now = Date.now(),
}: {
  items: readonly InboxItem[];
  /** A cause's project (its link, VM-2163); undefined = unknown or deleted: no project shown. */
  projectRef: (id: string) => { slug: string; name: string; internal?: boolean | undefined } | undefined;
  /** What a cause means right now, said after its title (VM-2748: the live runs of an offline node). */
  noteOf?: (item: InboxItem) => string | null;
  now?: number;
}) {
  const causes = healthStatuses(items);
  if (causes.length === 0) return null;
  return (
    <section aria-label="Open causes" className="min-w-0 rounded-lg border border-bd bg-s1">
      <h2 className="flex items-center gap-1.5 border-b border-bd px-4 py-2 text-[13px] font-[650]">
        <HeartPulse size={14} aria-hidden="true" className="text-red" />
        {`Status · ${causes.length} open cause${causes.length === 1 ? '' : 's'}`}
      </h2>
      <ul className="divide-y divide-bd">
        {causes.map((c) => {
          const item = noteOf ? items.find((i) => i.id === c.id) : undefined;
          const note = item ? noteOf?.(item) : null;
          const project = c.project_id ? projectRef(c.project_id) : undefined;
          return (
            // The cause opens in the Inbox; its project is a link of its own (row pattern, VM-2163).
            <li key={c.id} {...rowProps()} className={`${ROW} flex min-w-0 items-start gap-2 px-4 py-2 max-md:py-2.5`}>
              <span
                aria-label={c.urgency}
                className={`mt-[6px] inline-block size-2 shrink-0 rounded-full ${DOT[c.urgency]}`}
              />
              {/* Desktop: title and facts on one line; phones: the facts below the title, both beside the dot. */}
              <span className="flex min-w-0 flex-1 items-baseline gap-2 max-md:flex-col max-md:gap-0.5">
                <RowLink
                  to={`/inbox?item=${c.id}`}
                  className={`min-w-0 text-[13px] break-words hover:underline md:truncate ${ENTITY_HIT}`}
                >
                  {c.title}
                </RowLink>
                {note ? <span className="min-w-0 text-[12px] text-red md:shrink-0">{note}</span> : null}
                <span className="shrink-0 text-[12px] text-tx3">
                  {project ? (
                    <>
                      <EntityLink
                        to={{ kind: 'project', slug: project.slug, internal: project.internal }}
                        className={ENTITY_HIT}
                      >
                        {project.name}
                      </EntityLink>
                      {' · '}
                    </>
                  ) : null}
                  {statusFacts(c, now)}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
