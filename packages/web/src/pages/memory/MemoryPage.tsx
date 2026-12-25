/**
 * Memory tab (task 69, DESIGN §5 `Memory`): left search and New, the kind chips (State, Decisions, Facts, Summaries,
 * Notes) with More (superseded, stale, due for review, sort, export; VM-2764), and the entry list with the pinned
 * project state document; right the project state, or the selected entry rendered as markdown with Edit / Supersede /
 * Delete, tags and linked tasks;
 * "Export now" writes the docs into the workspace repo. Phones show the list, then the entry with a back button.
 * Filters and the selection live in the URL (`kinds`, `q`, `superseded`, `entry`). VM-1018: the page opens with the
 * project state, decisions and facts; run summaries and notes appear when their chip is on, a search covers every kind.
 * VM-2837: "Replaces…" in an entry and "Clean up…" in More (`MemoryTidy.tsx`); lane and expiry under More options.
 * VM-1129: the sort orders the list (`?sort=`: created, newest first by default; title; kind; a search's best match).
 */
import { TaskKeyText } from '../../ui/TaskRef.js';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Memory, MemoryExportResult, Project, ProjectState, Repo, SimilarDecision, Task } from '@vibem/shared';
import { Check, ChevronLeft, Download, EllipsisVertical, Pencil, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage, isNotFound } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { Markdown } from '../../transcript/markdown.js';
import { entityHref } from '../../ui/EntityLink.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, Chip, EmptyState, ErrorLine, Note, Pill, QueryRefreshError, QueryLoadError } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { SortBar, useTableSort } from '../../ui/sort.js';
import { Button, Dialog, Segmented } from '../controls.js';
import { useLanesById } from '../board/Lanes.js';
import { ExpertOnly, OnDemand, useKitMode } from '../../ui/simple.js';
import { CleanUpDialog, ReplacesDialog, useRefused } from './MemoryTidy.js';
import { TaskChip } from '../runs/RunPage.js';
import { shortRun } from '../runs/model.js';
import { taskKey } from '../board/model.js';
import { reposKey } from '../repos/ReposPage.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { useDismiss } from '../../ui/useDismiss.js';
import { useModal } from '../../ui/useModal.js';
import { Sheet, SHEET_LABEL, SHEET_ROW } from '../../ui/Sheet.js';
import {
  ALL_KINDS,
  allKinds,
  expired,
  expiryDay,
  formOf,
  optionsOf,
  successorForm,
  KIND_CHIPS,
  KIND_LABEL,
  listedKinds,
  memoryListKey,
  memoryListQuery,
  memorySortColumns,
  memorySortFallback,
  memorySortFields,
  parseMemoryFilter,
  parseTags,
  patchOf,
  projectStateKey,
  toggleKind,
  WRITABLE_KINDS,
  type EntryForm,
  type MemoryFilter,
  type MemoryKindKey,
  kindSelectValue,
  kindsOfSelect,
} from './model.js';
import { INPUT, MONO_AREA } from '../../ui/fields.js';

type MemoryPageData = { items: Memory[]; next_cursor?: string | null };

/** Every entry there can be, retired ones too: an empty answer = the project has none at all. */
const ANY_ENTRY: MemoryFilter = {
  kinds: [...ALL_KINDS],
  chosen: true,
  q: '',
  superseded: true,
  stale: true,
  review: false,
};

function useMemoryList(projectId: string, f: MemoryFilter, enabled = true) {
  return useInfiniteQuery({
    queryKey: memoryListKey(projectId, f),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listMemory({
        params: { id: projectId },
        query: memoryListQuery(f, pageParam) as never,
      })) as MemoryPageData,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled,
  });
}

function useProjectState(projectId: string) {
  return useQuery({
    queryKey: projectStateKey(projectId),
    queryFn: () => api.ops.getProjectState({ params: { id: projectId } }) as Promise<ProjectState>,
  });
}

// Orange is reserved for the primary action, the active tab and owner counters (DESIGN §1, VM-428): a decision is green.
const KIND_TONE = { decision: 'green', fact: 'blue', run_summary: 'teal', state: 'yellow', note: 'tx2' } as const;

