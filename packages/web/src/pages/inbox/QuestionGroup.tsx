/**
 * Question groups in the inbox list (task VM-927, design VM-928 `QuestionGroup`): related one-question items of a run
 * share a `group_key`; the list shows them together under a collapsible head — the group, how many questions it
 * shows, and how many of the whole group are answered (dashes). Each question inside stays its own card: answered,
 * defaulted and auto-resolved on its own.
 */
import { useQuery } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { ChevronDown, ChevronRight, MessagesSquare } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { listInboxAll } from '../../lib/inbox.js';
import { toneVar } from '../../ui/kit.js';

/** A list row: one item, or the shown items of one question group (in asking order). */
export type InboxRow<T> = { kind: 'item'; item: T } | { kind: 'group'; key: string; group: string; items: T[] };

/**
 * Rows of the list (pure): items of one question group (same project and `group_key`) are gathered at the place of
 * the first of them in `items`' order, oldest question first inside; other items stay where they are.
 */
export function groupRows<T extends Pick<InboxItem, 'id' | 'project_id' | 'group_key' | 'created_at'>>(
  items: readonly T[],
): InboxRow<T>[] {
  const rows: InboxRow<T>[] = [];
  const groups = new Map<string, { kind: 'group'; key: string; group: string; items: T[] }>();
  for (const item of items) {
    if (!item.group_key) {
      rows.push({ kind: 'item', item });
      continue;
    }
    const key = `${item.project_id ?? 'global'}|${item.group_key}`;
    const seen = groups.get(key);
    if (seen) seen.items.push(item);
    else {
      const row = { kind: 'group' as const, key, group: item.group_key, items: [item] };
      groups.set(key, row);
      rows.push(row);
    }
  }
  for (const g of groups.values()) {
    g.items.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }
  return rows;
}

/** Progress of a whole group (pure): how many of its questions no longer wait for an answer. */
export function groupProgress(items: readonly Pick<InboxItem, 'status'>[]): { answered: number; total: number } {
  return { answered: items.filter((i) => i.status !== 'open').length, total: items.length };
}

export const inboxGroupKey = (project: string | null, group: string) => ['inbox', 'group', project, group] as const;

export function QuestionGroup({
  group,
  project,
  projectName,
  items,
  children,
}: {
  group: string;
  project: string | null;
  projectName: string;
  /** The group's items shown in this list (the cards below the head). */
  items: readonly InboxItem[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  // Every question of the group, answered ones too: the head counts the whole group.
  const all = useQuery({
    queryKey: inboxGroupKey(project, group),
    queryFn: () => listInboxAll<InboxItem>({ group, ...(project ? { project } : { project: 'global' }) }, 200),
    staleTime: 15_000,
  });
  const whole = all.data?.items.filter((i) => i.project_id === project) ?? [];
  const { answered, total } = groupProgress(whole.length >= items.length ? whole : items);
  const label = `${items.length} ${items.length === 1 ? 'question' : 'questions'}`;
  const bodyId = `qgroup-${project ?? 'global'}-${group}`;
  return (
    <section
      aria-label={`Question group ${group}`}
      data-testid="question-group"
      className="min-w-0 rounded-lg border border-bd bg-s2 max-md:rounded-xl"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start hover:bg-s2 max-md:min-h-12"
      >
        {open ? (
          <ChevronDown size={14} aria-hidden className="shrink-0 text-tx2" />
        ) : (
          <ChevronRight size={14} aria-hidden className="shrink-0 text-tx2" />
        )}
        <MessagesSquare size={14} aria-hidden className="shrink-0" style={{ color: toneVar('ac') }} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] font-semibold" title={group}>
            {`${label} · ${group}`}
          </span>
          <span className="truncate text-[12px] text-tx3" title={projectName}>
            {projectName}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className="font-mono text-[12px] text-tx2" data-testid="group-progress">
            {`${answered} of ${total} answered`}
          </span>
          <span className="flex gap-0.5" aria-hidden>
            {Array.from({ length: Math.min(total, 12) }, (_, i) => (
              <span
                key={i}
                className="h-[3px] w-3 rounded-full"
                style={{ background: i < answered ? toneVar('green') : 'var(--bd)' }}
              />
            ))}
          </span>
        </span>
      </button>
      {open ? (
        <div id={bodyId} className="flex min-w-0 flex-col gap-2 px-2 pb-2">
          {children}
        </div>
      ) : null}
    </section>
  );
}
