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
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { toneVar } from '../../ui/kit.js';
import { ROW, RowButton, rowProps } from '../../ui/rowlink.js';

/** A list row: one item, or the shown items of one question group (in asking order). */
export type InboxRow<T> = { kind: 'item'; item: T } | { kind: 'group'; key: string; group: string; items: T[] };

type Grouped = Pick<InboxItem, 'project_id' | 'group_key'> & Partial<Pick<InboxItem, 'gate'>>;

/** The one card that shows all confirmations of a kind (VM-3125); null for an item with a card of its own. */
export const confirmCardOf = (item: Grouped): string | null =>
  item.gate === 'confirm' && item.group_key ? `confirm|${item.project_id ?? 'global'}|${item.group_key}` : null;

/**
 * Rows of the list (pure): items of one question group (same project and `group_key`) are gathered at the place of
 * the first of them in `items`' order, oldest question first inside; other items stay where they are.
 */
export function groupRows<
  T extends Pick<InboxItem, 'id' | 'project_id' | 'group_key' | 'created_at'> & Partial<Pick<InboxItem, 'gate'>>,
>(items: readonly T[]): InboxRow<T>[] {
  const rows: InboxRow<T>[] = [];
  const groups = new Map<string, { kind: 'group'; key: string; group: string; items: T[] }>();
  for (const item of items) {
    if (!item.group_key) {
      rows.push({ kind: 'item', item });
      continue;
    }
    // Confirmations of one kind (VM-3125) are a card of their own, whatever a question group is called.
    const key = confirmCardOf(item) ?? `${item.project_id ?? 'global'}|${item.group_key}`;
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
  slug,
  internal = false,
  projectExists = true,
  items,
  children,
}: {
  group: string;
  project: string | null;
  projectName: string;
  /** The project's slug for its link (VM-2160); none = plain text. */
  slug?: string | undefined;
  /** The Controller's own (internal) project: links to /controller. */
  internal?: boolean;
  /** False for a deleted project: its name stays plain text. */
  projectExists?: boolean;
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
      {/* The head toggles on a click anywhere (row pattern, task 534); the project is a link of its own (VM-2160). */}
      <div
        {...rowProps()}
        className={`${ROW} flex w-full min-w-0 items-center gap-2 rounded-t-lg px-3 py-2 max-md:min-h-12 max-md:py-0.5`}
      >
        <RowButton
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-2 text-start max-md:min-h-11"
        >
          {open ? (
            <ChevronDown size={14} aria-hidden className="shrink-0 text-tx2" />
          ) : (
            <ChevronRight size={14} aria-hidden className="shrink-0 text-tx2" />
          )}
          <MessagesSquare size={14} aria-hidden className="shrink-0" style={{ color: toneVar('ac') }} />
          <span
            className="min-w-0 text-[13px] font-semibold break-words [overflow-wrap:anywhere] md:truncate"
            title={group}
          >
            {`${label} · ${group}`}
          </span>
        </RowButton>
        <EntityLink
          to={project && slug ? { kind: 'project', slug, internal } : null}
          exists={projectExists}
          className={`min-w-0 max-w-[40%] text-[12px] break-words text-tx3 [overflow-wrap:anywhere] ${ENTITY_HIT}`}
          title={projectName}
        >
          {projectName}
        </EntityLink>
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
      </div>
      {open ? (
        <div id={bodyId} className="flex min-w-0 flex-col gap-2 px-2 pb-2">
          {children}
        </div>
      ) : null}
    </section>
  );
}