export function MemoryPage({ project }: { project: Project }) {
  // Functional updates from the live URL: two filter changes in a row both stay in it (VM-1449).
  const [params, setParams] = useLiveSearchParams();
  const filter = parseMemoryFilter(params);
  const entryId = params.get('entry');
  const list = useMemoryList(project.id, filter);
  const [q, setQ] = useState(filter.q);
  // Kept here, so another entry can be read without losing the edit of the state (VM-2585).
  const [stateDraft, setStateDraft] = useState<StateDraft | null>(null);
  const [creating, setCreating] = useState<{ supersedes: Memory | null } | null>(null);
  const set = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null || value === '') next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: key !== 'entry' },
    );
  };
  // A chip writes `kinds` (and drops an older single `kind` link's parameter).
  const setKinds = (value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('kind');
        if (value === null) next.delete('kinds');
        else next.set('kinds', value);
        return next;
      },
      { replace: true },
    );
  };
  // Search as you type, debounced into the URL.
  useEffect(() => {
    if (q === filter.q) return;
    const t = setTimeout(() => set('q', q.trim() || null), 300);
    return () => clearTimeout(t);
  }, [q]);
  // The current state entry is the pinned "Project state" row; State alone lists its history.
  const listed = listedKinds(filter) as string[];
  const loaded = (list.data?.pages.flatMap((p) => p.items) ?? []).filter((m) => listed.includes(m.kind));
  // No entry at all (VM-2742): search and kinds have nothing to work on. The list itself leaves out run summaries,
  // notes and retired entries, so an empty one asks for those before it hides the way to them.
  const unfiltered = !filter.q && !q && !filter.chosen && !filter.review && !filter.superseded && !filter.stale;
  const maybeNone = unfiltered && list.data !== undefined && loaded.length === 0;
  const any = useMemoryList(project.id, ANY_ENTRY, maybeNone);
  const blank = maybeNone && any.data !== undefined && any.data.pages.every((p) => p.items.length === 0);
  const table = useTableSort(memorySortColumns(loaded, filter.q), { fallback: memorySortFallback(filter.q) });
  const items = table.sorted(loaded);
  const selected = entryId && entryId !== 'state' ? items.find((m) => m.id === entryId) : undefined;
  const showState = !filter.q.trim() && !filter.review && filter.kinds.includes('state');
  const detailOpen = entryId !== null;
  const phone = useMediaQuery(PHONE_QUERY);
  // Side by side (`lg`), the project state fills the right half until an entry is opened.
  const wide = useMediaQuery('(min-width: 1024px)');
  const stateOpen = entryId === 'state' || (entryId === null && wide);
  const [more, setMore] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const refused = useRefused();
  const exp = useMemoryExport(project);
  const kindValue = kindSelectValue(filter);
  const shows = [
    { param: 'superseded', label: 'Superseded entries', on: filter.superseded },
    { param: 'stale', label: 'Stale entries', on: filter.stale },
    { param: 'review', label: 'Facts due for review', on: filter.review },
  ];
  // What is set behind More, said on its button: the toggles, and an order picked by hand.
  const moreOn = shows.filter((s) => s.on).length + (params.has('sort') ? 1 : 0);
  const sort =
    loaded.length > 1 ? <SortBar fields={memorySortFields(filter.q)} sort={table.sort} onSort={table.toggle} /> : null;

  return (
    <div className="grid min-w-0 grid-cols-[440px_minmax(0,1fr)] items-start gap-4 max-lg:grid-cols-1 xl:grid-cols-[480px_minmax(0,1fr)]">
      <section className={`flex min-w-0 flex-col gap-2 ${detailOpen ? 'max-lg:hidden' : ''}`} aria-label="Entries">
        {/* Phones (VM-1633): search, a kind select and ⋮ (Superseded, Stale, sort, Export, New) in one row. */}
        <div className={`flex min-w-0 items-center justify-end gap-2 ${blank && !phone ? 'hidden' : ''}`}>
          {blank ? null : (
            <label className="relative min-w-0 flex-1">
              <Search size={14} className="absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3" aria-hidden="true" />
              <input
                aria-label="Search memory"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={phone ? 'Search' : 'Search titles, tags and text'}
                className="h-9 w-full rounded-md border border-bd bg-s1 pr-2.5 pl-8 text-[13px] text-tx placeholder:text-tx3 max-md:h-11 max-md:text-[16px]"
              />
            </label>
          )}
          {phone ? (
            <>
              {blank ? null : (
                <select
                  aria-label="Kinds"
                  value={kindValue}
                  onChange={(e) => setKinds(kindsOfSelect(e.target.value))}
                  className="h-11 max-w-[40%] min-w-0 shrink-0 rounded-md border border-bd bg-s1 px-2 text-[14px] text-tx"
                >
                  <option value="default">Decisions, facts</option>
                  <option value="all">All kinds</option>
                  {KIND_CHIPS.map((c) => (
                    <option key={c.kind} value={c.kind}>
                      {c.label}
                    </option>
                  ))}
                  {kindValue === 'custom' ? <option value="custom">{`${filter.kinds.length} kinds`}</option> : null}
                </select>
              )}
              <button
                type="button"
                aria-label="More memory actions"
                aria-haspopup="dialog"
                onClick={() => setMore(true)}
                className={`inline-flex size-11 shrink-0 items-center justify-center rounded-md border bg-s1 text-tx2 ${
                  moreOn ? 'border-ac' : 'border-bd'
                }`}
              >
                <EllipsisVertical size={18} aria-hidden="true" />
              </button>
            </>
          ) : (
            <Button kind="primary" className="h-9" onClick={() => setCreating({ supersedes: null })}>
              <Plus size={14} aria-hidden="true" />
              New
            </Button>
          )}
        </div>
        {phone && more ? (
          <Sheet title="Memory" label="Memory actions" onClose={() => setMore(false)}>
            {blank ? null : (
              <button
                type="button"
                className={SHEET_ROW}
                onClick={() => {
                  setMore(false);
                  setCreating({ supersedes: null });
                }}
              >
                <Plus size={18} aria-hidden="true" className="shrink-0 text-tx2" />
                New entry
              </button>
            )}
            <button
              type="button"
              className={SHEET_ROW}
              disabled={exp.pending}
              title="Write docs/vibemachine/*.md into the workspace repo"
              onClick={() => {
                setMore(false);
                exp.run();
              }}
            >
              <Download size={18} aria-hidden="true" className="shrink-0 text-tx2" />
              {exp.pending ? 'Exporting…' : 'Export now'}
            </button>
            <button
              type="button"
              className={SHEET_ROW}
              disabled={refused !== null}
              title={refused ?? 'Delete old entries of a kind'}
              onClick={() => {
                setMore(false);
                setCleaning(true);
              }}
            >
              <Sparkles size={18} aria-hidden="true" className="shrink-0 text-tx2" />
              Clean up…
            </button>
            <p className={SHEET_LABEL}>Show</p>
            {shows.map((s) => (
              <ShowToggle
                key={s.param}
                label={s.label}
                on={s.on}
                className={SHEET_ROW}
                onClick={() => set(s.param, s.on ? null : '1')}
              />
            ))}
            {sort ? <div className="px-4 pt-2">{sort}</div> : null}
          </Sheet>
        ) : null}
        {exp.dialog}
        {cleaning ? <CleanUpDialog project={project} onClose={() => setCleaning(false)} /> : null}
        {/* One row at every width from 768 px: the column and the chip padding are cut for it (VM-2764). */}
        <div className={`flex flex-wrap gap-1 pb-0.5 [&>button]:px-2.5 ${phone ? 'hidden' : ''}`}>
          {blank ? null : (
            <>
              <Chip active={filter.kinds.length === ALL_KINDS.length} onClick={() => setKinds(allKinds(filter))}>
                All
              </Chip>
              {KIND_CHIPS.map((c) => (
                <Chip
                  key={c.kind}
                  active={filter.kinds.includes(c.kind)}
                  onClick={() => setKinds(toggleKind(filter, c.kind))}
                >
                  {c.label}
                </Chip>
              ))}
            </>
          )}
          <MoreMenu active={moreOn}>
            {(close) => (
              <>
                {shows.map((s) => (
                  <ShowToggle
                    key={s.param}
                    label={s.label}
                    on={s.on}
                    className={MENU_ROW}
                    onClick={() => set(s.param, s.on ? null : '1')}
                  />
                ))}
                {sort ? <div className="mt-1 border-t border-bd px-3 py-2">{sort}</div> : null}
                <button
                  type="button"
                  className={`${MENU_ROW} mt-1 border-t border-bd`}
                  disabled={exp.pending}
                  title="Write docs/vibemachine/*.md into the workspace repo"
                  onClick={() => {
                    close();
                    exp.run();
                  }}
                >
                  <Download size={14} aria-hidden="true" className="shrink-0 text-tx2" />
                  {exp.pending ? 'Exporting…' : 'Export now'}
                </button>
                <button
                  type="button"
                  className={MENU_ROW}
                  disabled={refused !== null}
                  title={refused ?? 'Delete old entries of a kind'}
                  onClick={() => {
                    close();
                    setCleaning(true);
                  }}
                >
                  <Sparkles size={14} aria-hidden="true" className="shrink-0 text-tx2" />
                  Clean up…
                </button>
              </>
            )}
          </MoreMenu>
        </div>
        {filter.review ? (
          <p className="text-[12px] text-tx3" data-testid="memory-review-hint">
            Facts nobody confirmed lately: they go stale within 7 days. Open one to confirm it is still true, keep it
            for good, or mark it stale.
          </p>
        ) : null}
        {/* A failed "Load more" says so at its button, not here. */}
        {list.isFetchNextPageError ? null : <QueryRefreshError what="the entries" q={list} />}
        <ul className="flex flex-col gap-1.5">
          {showState ? (
            <li>
              <button
                type="button"
                onClick={() => set('entry', 'state')}
                aria-current={stateOpen ? 'true' : undefined}
                className={`flex w-full min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-start max-md:min-h-11 ${
                  stateOpen ? 'border-ac bg-s2' : 'border-bd bg-s1 hover:bg-s2'
                }`}
              >
                <Pill tone="yellow">state</Pill>
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">Project state</span>
                {stateDraft && !stateOpen ? (
                  <span className="text-[11px] text-yellow">unsaved edit</span>
                ) : (
                  <span className="text-[11px] text-tx3">in every prompt</span>
                )}
              </button>
            </li>
          ) : null}
          {list.error && !list.data ? (
            <li>
              <QueryLoadError what="the memory" q={list} />
            </li>
          ) : list.isPending ? (
            <li>
              <Skeleton cards={[6]} />
            </li>
          ) : blank ? (
            <li>
              <Card>
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-[13px] text-tx3">
                  <span className="min-w-0 flex-1 basis-48">
                    No memory entries yet. What agents decide and find out appears here.
                  </span>
                  <Button kind="primary" onClick={() => setCreating({ supersedes: null })} label="New entry">
                    <Plus size={14} aria-hidden="true" /> New
                  </Button>
                </div>
              </Card>
            </li>
          ) : items.length === 0 ? (
            <li className="px-1 py-3 text-[13px] text-tx3">
              {filter.review
                ? 'No facts are due for review.'
                : filter.q || filter.chosen
                  ? 'No entries match.'
                  : showState
                    ? 'No decisions or facts yet: they appear here.'
                    : 'No memory entries yet.'}
            </li>
          ) : (
            items.map((m) => (
              <li key={m.id}>
                <EntryRow memory={m} active={m.id === entryId} onOpen={() => set('entry', m.id)} />
              </li>
            ))
          )}
        </ul>
        {list.hasNextPage ? (
          <div className="flex flex-col items-center gap-1">
            {list.isFetchNextPageError ? (
              <ErrorLine className="text-[12px]">{`Could not load more: ${errorMessage(list.error)}`}</ErrorLine>
            ) : null}
            <Button onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
              {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </Button>
          </div>
        ) : null}
      </section>
      <section className={`min-w-0 ${detailOpen ? '' : 'max-lg:hidden'}`} aria-label="Entry">
        {detailOpen ? (
          <button
            type="button"
            onClick={() => set('entry', null)}
            className="mb-2 hidden h-10 items-center gap-1 text-[13px] text-tx2 max-lg:flex"
          >
            <ChevronLeft size={16} aria-hidden="true" />
            Memory
          </button>
        ) : null}
        {entryId === 'state' || entryId === null ? (
          <StateView project={project} draft={stateDraft} setDraft={setStateDraft} />
        ) : selected ? (
          <EntryView
            key={selected.id}
            memory={selected}
            project={project}
            onSupersede={() => setCreating({ supersedes: selected })}
            onDeleted={() => set('entry', null)}
          />
        ) : (
          <EntryById
            id={entryId}
            project={project}
            onSupersede={(m) => setCreating({ supersedes: m })}
            onDeleted={() => set('entry', null)}
          />
        )}
      </section>
      {creating ? (
        <EntryDialog
          project={project}
          supersedes={creating.supersedes}
          onClose={() => setCreating(null)}
          onSaved={(m) => {
            setCreating(null);
            set('entry', m.id);
          }}
        />
      ) : null}
    </div>
  );
}

