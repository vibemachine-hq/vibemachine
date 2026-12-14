/**
 * Dashboard status strip (task VM-1760): the open health causes at a glance — one line per cause (a cause keeps one
 * live item, `inbox/health.ts`), with its project, since when it lasts, how often it came back and when its check last
 * saw it. Nothing is shown while no cause is open. Each line opens its inbox item.
 */
import { healthEpisode, type InboxItem } from '@vibem/shared';
import { HeartPulse } from 'lucide-react';
import { Link } from 'react-router';
import { ago } from './format.js';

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
  projectName,
  now = Date.now(),
}: {
  items: readonly InboxItem[];
  projectName: (id: string) => string | undefined;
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
        {causes.map((c) => (
          <li key={c.id}>
            <Link
              to={`/inbox?item=${c.id}`}
              className="flex min-w-0 items-start gap-2 px-4 py-2 hover:bg-s2 max-md:py-2.5"
            >
              <span
                aria-label={c.urgency}
                className={`mt-[6px] inline-block size-2 shrink-0 rounded-full ${DOT[c.urgency]}`}
              />
              {/* Desktop: title and facts on one line; phones: the facts below the title, both beside the dot. */}
              <span className="flex min-w-0 flex-1 items-baseline gap-2 max-md:flex-col max-md:gap-0.5">
                <span className="min-w-0 text-[13px] break-words md:truncate">{c.title}</span>
                <span className="shrink-0 text-[12px] text-tx3">
                  {[c.project_id ? (projectName(c.project_id) ?? '') : '', statusFacts(c, now)]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