const MENU_ROW =
  'flex min-h-9 w-full items-center gap-2 px-3 text-start text-[13px] text-tx hover:bg-s2 disabled:cursor-not-allowed disabled:opacity-50';

/** One "Show" toggle, a row of the phone sheet and of the More menu. */
function ShowToggle({
  label,
  on,
  className,
  onClick,
}: {
  label: string;
  on: boolean;
  className: string;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-pressed={on} className={className} onClick={onClick}>
      <span className="min-w-0 flex-1">{label}</span>
      {on ? <Check size={18} aria-hidden="true" className="shrink-0 text-ac" /> : null}
    </button>
  );
}

/** "More" at the end of the kind chips (VM-2764): what is needed rarely; the button counts what is on in it. */
function MoreMenu({ active, children }: { active: number; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), root);
  return (
    <div ref={root} className="relative ml-auto">
      <button
        type="button"
        aria-label={active ? `More memory actions, ${active} on` : 'More memory actions'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`inline-flex h-8 items-center gap-1 rounded-md border px-2 text-[12px] hover:bg-s2 ${
          active ? 'border-ac text-tx' : 'border-bd text-tx2'
        }`}
      >
        <span className="lg:max-xl:sr-only">More</span>
        {active ? <span className="font-mono text-tx3">{active}</span> : null}
        <EllipsisVertical size={14} aria-hidden="true" />
      </button>
      {open ? <MorePanel>{children(() => setOpen(false))}</MorePanel> : null}
    </div>
  );
}

/** The open menu: takes the focus and gives it back to the button when it closes. */
function MorePanel({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useModal(root, { modal: false });
  return (
    <div
      ref={root}
      role="dialog"
      aria-label="Memory actions"
      className="absolute right-0 z-30 mt-1 w-[348px] rounded-lg border border-bd bg-s1 py-1 shadow-xl outline-none"
    >
      {children}
    </div>
  );
}

function EntryRow({ memory: m, active, onOpen }: { memory: Memory; active: boolean; onOpen: () => void }) {
  const superseded = m.superseded_by !== null;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={active ? 'true' : undefined}
      className={`flex w-full min-w-0 flex-col gap-1 rounded-lg border px-3 py-2 text-start max-md:gap-0.5 ${
        active ? 'border-ac bg-s2' : 'border-bd bg-s1 hover:bg-s2'
      }`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Pill tone={KIND_TONE[m.kind as MemoryKindKey] ?? 'gray'}>{KIND_LABEL[m.kind as MemoryKindKey] ?? m.kind}</Pill>
        <span className={`min-w-0 flex-1 truncate text-[13px] font-semibold ${superseded ? 'line-through' : ''}`}>
          {m.title}
        </span>
        {superseded ? <Pill tone="gray">superseded</Pill> : null}
        <RetiredPill memory={m} />
      </span>
      <span className="flex min-w-0 items-center gap-2 text-[11px] text-tx3">
        <span className="shrink-0" title={fullTime(m.created_at)}>
          {ago(m.created_at)}
        </span>
        {m.until ? (
          <span className="shrink-0" title={fullTime(m.until)}>
            {`until ${expiryDay(m.until)}`}
          </span>
        ) : m.until_task_id ? (
          <span className="shrink-0">until a task is done</span>
        ) : null}
        {m.tags.length ? <span className="min-w-0 truncate font-mono">{m.tags.map(tagText).join(' ')}</span> : null}
      </span>
    </button>
  );
}

/** `expired` once its last valid day has passed, else `stale`; nothing for a current or a superseded entry. */
function RetiredPill({ memory: m }: { memory: Memory }) {
  if (m.superseded_by !== null) return null;
  if (expired(m)) return <Pill tone="yellow">expired</Pill>;
  return m.stale_at ? <Pill tone="gray">stale</Pill> : null;
}

/** `#tag`; a `run:<ulid>` tag in the short run id format of the runs list (`#run 1a2b3c4d`, VM-428). */
export function tagText(tag: string): string {
  const run = /^run:([0-9a-z]{26})$/i.exec(tag);
  return run ? `#${shortRun(run[1]!)}` : `#${tag}`;
}

/** Query key of one entry by id. */
export const entryKey = (id: string) => ['memory', 'one', id] as const;

function useEntry(id: string, project: Project) {
  return useQuery({
    queryKey: entryKey(id),
    queryFn: async () => {
      const page = (await api.ops.listMemory({
        params: { id: project.id },
        query: { include_superseded: true, include_stale: true, 'filter[id]': id, limit: 1 } as never,
      })) as MemoryPageData;
      return page.items.find((m) => m.id === id) ?? null;
    },
  });
}

/** "Replaced by" with the entry that did it; "Supersedes" there leads back (VM-2837). */
function ReplacedBy({ id, project }: { id: string; project: Project }) {
  const [, setParams] = useLiveSearchParams();
  const q = useEntry(id, project);
  return (
    <Note>
      {'Replaced by '}
      <button
        type="button"
        className="text-start text-blue [overflow-wrap:anywhere] hover:underline"
        onClick={() =>
          setParams(
            (p) => {
              const n = new URLSearchParams(p);
              n.set('entry', id);
              n.set('superseded', '1');
              return n;
            },
            { replace: false },
          )
        }
      >
        {q.data?.title ?? 'a newer entry'}
      </button>
    </Note>
  );
}

/**
 * An entry outside the loaded list (deep link, a superseded one while hidden): asked by id (`filter[id]`, VM-697), so
 * an entry of any age opens; "not found" only for an id that no longer exists.
 */
function EntryById({
  id,
  project,
  onSupersede,
  onDeleted,
}: {
  id: string;
  project: Project;
  onSupersede: (m: Memory) => void;
  onDeleted: () => void;
}) {
  const q = useEntry(id, project);
  if (q.isPending) return <Note>Loading…</Note>;
  if (q.error && !q.data && !isNotFound(q.error)) return <QueryLoadError what="this entry" q={q} />;
  if (!q.data) return <EmptyState title="Entry not found">{q.error ? errorMessage(q.error) : null}</EmptyState>;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <QueryRefreshError what="this entry" q={q} />
      <EntryView memory={q.data} project={project} onSupersede={() => onSupersede(q.data!)} onDeleted={onDeleted} />
    </div>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
      <span className="text-tx3">{label}</span>
      {children}
    </div>
  );
}

function EntryView({
  memory: m,
  project,
  onSupersede,
  onDeleted,
}: {
  memory: Memory;
  project: Project;
  onSupersede: () => void;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const refused = useRefused();
  const [replacing, setReplacing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const del = useMutation({
    mutationFn: () => api.ops.deleteMemory({ params: { id: m.id } }),
    onSuccess: () => {
      setDeleting(false);
      void qc.invalidateQueries({ queryKey: ['memory'] });
      onDeleted();
    },
  });
  // VM-1595: stale by hand, or current again (which keeps it from going stale by itself).
  const staleness = useMutation({
    mutationFn: (stale: boolean) => api.ops.updateMemory({ params: { id: m.id }, body: { stale } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['memory'] }),
  });
  // VM-1764: a fact on the review clock is confirmed (still true: the clock restarts) or kept for good.
  const review = useMutation({
    mutationFn: (how: 'confirm' | 'keep') =>
      how === 'confirm'
        ? api.ops.confirmMemory({ params: { id: m.id } })
        : api.ops.updateMemory({ params: { id: m.id }, body: { keep: true } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['memory'] }),
  });
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  const superseded = m.superseded_by !== null;
  const stale = !superseded && Boolean(m.stale_at);
  const agedOut = stale && (m.stale_reason ?? '').startsWith('not confirmed for ');
  const onClock = m.kind === 'fact' && !superseded && !m.keep && !m.until && !m.until_task_id && (!stale || agedOut);
  return (
    <Card>
      <div className="flex flex-col gap-3 px-5 py-4 max-md:px-3">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone={KIND_TONE[m.kind as MemoryKindKey] ?? 'gray'}>
              {KIND_LABEL[m.kind as MemoryKindKey] ?? m.kind}
            </Pill>
            {superseded ? <Pill tone="gray">superseded</Pill> : null}
            <RetiredPill memory={m} />
            <span className="text-[12px] text-tx3" title={fullTime(m.created_at)}>
              {`by ${m.source} · ${ago(m.created_at)}`}
            </span>
          </div>
          <h2 className="text-[18px] font-[650] break-words">
            <TaskKeyText text={m.title} />
          </h2>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setEditing(true)}>
              <Pencil size={13} aria-hidden="true" />
              Edit
            </Button>
            {!superseded && m.kind !== 'run_summary' ? <Button onClick={onSupersede}>Supersede</Button> : null}
            {!superseded && m.kind !== 'run_summary' && m.kind !== 'state' ? (
              <Button
                disabled={refused !== null}
                title={refused ?? 'Mark other entries as replaced by this one'}
                onClick={() => setReplacing(true)}
              >
                Replaces…
              </Button>
            ) : null}
            {onClock ? (
              <>
                <Button
                  disabled={review.isPending}
                  title="Still true: restarts its review clock"
                  onClick={() => review.mutate('confirm')}
                >
                  <Check size={13} aria-hidden="true" />
                  Confirm
                </Button>
                {stale ? null : (
                  <Button
                    disabled={review.isPending}
                    title="Never goes stale by itself"
                    onClick={() => review.mutate('keep')}
                  >
                    Keep
                  </Button>
                )}
              </>
            ) : null}
            {!superseded && m.kind !== 'state' && m.kind !== 'run_summary' && !agedOut ? (
              <Button disabled={staleness.isPending} onClick={() => staleness.mutate(!stale)}>
                {stale ? 'Make current' : 'Mark stale'}
              </Button>
            ) : null}
            <Button
              kind="danger"
              label="Delete entry"
              onClick={() => {
                openClean(del);
                setDeleting(true);
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
            </Button>
          </div>
        </header>
        {staleness.error ? <Note tone="red">{errorMessage(staleness.error)}</Note> : null}
        {review.error ? <Note tone="red">{errorMessage(review.error)}</Note> : null}
        {stale ? (
          <Note>
            {`Stale since ${ago(m.stale_at!)}: ${m.stale_reason ?? 'no reason given'}. Runs no longer get it; search still finds it.`}
          </Note>
        ) : null}
        {superseded ? <ReplacedBy id={m.superseded_by!} project={project} /> : null}
        <SupersededList memory={m} project={project} />
        {m.body.trim() ? (
          <Markdown text={m.body} className="text-[14px]" />
        ) : (
          <p className="text-[13px] text-tx3">No text.</p>
        )}
        {m.reviewed_at && m.kind === 'fact' ? (
          <Meta label="Confirmed">
            <span title={fullTime(m.reviewed_at)}>{ago(m.reviewed_at)}</span>
          </Meta>
        ) : null}
        {m.until ? (
          <Meta label="Valid until">
            <span title={fullTime(m.until)}>{expiryDay(m.until)}</span>
          </Meta>
        ) : m.until_task_id ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] text-tx3">Valid until this task is done</span>
            <TaskChip id={m.until_task_id} board={board} />
          </div>
        ) : null}
        {m.lane_id ? (
          <ExpertOnly>
            <Meta label="Lane">
              <LaneName id={m.lane_id} projectId={project.id} />
            </Meta>
          </ExpertOnly>
        ) : null}
        {m.tags.length ? (
          <Meta label="Tags">
            {m.tags.map((t) => {
              // A run tag links to its run, in the short id format (VM-428).
              const run = /^run:([0-9a-z]{26})$/i.exec(t)?.[1];
              return run ? (
                <Link
                  key={t}
                  to={entityHref({ kind: 'run', project: project.slug, id: run.toUpperCase() })}
                  className="hover:underline"
                >
                  <Pill tone="blue" mono>
                    {shortRun(run)}
                  </Pill>
                </Link>
              ) : (
                <Pill key={t} tone="tx2" mono>
                  {t}
                </Pill>
              );
            })}
          </Meta>
        ) : null}
        {m.task_ids.length ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-[12px] text-tx3">Linked tasks</span>
            {m.task_ids.map((id) => (
              <TaskChip key={id} id={id} board={board} />
            ))}
          </div>
        ) : null}
      </div>
      {replacing ? <ReplacesDialog memory={m} project={project} onClose={() => setReplacing(false)} /> : null}
      {editing ? <EditDialog memory={m} project={project} onClose={() => setEditing(false)} /> : null}
      {deleting ? (
        <Dialog
          title={`Delete “${m.title}”?`}
          onClose={() => setDeleting(false)}
          actions={
            <>
              <Button onClick={() => setDeleting(false)}>Cancel</Button>
              <Button kind="danger" disabled={del.isPending} onClick={() => del.mutate()}>
                Delete
              </Button>
            </>
          }
        >
          <p>
            Agents no longer see it. To record that a decision changed, <strong>Supersede</strong> it instead — the old
            entry stays as history.
          </p>
          {del.error ? <ErrorLine className="mt-2">{errorMessage(del.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}

const input = INPUT;
const textarea = `${MONO_AREA} min-h-40`;

function LaneName({ id, projectId }: { id: string; projectId: string }) {
  const lane = useLanesById(projectId).get(id);
  return <span>{lane ? `${lane.key} ${lane.name}` : id}</span>;
}

/** Lane (expert mode) and expiry of an entry (VM-2837), folded until something is set. */
function MoreOptions({
  form,
  set,
  project,
}: {
  form: EntryForm;
  set: <K extends keyof EntryForm>(k: K, v: EntryForm[K]) => void;
  project: Project;
}) {
  const expert = useKitMode() !== 'simple';
  const [start] = useState(form);
  const lanes = [...useLanesById(project.id, expert).values()].filter((l) => l.status === 'open' || l.id === form.lane);
  // A stored task is known by its id: shown by its key.
  const stored = useQuery({
    queryKey: taskKey(start.untilTask),
    enabled: start.untilTask !== '',
    queryFn: () => api.ops.getTask({ params: { id: start.untilTask } }) as Promise<Task>,
    staleTime: 60_000,
  }).data;
  const task = form.untilTask && form.untilTask === start.untilTask ? (stored?.key ?? '') : form.untilTask;
  return (
    <OnDemand label="More options" always open={Boolean(start.until || start.untilTask || (expert && start.lane))}>
      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Valid until (the end of that day, UTC; empty = no end)</span>
          <input
            type="date"
            aria-label="Valid until"
            value={form.until}
            onChange={(e) => {
              set('until', e.target.value);
              if (e.target.value) set('untilTask', '');
            }}
            className={input}
          />
        </label>
        {expert || start.untilTask ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Or until this task is done</span>
            <input
              aria-label="Valid until task"
              value={task}
              placeholder="Task key"
              onChange={(e) => {
                set('untilTask', e.target.value);
                if (e.target.value) set('until', '');
              }}
              className={input}
            />
          </label>
        ) : null}
        {expert ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Lane (a decision goes stale when it closes)</span>
            <select aria-label="Lane" value={form.lane} onChange={(e) => set('lane', e.target.value)} className={input}>
              <option value="">None</option>
              {lanes.map((l) => (
                <option key={l.id} value={l.id}>
                  {`${l.key} ${l.name}${l.status === 'open' ? '' : ' (closed)'}`}
                </option>
              ))}
              {form.lane && !lanes.some((l) => l.id === form.lane) ? (
                <option value={form.lane}>Current lane</option>
              ) : null}
            </select>
          </label>
        ) : null}
      </div>
    </OnDemand>
  );
}

export function FormFields({
  form,
  set,
  withKind,
  project,
}: {
  /** Null: no lane or expiry (the project state). */
  project: Project | null;
  form: EntryForm;
  set: <K extends keyof EntryForm>(k: K, v: EntryForm[K]) => void;
  withKind: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      {withKind ? (
        <Segmented<EntryForm['kind']>
          label="Kind"
          value={form.kind}
          options={WRITABLE_KINDS}
          labels={{ decision: 'Decision', fact: 'Fact', note: 'Note' }}
          onChange={(v) => set('kind', v)}
        />
      ) : null}
      <label className="flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Title</span>
        <input aria-label="Title" value={form.title} onChange={(e) => set('title', e.target.value)} className={input} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Text (markdown)</span>
        <textarea
          aria-label="Text"
          value={form.body}
          rows={8}
          onChange={(e) => set('body', e.target.value)}
          className={textarea}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Tags (comma-separated)</span>
        <input
          aria-label="Tags"
          value={form.tags}
          onChange={(e) => set('tags', e.target.value)}
          placeholder="api, auth"
          className={input}
        />
      </label>
      {project ? <MoreOptions form={form} set={set} project={project} /> : null}
    </div>
  );
}

function conflictText(err: unknown): string {
  return err instanceof ApiError && err.code === 'version_conflict'
    ? 'Someone changed this entry meanwhile — close and open it again.'
    : errorMessage(err);
}

function EditDialog({ memory, project, onClose }: { memory: Memory; project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  // The entry as it was when the dialog opened: the live one follows other writers, so comparing the form with it would
  // send their old text back as an edit, at a version that always matches (VM-2615).
  const [m] = useState(memory);
  const [form, setForm] = useState(formOf(m));
  const set = <K extends keyof EntryForm>(k: K, v: EntryForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const patch = patchOf(m, form);
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateMemory({ params: { id: m.id }, body: patch as never }, { ifVersion: m.version }) as Promise<Memory>,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['memory'] });
      onClose();
    },
  });
  return (
    <Dialog
      size="form"
      title="Edit entry"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="primary"
            disabled={!form.title.trim() || Object.keys(patch).length === 0 || save.isPending}
            onClick={() => save.mutate()}
          >
            Save
          </Button>
        </>
      }
    >
      <FormFields form={form} set={set} withKind={false} project={m.kind === 'state' ? null : project} />
      {save.error ? <ErrorLine className="mt-2">{conflictText(save.error)}</ErrorLine> : null}
    </Dialog>
  );
}

function EntryDialog({
  project,
  supersedes,
  onClose,
  onSaved,
}: {
  project: Project;
  supersedes: Memory | null;
  onClose: () => void;
  onSaved: (m: Memory) => void;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<EntryForm>(() => successorForm(supersedes));
  const set = <K extends keyof EntryForm>(k: K, v: EntryForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  // VM-1765: a decision is offered the current decisions most like it; the ticked ones are superseded by it.
  const similar = useSimilarDecisions(project, form.kind === 'decision' ? form : null);
  const offered = (similar ?? []).filter((d) => d.id !== supersedes?.id);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const replaced = [
    ...(supersedes ? [supersedes.id] : []),
    ...offered.filter((d) => chosen.has(d.id)).map((d) => d.id),
  ];
  const create = useMutation({
    mutationFn: () =>
      api.ops.createMemory({
        params: { id: project.id },
        body: {
          kind: form.kind,
          title: form.title.trim(),
          body: form.body,
          tags: parseTags(form.tags),
          ...optionsOf(form),
          ...(supersedes ? { task_ids: supersedes.task_ids } : {}),
          ...(replaced.length === 1
            ? { supersedes: replaced[0] }
            : replaced.length > 1
              ? { supersedes: replaced }
              : {}),
        },
      }) as Promise<Memory>,
    onSuccess: (m) => {
      void qc.invalidateQueries({ queryKey: ['memory'] });
      onSaved(m);
    },
  });
  return (
    <Dialog
      size="form"
      title={supersedes ? `Supersede “${supersedes.title}”` : 'New memory entry'}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!form.title.trim() || create.isPending} onClick={() => create.mutate()}>
            {supersedes ? 'Save new version' : 'Create'}
          </Button>
        </>
      }
    >
      {supersedes ? <p className="mb-3 text-[12px] text-tx3">The old entry stays as superseded history.</p> : null}
      <FormFields form={form} set={set} withKind={!supersedes} project={project} />
      {form.kind === 'decision' && offered.length > 0 ? (
        <SimilarDecisions
          items={offered}
          chosen={chosen}
          onToggle={(id, on) =>
            setChosen((prev) => {
              const next = new Set(prev);
              if (on) next.add(id);
              else next.delete(id);
              return next;
            })
          }
        />
      ) : null}
      {create.error ? <ErrorLine className="mt-2">{errorMessage(create.error)}</ErrorLine> : null}
    </Dialog>
  );
}

/** The current decisions most like a draft (VM-1765), asked once the draft stopped changing for 400 ms. */
function useSimilarDecisions(
  project: Project,
  draft: { title: string; body: string } | null,
): SimilarDecision[] | null {
  const text = draft ? { title: draft.title.trim(), body: draft.body.slice(0, 4000) } : null;
  const [settled, setSettled] = useState(text);
  const key = JSON.stringify(text);
  useEffect(() => {
    const t = setTimeout(() => setSettled(text), 400);
    return () => clearTimeout(t);
  }, [key]);
  const q = useQuery({
    queryKey: ['memory', 'similar', project.id, settled],
    enabled: Boolean(settled?.title),
    staleTime: 30_000,
    queryFn: async () =>
      (
        (await api.ops.similarMemory({
          params: { id: project.id },
          query: { title: settled!.title, ...(settled!.body.trim() ? { body: settled!.body } : {}) },
        })) as { items: SimilarDecision[] }
      ).items,
  });
  return settled?.title ? (q.data ?? null) : null;
}

/** "Supersedes?" checkboxes under a new decision (VM-1765): the similar current decisions, best first. */
export function SimilarDecisions({
  items,
  chosen,
  onToggle,
}: {
  items: readonly SimilarDecision[];
  chosen: ReadonlySet<string>;
  onToggle: (id: string, on: boolean) => void;
}) {
  return (
    <fieldset className="mt-3 flex min-w-0 flex-col gap-1.5" data-testid="memory-similar">
      <legend className="mb-1 text-[12px] text-tx3">
        Similar current decisions — tick the ones this decision replaces (they stay as superseded history)
      </legend>
      {items.map((d) => (
        <label key={d.id} className="flex min-w-0 cursor-pointer items-start gap-2.5 text-[13px]">
          <input
            type="checkbox"
            aria-label={`Supersedes ${d.title}`}
            className="mt-0.5 size-4 shrink-0 accent-[var(--ac)]"
            checked={chosen.has(d.id)}
            onChange={(e) => onToggle(d.id, e.target.checked)}
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="break-words">{d.title}</span>
            <span className="text-[11px] text-tx3" title={fullTime(d.created_at)}>
              {`by ${d.source} · ${ago(d.created_at)}`}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** The entries this one superseded (VM-1765), oldest first; nothing while it replaced none. */
function SupersededList({ memory: m, project }: { memory: Memory; project: Project }) {
  const [, setParams] = useLiveSearchParams();
  const q = useQuery({
    queryKey: supersededKey(m.id),
    queryFn: async () =>
      (
        (await api.ops.listMemory({
          params: { id: project.id },
          query: {
            include_superseded: true,
            include_stale: true,
            'filter[superseded_by]': m.id,
            limit: 50,
          } as never,
        })) as MemoryPageData
      ).items,
  });
  const items = [...(q.data ?? [])].sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5" data-testid="memory-supersedes">
      <span className="text-[12px] text-tx3">Supersedes</span>
      {items.map((old) => (
        <button
          key={old.id}
          type="button"
          className="flex min-w-0 items-center gap-2 text-start text-[13px] hover:underline"
          onClick={() =>
            setParams(
              (p) => {
                const n = new URLSearchParams(p);
                n.set('entry', old.id);
                n.set('superseded', '1');
                return n;
              },
              { replace: false },
            )
          }
        >
          <span className="min-w-0 truncate text-tx2 line-through">{old.title}</span>
          <span className="shrink-0 text-[11px] text-tx3" title={fullTime(old.created_at)}>
            {ago(old.created_at)}
          </span>
        </button>
      ))}
    </div>
  );
}

/** Query key of the entries a memory entry superseded (VM-1765). */
export const supersededKey = (id: string) => ['memory', 'supersedes', id] as const;

/** The state a `version_conflict` answer carries, else null. */
export function conflictState(err: unknown): ProjectState | null {
  if (!(err instanceof ApiError) || err.code !== 'version_conflict') return null;
  return (err.details as { current?: ProjectState } | undefined)?.current ?? null;
}

/** The text being edited and the version of the state it started from. */
type StateDraft = { text: string; version: number };

/**
 * The project state being edited. When a run or the controller wrote the state meanwhile, the text saved now is shown
 * under the draft, and only a button that says so replaces it (VM-2576).
 */
export function StateEditor({
  draft,
  current,
  pending,
  error,
  onText,
  onSave,
  onCancel,
}: {
  draft: StateDraft;
  current: ProjectState;
  pending: boolean;
  error: string | null;
  onText: (text: string) => void;
  onSave: (ifVersion: number) => void;
  /** Leaves the editor; the page then shows the state saved now. */
  onCancel: () => void;
}) {
  // While saving, the state may already be the one being saved.
  const changed = !pending && current.version !== draft.version;
  return (
    <>
      <textarea
        aria-label="Project state"
        value={draft.text}
        maxLength={16_384}
        rows={14}
        onChange={(e) => onText(e.target.value)}
        className={textarea}
      />
      {changed ? (
        <div role="alert" className="flex min-w-0 flex-col gap-2 rounded-md border border-yellow px-3 py-2.5">
          <p className="text-[13px] text-tx">
            The project state changed while you were editing. This is the new text; copy what you need into yours, as
            “Save my text” replaces it.
          </p>
          <pre
            aria-label="New project state"
            tabIndex={0}
            className="max-h-64 overflow-auto rounded-md bg-s2 px-2.5 py-2 font-mono text-[12px] break-words whitespace-pre-wrap text-tx2"
          >
            {current.body || '(empty)'}
          </pre>
          <div>
            <Button onClick={onCancel}>Use the new text (drops yours)</Button>
          </div>
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <span className="flex-1 font-mono text-[11px] text-tx3">{`${draft.text.length} / 16384`}</span>
        <Button onClick={onCancel}>Cancel</Button>
        <Button kind="primary" disabled={pending} onClick={() => onSave(changed ? current.version : draft.version)}>
          {changed ? 'Save my text' : 'Save'}
        </Button>
      </div>
      {error ? <ErrorLine className="text-[12px]">{error}</ErrorLine> : null}
    </>
  );
}

function StateView({
  project,
  draft,
  setDraft,
}: {
  project: Project;
  draft: StateDraft | null;
  setDraft: (draft: StateDraft | null) => void;
}) {
  const qc = useQueryClient();
  const q = useProjectState(project.id);
  const save = useMutation({
    mutationFn: ({ body, ifVersion }: { body: string; ifVersion: number }) =>
      api.ops.putProjectState({ params: { id: project.id }, body: { body } }, { ifVersion }) as Promise<ProjectState>,
    onSuccess: (state) => {
      qc.setQueryData(projectStateKey(project.id), state);
      setDraft(null);
    },
    onError: (err) => {
      // Somebody wrote it first: the answer carries the text that is saved now, shown beside the draft (VM-2576).
      const now = conflictState(err);
      if (now) qc.setQueryData(projectStateKey(project.id), now);
    },
  });
  const stopEditing = () => {
    setDraft(null);
    save.reset();
  };
  if (q.error && !q.data) return <QueryLoadError what="the project state" q={q} />;
  if (!q.data) return <Note>Loading…</Note>;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <QueryRefreshError what="the project state" q={q} />
      <Card>
        <div className="flex flex-col gap-3 px-5 py-4 max-md:px-3">
          <header className="flex flex-wrap items-center gap-2">
            <Pill tone="yellow">state</Pill>
            <h2 className="flex-1 text-[18px] font-[650]">Project state</h2>
            <span className="text-[12px] text-tx3" title={q.data.updated_at ? fullTime(q.data.updated_at) : undefined}>
              {q.data.updated_at ? `updated ${ago(q.data.updated_at)}` : 'never written'}
            </span>
            {draft === null ? (
              <Button onClick={() => setDraft({ text: q.data.body, version: q.data.version })}>
                <Pencil size={13} aria-hidden="true" />
                Edit
              </Button>
            ) : null}
          </header>
          <p className="text-[12px] text-tx3">
            Compact current state; it goes into every run prompt (≤ 16 384 characters).
          </p>
          {draft !== null ? (
            <StateEditor
              draft={draft}
              current={q.data}
              pending={save.isPending}
              error={save.error && !conflictState(save.error) ? errorMessage(save.error) : null}
              onText={(text) => setDraft({ ...draft, text })}
              onSave={(ifVersion) => save.mutate({ body: draft.text, ifVersion })}
              onCancel={stopEditing}
            />
          ) : q.data.body.trim() ? (
            <Markdown text={q.data.body} className="text-[14px]" />
          ) : (
            <p className="text-[13px] text-tx3">Empty. Write it with Edit; the controller keeps it current.</p>
          )}
        </div>
      </Card>
    </div>
  );
}

/** Why an export cannot run (VM-2098: said here instead of a 409 from the master), or null. */
export function exportBlocked(repos: readonly Pick<Repo, 'role' | 'remote'>[] | undefined): string | null {
  if (!repos) return null;
  return repos.some((r) => r.role === 'workspace' && r.remote)
    ? null
    : 'Memory export needs a workspace repo with a remote in the git provider.';
}

/** "Export now" and its result dialog; phones start it from the ⋮ sheet (VM-1633). */
function useMemoryExport(project: Project): { run: () => void; pending: boolean; dialog: ReactNode } {
  const [result, setResult] = useState<MemoryExportResult | null>(null);
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
  });
  const blocked = exportBlocked(repos.data);
  const [explain, setExplain] = useState(false);
  const exp = useMutation({
    mutationFn: () => api.ops.exportMemory({ params: { id: project.id } }) as Promise<MemoryExportResult>,
    onSuccess: setResult,
  });
  const close = () => {
    setResult(null);
    setExplain(false);
    exp.reset();
  };
  return {
    run: () => (blocked ? setExplain(true) : exp.mutate()),
    pending: exp.isPending,
    dialog:
      result || exp.error || explain ? (
        <Dialog title="Memory export" onClose={close} actions={<Button onClick={close}>Close</Button>}>
          {explain && blocked ? (
            <p>{blocked}</p>
          ) : exp.error ? (
            <ErrorLine>{errorMessage(exp.error)}</ErrorLine>
          ) : result ? (
            <>
              <p>
                {result.commit ? `Committed ${result.commit.slice(0, 7)}:` : 'Nothing changed since the last export:'}
              </p>
              <ul className="mt-1 font-mono text-[12px]">
                {result.files.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </>
          ) : null}
        </Dialog>
      ) : null,
  };
}
