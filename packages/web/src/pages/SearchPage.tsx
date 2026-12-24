/**
 * Global search (task 72, DESIGN §4 SearchResult, §5 "Search + palette"): `/search?q=…&types=task,inbox&project=<id>`.
 * A large query field (count + latency), type chips, a project select and the typed hits of `GET /search` (best
 * first) with the matched words highlighted. Each hit links to where the entity lives: tasks on their project board,
 * inbox items in the inbox, memory entries in the project's memory tab. The top bar's search navigates here.
 * Task 385: a date filter (`since=24h|7d|30d`) and a Files tab (`in=files`) that greps the selected project's
 * workspace through `GET /projects/:id/files/search` and links into Workbench · Files.
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import {
  SEARCH_MARK_END,
  SEARCH_MARK_START,
  type FilesSearch,
  type Repo,
  type SearchHit,
  type SearchType,
} from '@vibem/shared';
import { Search, SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Card, Chip, EmptyState, Note, Pill, SCROLL_FADE, StatusPill, type Tone } from '../ui/kit.js';
import { PHONE_QUERY, useMediaQuery } from '../ui/media.js';
import { useGoneProjectName, useProjectMap, useProjects } from '../ui/projects.js';
import { bringActiveIntoView } from '../ui/scroll.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { SHEET_FIELD, Sheet } from '../ui/Sheet.js';
import { ExpertOnly } from '../ui/simple.js';
import { Tag } from './controls.js';
import { reposKey } from './repos/ReposPage.js';

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────────────

/** Searchable types in chip order (SPEC §4.11; kept local so the bundle does not load the zod schemas). */
export const SEARCH_TYPE_CHIPS = ['task', 'inbox', 'memory', 'run'] as const satisfies readonly SearchType[];

export const SEARCH_TYPE_LABEL: Record<SearchType, string> = {
  task: 'Tasks',
  inbox: 'Inbox',
  memory: 'Memory',
  run: 'Transcripts',
};

/** Results per page of the search screen (API maximum is 100). */
export const SEARCH_PAGE_LIMIT = 50;

/** Per-type counts stop here on the master (`SEARCH_COUNT_CAP`, VM-699); kept local like the chip types. */
export const SEARCH_COUNT_CAP = 1000;
/** Highest `offset` the API takes (`offset + limit` stays within the count cap). */
export const SEARCH_MAX_OFFSET = 900;

export interface SearchData {
  items: SearchHit[];
  /** Hits per requested type over the whole match (VM-699), each capped at {@link SEARCH_COUNT_CAP}. */
  counts: Partial<Record<SearchType, number>>;
  /** Round trip of the request in ms (shown next to the count). */
  ms: number;
}

/** Date filter of the search page (task 385): hours back from now. */
export const SEARCH_SINCE = [
  { id: '', label: 'Any time', hours: 0 },
  { id: '24h', label: 'Last 24 hours', hours: 24 },
  { id: '7d', label: 'Last 7 days', hours: 168 },
  { id: '30d', label: 'Last 30 days', hours: 720 },
] as const;

/** `since` ISO time of a date filter id, to the minute (stable query keys); undefined = any time / unknown id. */
export function sinceOf(id: string | null, now = Date.now()): string | undefined {
  const hours = SEARCH_SINCE.find((s) => s.id === id)?.hours ?? 0;
  if (!hours) return undefined;
  return new Date(Math.floor((now - hours * 3_600_000) / 60_000) * 60_000).toISOString();
}

/** Query keys (all under `['search', …]`). */
export const searchKey = (
  q: string,
  types: readonly SearchType[],
  project: string | null,
  limit: number,
  since: string | null = null,
) =>
  [
    'search',
    'list',
    q,
    types.length ? [...types].sort().join(',') : 'all',
    project ?? 'all',
    limit,
    since ?? 'any',
  ] as const;

/** Query key of a further page (VM-699: Load more) of the list under {@link searchKey}. */
export const searchPageKey = (base: ReturnType<typeof searchKey>, offset: number) => [...base, offset] as const;

/** A count as shown: `1000+` at the cap. */
export function countText(n: number): string {
  return n >= SEARCH_COUNT_CAP ? `${SEARCH_COUNT_CAP}+` : String(n);
}

/** Total hits of the selected types (all types when none is selected); null = counts not known. */
export function totalOf(counts: SearchData['counts'] | undefined, types: readonly SearchType[]): number | null {
  if (!counts) return null;
  const list = types.length ? types : SEARCH_TYPE_CHIPS;
  return list.reduce((sum, t) => sum + (counts[t] ?? 0), 0);
}

/** `types=task,memory` → known types in chip order, duplicates and unknown values dropped. */
export function parseTypes(v: string | null): SearchType[] {
  const set = new Set((v ?? '').split(',').map((s) => s.trim()));
  return SEARCH_TYPE_CHIPS.filter((t) => set.has(t));
}

/** Toggle one type chip; selecting every type is the same as none (= all). */
export function toggleType(current: readonly SearchType[], t: SearchType): SearchType[] {
  const next = current.includes(t) ? current.filter((x) => x !== t) : [...current, t];
  const ordered = SEARCH_TYPE_CHIPS.filter((x) => next.includes(x));
  return ordered.length === SEARCH_TYPE_CHIPS.length ? [] : ordered;
}

export function searchTypeTone(type: SearchType): Tone {
  // Orange is for actions and counters that need the owner, not a result type (VM-379).
  return type === 'task' ? 'blue' : type === 'inbox' ? 'yellow' : type === 'run' ? 'tx2' : 'teal';
}

/**
 * Heading (`## `), quote (`> `) and list (`- `, `* `, `1. `) markers at a line start (after the snippet's leading `…`
 * or a hit delimiter): dropped from snippets (VM-379).
 */
const LINE_MARKERS = /^([ \t]*…?[\uE000\uE001]?)[ \t]*(?:#{1,6}|>|[-*+]|\d{1,3}[.)])[ \t]+/gm;

/** Snippet text without Markdown block markers, so memory snippets read as plain text. */
export function plainMarkdown(snippet: string): string {
  return (
    snippet
      .replace(LINE_MARKERS, '$1')
      // `[label](/inbox?item=…)` reads as its label (VM-572: phone snippets showed the raw link target); a link the
      // snippet cuts inside its target (`[label](/projects/sy…`) too, its cut kept as `…` (VM-1823).
      .replace(/\[([^\]\n]*)\]\(([^()\s]*)(\)|$)/g, (_, label: string, target: string, close: string) =>
        close ? label : `${label}${target.endsWith('…') ? '…' : ''}`,
      )
      // The snippet starts inside a link (`…export](/projects/x)`): the target goes, the label's text stays.
      .replace(/\]\([^()\s]*\)/g, '')
      // It ends inside the label (`… [milestone M1 do…`): the opening bracket goes.
      .replace(/\[(?=[^\]\n]*$)/, '')
  );
}

/** A Markdown bold pair (`**text**`, no space inside the markers); hit delimiters count as text. */
const BOLD = /\*\*(?=[^\s*])([^*]*?[^\s*])\*\*/g;
/**
 * The half of a bold pair the snippet cut off (VM-1823): a closing `**` glued to the end of a word (`…done** (1)`) or
 * an opening one glued to the start of one. Globs (`src/**`) and spaced asterisks (`2 ** 3`) are not markers.
 */
const CUT_BOLD = /(?<=[^\s*/])\*\*(?=[\s.,;:!?)\]\uE000\uE001]|$)|(?<=^|[\s([…\uE000\uE001])\*\*(?=[^\s*/])/g;

export interface SnippetPart {
  text: string;
  mark: boolean;
}

/**
 * Splits an API snippet (each hit between U+E000 and U+E001, task VM-359) into plain and marked parts. Markdown
 * `**bold**` of the content is never a hit: its paired markers are dropped and the text shown plain, and so is the half
 * of a pair the snippet cut off (VM-1823). Rendered as React text nodes, so nothing in the snippet is ever interpreted as HTML; an
 * unclosed or stray delimiter is dropped and its text kept plain.
 */
export function splitHighlights(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  const push = (text: string, mark: boolean) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.mark === mark) last.text += text;
    else parts.push({ text, mark });
  };
  let rest = plainMarkdown(snippet).replace(BOLD, '$1').replace(CUT_BOLD, '');
  while (rest) {
    const open = rest.indexOf(SEARCH_MARK_START);
    const close = open < 0 ? -1 : rest.indexOf(SEARCH_MARK_END, open + 1);
    if (close < 0) {
      push(rest.replaceAll(SEARCH_MARK_START, '').replaceAll(SEARCH_MARK_END, ''), false);
      break;
    }
    push(rest.slice(0, open).replaceAll(SEARCH_MARK_END, ''), false);
    push(rest.slice(open + 1, close).replaceAll(SEARCH_MARK_START, ''), true);
    rest = rest.slice(close + 1);
  }
  return parts;
}

/** Whether a hit's snippet says more than its title (VM-2765: memory hits repeated the title's first words). */
export function snippetAdds({ title, snippet }: Pick<SearchHit, 'title' | 'snippet'>): boolean {
  const plain = (text: string) =>
    splitHighlights(text)
      .map((p) => p.text)
      .join('')
      .replace(/^[\s…]+|[\s…]+$/g, '')
      .replace(/\s+/g, ' ')
      .toLowerCase();
  return !plain(title).includes(plain(snippet));
}

/**
 * Where a hit opens: task → its project board with the task drawer, inbox → the item's detail, memory → the entry in
 * the project's memory tab, run → the run's transcript (the Controller's runs: its page). `slugOf` maps project
 * ids to slugs (the id is used while projects load); `internal` tells the Controller's project.
 */
export function hitHref(
  hit: Pick<SearchHit, 'type' | 'id' | 'project_id'>,
  slugOf: (id: string) => string | undefined,
  internal: (id: string) => boolean = () => false,
): string {
  const id = encodeURIComponent(hit.id);
  if (hit.type === 'inbox') return `/inbox?item=${id}`;
  if (hit.type === 'run' && hit.project_id) {
    if (internal(hit.project_id)) return '/controller';
    return `/projects/${encodeURIComponent(slugOf(hit.project_id) ?? hit.project_id)}/runs/${id}`;
  }
  if (!hit.project_id) return hit.type === 'task' ? '/projects' : `/search`;
  const slug = encodeURIComponent(slugOf(hit.project_id) ?? hit.project_id);
  return hit.type === 'task' ? `/projects/${slug}/board?task=${id}` : `/projects/${slug}/memory?entry=${id}`;
}

/**
 * The query field's text once the URL's query became `q` (VM-2542): the field's own write (`written`) coming back leaves
 * what the user typed, its spaces and anything typed since; any other query (a top-bar search, Back) replaces it.
 */
export function fieldText(text: string, q: string, written: string): string {
  return q === written || q === text.trim() ? text : q;
}

/** `/search` URL for a query (and optional type/project filters). */
export function searchHref(q: string, types: readonly SearchType[] = [], project: string | null = null): string {
  const p = new URLSearchParams();
  if (q.trim()) p.set('q', q.trim());
  if (types.length) p.set('types', types.join(','));
  if (project) p.set('project', project);
  const s = p.toString();
  return s ? `/search?${s}` : '/search';
}

// ── Data ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function fetchSearch(
  q: string,
  types: readonly SearchType[],
  project: string | null,
  limit: number,
  since?: string,
  offset = 0,
): Promise<SearchData> {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const res = await api.ops.search({
    query: {
      q,
      limit,
      ...(types.length ? { types: types.join(',') } : {}),
      ...(project ? { project } : {}),
      ...(since ? { since } : {}),
      ...(offset ? { offset } : {}),
    } as never,
  });
  const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const body = res as { items: SearchHit[]; counts?: SearchData['counts'] };
  return { items: body.items, counts: body.counts ?? {}, ms: Math.round(ended - started) };
}

/** `value` after it stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ── Shared rendering ──────────────────────────────────────────────────────────────────────────────────────────────

/** Snippet text with the matched words in `<mark>` (orange 28 % tint). */
export function Highlighted({ snippet, className = '' }: { snippet: string; className?: string }) {
  return (
    <span className={className}>
      {splitHighlights(snippet).map((p, i) =>
        p.mark ? (
          <mark
            key={i}
            className="rounded-[3px] px-px text-tx"
            style={{ background: 'color-mix(in srgb, var(--ac) 28%, transparent)' }}
          >
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </span>
  );
}

/** The matching labels or tags of a hit (VM-2765). */
export function HitLabels({ labels }: { labels: readonly string[] | undefined }) {
  if (!labels?.length) return null;
  return (
    <span className="flex min-w-0 flex-wrap gap-1">
      {labels.map((l) => (
        <Tag key={l}>{l}</Tag>
      ))}
    </span>
  );
}

/** DESIGN §4 SearchResult: type pill + title + meta, snippet with highlights, matching labels as tags. */
export function SearchResultRow({ hit, href, project }: { hit: SearchHit; href: string; project: string }) {
  return (
    <li className="min-w-0 border-b border-bd last:border-b-0">
      <Link to={href} className="flex min-w-0 flex-col gap-1 px-4 py-3 hover:bg-s2 max-md:min-h-12">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 max-md:items-start">
          <Pill tone={searchTypeTone(hit.type)}>{hit.type}</Pill>
          {hit.key ? <span className="shrink-0 font-mono text-[12px] leading-5 text-tx2">{hit.key}</span> : null}
          {/* Phones: two lines of title, the pill at the first (VM-2765), the meta on its own line below (VM-379). */}
          <span
            className="min-w-0 flex-1 basis-40 text-[14px] leading-5 font-semibold break-words max-md:line-clamp-2 md:truncate"
            title={hit.title}
          >
            {hit.title}
          </span>
          {/* The title gets the space: the project name shrinks first (task 349). */}
          <span className="flex max-w-[40%] min-w-0 shrink items-center gap-1.5 text-[12px] text-tx3 max-md:max-w-full max-md:basis-full">
            <span className="min-w-0 truncate" title={project}>
              {project}
            </span>
            <StatusPill status={hit.status} />
          </span>
        </span>
        {snippetAdds(hit) ? (
          <Highlighted snippet={hit.snippet} className="line-clamp-2 text-[13px] break-words text-tx2" />
        ) : null}
        <HitLabels labels={hit.labels} />
      </Link>
    </li>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function SearchPage() {
  // Live: two filter changes in a row both stay in the URL (VM-1449).
  const [params, setParams] = useLiveSearchParams();
  const q = (params.get('q') ?? '').trim();
  const types = parseTypes(params.get('types'));
  const project = params.get('project') || null;
  const sinceId = params.get('since') || '';
  const since = sinceOf(sinceId);
  const inFiles = params.get('in') === 'files';

  const set = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace: true },
    );

  // The field follows the URL (top-bar searches while on this page) and pushes typing into it after 300 ms.
  const [text, setText] = useState(q);
  const written = useRef(q);
  useEffect(() => {
    const own = written.current;
    written.current = q;
    setText((t) => fieldText(t, q, own));
  }, [q]);
  const writeQuery = (typed: string) => {
    written.current = typed.trim();
    set({ q: written.current || null });
  };
  const debounced = useDebounced(text, 300);
  const typedRef = useRef(debounced);
  useEffect(() => {
    // Only a change of the debounced text writes the URL (a URL change alone must not write stale text back).
    if (typedRef.current === debounced) return;
    typedRef.current = debounced;
    if (debounced.trim() !== q) writeQuery(debounced);
  }, [debounced, q]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    writeQuery(text);
  };

  const listKey = searchKey(q, types, project, SEARCH_PAGE_LIMIT, sinceId || null);
  const search = useQuery({
    queryKey: listKey,
    queryFn: () => fetchSearch(q, types, project, SEARCH_PAGE_LIMIT, since),
    enabled: q.length > 0 && !inFiles,
    staleTime: 15_000,
  });
  // Load more (VM-699): further pages of the same merged list, `offset` = 50, 100, …; a new search starts over.
  const listId = listKey.join('\u0000');
  const [more, setMore] = useState({ listId, pages: 0 });
  const extraPages = more.listId === listId ? more.pages : 0;
  const extra = useQueries({
    queries: Array.from({ length: extraPages }, (_, i) => {
      const offset = (i + 1) * SEARCH_PAGE_LIMIT;
      return {
        queryKey: searchPageKey(listKey, offset),
        queryFn: () => fetchSearch(q, types, project, SEARCH_PAGE_LIMIT, since, offset),
        enabled: q.length > 0 && !inFiles,
        staleTime: 15_000,
      };
    }),
  });
  // The type chips count the query over every type, so unselected chips keep their numbers (VM-379); with no type
  // selected this is the same query as above.
  const counts = useQuery({
    queryKey: searchKey(q, [], project, SEARCH_PAGE_LIMIT, sinceId || null),
    queryFn: () => fetchSearch(q, [], project, SEARCH_PAGE_LIMIT, since),
    enabled: q.length > 0 && !inFiles,
    staleTime: 15_000,
  });
  const projects = useProjects();
  // With the internal project: run hits of the Controller (task VM-9).
  const projectMap = useProjectMap();
  const goneProject = useGoneProjectName(
    projectMap,
    search.data?.items.map((hit) => hit.project_id),
  );
  const projectName = (id: string | null) => {
    const p = id ? projectMap.get(id) : undefined;
    return id ? (p?.internal ? 'Controller' : (p?.name ?? goneProject(id) ?? 'project')) : 'Global';
  };
  const slugOf = (id: string) => projectMap.get(id)?.slug;
  const internalOf = (id: string) => projectMap.get(id)?.internal === true;

  const items = [...(search.data?.items ?? []), ...extra.flatMap((p) => p.data?.items ?? [])];
  const total = totalOf(search.data?.counts, types);
  const lastPage = extraPages === 0 ? search : extra[extraPages - 1];
  const nextOffset = (extraPages + 1) * SEARCH_PAGE_LIMIT;
  const lastFull = (lastPage?.data?.items.length ?? 0) >= SEARCH_PAGE_LIMIT;
  const loadingMore = extra.some((p) => p.isPending);
  const moreFailed = extra.find((p) => p.isError);
  const canLoadMore = lastFull && nextOffset <= SEARCH_MAX_OFFSET && (total === null || items.length < total);
  const filtered = types.length > 0 || project !== null || sinceId !== '';
  const fileProject = project ? projectMap.get(project) : undefined;

  // Phones: the type chips scroll in one row, date and project are in a sheet as in the Inbox (VM-2765).
  const phone = useMediaQuery(PHONE_QUERY);
  const [filtersOpen, setFiltersOpen] = useState(false);
  // An active chip beyond the edge (Files opened by a link) scrolls into view.
  const chipRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Sideways only: the page keeps the place Back put it at (VM-2612).
    if (phone && chipRow.current) bringActiveIntoView(chipRow.current, '[aria-pressed="true"]');
  }, [phone, inFiles]);
  const filterCount = (project ? 1 : 0) + (sinceId && !inFiles ? 1 : 0);
  const selectClass =
    'h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11 max-md:w-full max-md:text-[14px]';
  // File search has no date filter: hide it there rather than show a squeezed disabled select (task 410).
  const dateSelect = inFiles ? null : (
    <select
      aria-label="Date"
      value={sinceId}
      onChange={(e) => set({ since: e.target.value || null })}
      className={selectClass}
    >
      {SEARCH_SINCE.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  );
  const projectSelect = (
    <select
      aria-label="Project"
      value={project ?? ''}
      onChange={(e) => set({ project: e.target.value || null })}
      className={`${selectClass} md:w-52`}
    >
      <option value="">All projects</option>
      {(projects.data ?? []).map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );

  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <form role="search" onSubmit={submit} className="flex min-w-0 flex-col gap-1">
        <div className="relative min-w-0">
          <Search size={18} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-tx3" />
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search tasks, inbox and memory…"
            aria-label="Search query"
            autoFocus={!q}
            maxLength={500}
            className="h-12 w-full min-w-0 rounded-lg border border-bd bg-s1 pr-4 pl-11 text-[16px] text-tx placeholder:text-tx3"
          />
        </div>
        {q && search.data && !inFiles ? (
          <p className="text-[12px] text-tx2" aria-live="polite">
            <span className="font-mono">{total === null ? items.length : countText(total)}</span>
            {` result${(total ?? items.length) === 1 ? '' : 's'}`}
            {total !== null && items.length < total ? (
              <span className="text-tx3">{` · showing ${items.length}`}</span>
            ) : null}
            <ExpertOnly>
              {' · '}
              <span className="font-mono">{`${search.data.ms} ms`}</span>
            </ExpertOnly>
          </p>
        ) : null}
      </form>

      <div className="flex min-w-0 items-center gap-1.5 md:flex-wrap" role="group" aria-label="Filters">
        <div
          ref={chipRow}
          className={`flex min-w-0 items-center gap-1.5 md:flex-wrap max-md:flex-1 max-md:overflow-x-auto ${SCROLL_FADE}`}
        >
          <Chip active={!inFiles && types.length === 0} onClick={() => set({ types: null, in: null })}>
            All
          </Chip>
          {SEARCH_TYPE_CHIPS.map((t) => (
            <Chip
              key={t}
              active={!inFiles && types.includes(t)}
              onClick={() => set({ types: toggleType(types, t).join(',') || null, in: null })}
            >
              {SEARCH_TYPE_LABEL[t]}
              {/* Per-type counts over the whole match, not the merged page (VM-699); `1000+` at the cap. */}
              {q && counts.data ? (
                <span className="font-mono text-tx3">{countText(counts.data.counts[t] ?? 0)}</span>
              ) : null}
            </Chip>
          ))}
          <Chip active={inFiles} onClick={() => set({ in: inFiles ? null : 'files' })} label="Files">
            Files
            {/* Files are searched on demand: a dash keeps the chip row consistent (VM-379). */}
            <span className="font-mono text-tx3" title="Files are searched when you open this tab">
              –
            </span>
          </Chip>
        </div>
        {phone ? (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={filterCount ? `Filter (${filterCount} on)` : 'Filter'}
            onClick={() => setFiltersOpen(true)}
            className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-bd text-tx2 hover:bg-s2"
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            {filterCount ? (
              <span className="absolute -top-1 -right-1 min-w-4 rounded-full bg-ac px-1 text-center font-mono text-[10px] leading-4 font-semibold text-ac-tx">
                {filterCount}
              </span>
            ) : null}
          </button>
        ) : (
          <div className="ml-auto flex min-w-0 items-center gap-1.5 text-[12px] text-tx2">
            {dateSelect}
            <span>Project</span>
            {projectSelect}
          </div>
        )}
      </div>
      {phone && filtersOpen ? (
        <Sheet
          title="Filter"
          label="Filter"
          aside={
            <button
              type="button"
              onClick={() => set({ since: null, project: null })}
              className="h-11 px-2 text-[13px] text-blue"
            >
              Reset
            </button>
          }
          onClose={() => setFiltersOpen(false)}
        >
          <div className="flex flex-col gap-3 px-4 pb-3">
            {dateSelect ? (
              <div className="flex flex-col gap-1">
                <span className={SHEET_FIELD}>Time</span>
                {dateSelect}
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <span className={SHEET_FIELD}>Project</span>
              {projectSelect}
            </div>
          </div>
        </Sheet>
      ) : null}

      {inFiles ? (
        !q ? (
          <EmptyState title="Search the files of a project">
            Pick a project and type a file name or text; the project&apos;s workspace is searched on its node.
          </EmptyState>
        ) : !fileProject ? (
          <Card>
            {phone ? (
              <button
                type="button"
                aria-haspopup="dialog"
                className="min-h-11 px-4 text-start text-[13px] text-blue"
                onClick={() => setFiltersOpen(true)}
              >
                Choose a project to search its files
              </button>
            ) : (
              <Note>Choose a project to search its files.</Note>
            )}
          </Card>
        ) : (
          <FileResults q={q} project={fileProject} />
        )
      ) : !q ? (
        <EmptyState title="Search tasks, inbox and memory">
          Words are prefix-matched and all must occur. A task key like <span className="font-mono">SM-12</span> finds
          that task first.
        </EmptyState>
      ) : search.isPending ? (
        <Card>
          <Note>Searching…</Note>
        </Card>
      ) : search.isError ? (
        <Card>
          <Note tone="red">
            {`Search failed: ${errorMessage(search.error)}`}{' '}
            <button
              type="button"
              className="font-semibold text-ac hover:underline"
              onClick={() => void search.refetch()}
            >
              Retry
            </button>
          </Note>
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <Note>
            {`No results for “${q}”${filtered ? ' with these filters' : ''}.`}
            {filtered ? (
              <>
                {' '}
                <button
                  type="button"
                  className="font-semibold text-ac hover:underline"
                  onClick={() => set({ types: null, project: null, since: null })}
                >
                  Clear filters
                </button>
              </>
            ) : null}
          </Note>
        </Card>
      ) : (
        <Card>
          <ul aria-label="Search results">
            {items.map((hit) => (
              <SearchResultRow
                key={`${hit.type}:${hit.id}`}
                hit={hit}
                href={hitHref(hit, slugOf, internalOf)}
                project={projectName(hit.project_id)}
              />
            ))}
          </ul>
          {canLoadMore || loadingMore || moreFailed ? (
            <div className="flex flex-wrap items-center justify-center gap-2 border-t border-bd px-4 py-3 text-[12px] text-tx2">
              {moreFailed ? <Note tone="red">{`Could not load more: ${errorMessage(moreFailed.error)}`}</Note> : null}
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => (moreFailed ? void moreFailed.refetch() : setMore({ listId, pages: extraPages + 1 }))}
                className="h-8 rounded-md border border-bd bg-s1 px-3 font-semibold text-tx hover:bg-s2 disabled:opacity-60 max-md:h-11 max-md:w-full"
              >
                {loadingMore ? 'Loading…' : moreFailed ? 'Retry' : `Load ${SEARCH_PAGE_LIMIT} more`}
              </button>
            </div>
          ) : lastFull && total !== null && items.length < total ? (
            <p className="border-t border-bd px-4 py-3 text-center text-[12px] text-tx3">
              {`Showing the best ${items.length}. Narrow the search with more words or a filter to see the rest.`}
            </p>
          ) : null}
        </Card>
      )}
    </div>
  );
}

/** Workbench file search of one project (Files tab, task 385): matching names, then matching lines. */
function FileResults({ q, project }: { q: string; project: { id: string; slug: string; name: string } }) {
  // A project without repos has no files: say so instead of asking for a search that can only 404 (task 401).
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
  });
  const files = useQuery({
    queryKey: ['search', 'files', project.id, q],
    queryFn: () =>
      api.ops.getFilesSearch({ params: { id: project.id }, query: { q } as never }) as Promise<FilesSearch>,
    enabled: (repos.data?.length ?? 0) > 0,
    staleTime: 15_000,
    retry: false,
  });
  if (repos.data && repos.data.length === 0) {
    return (
      <Card>
        <Note>
          {`${project.name} has no repos yet, so there are no files to search. `}
          <Link
            to={`/projects/${encodeURIComponent(project.slug)}/settings?section=repos`}
            className="text-blue hover:underline"
          >
            Add a repo
          </Link>
        </Note>
      </Card>
    );
  }
  const href = (path: string) =>
    `/projects/${encodeURIComponent(project.slug)}/workbench/files?path=${encodeURIComponent(path)}`;
  if (files.isPending) {
    return (
      <Card>
        <Note>{`Searching the files of ${project.name}…`}</Note>
      </Card>
    );
  }
  if (files.isError) {
    return (
      <Card>
        <Note tone="red">{`File search failed: ${errorMessage(files.error)}`}</Note>
      </Card>
    );
  }
  const { names, matches, truncated } = files.data;
  if (names.length === 0 && matches.length === 0) {
    return (
      <Card>
        <Note>{`No file name or line in ${project.name} matches “${q}”.`}</Note>
      </Card>
    );
  }
  return (
    <Card>
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2" aria-live="polite">
        {`${names.length} file name${names.length === 1 ? '' : 's'} · ${matches.length} line${matches.length === 1 ? '' : 's'}${truncated ? ' (truncated)' : ''} in ${project.name}`}
      </p>
      <ul aria-label="File results">
        {names.map((path) => (
          <li key={`n:${path}`} className="border-b border-bd last:border-b-0">
            <Link to={href(path)} className="flex min-w-0 items-center gap-2 px-4 py-2 hover:bg-s2 max-md:min-h-12">
              <Pill tone="gray">file</Pill>
              <span className="min-w-0 truncate font-mono text-[13px]" title={path}>
                {path}
              </span>
            </Link>
          </li>
        ))}
        {matches.map((m, i) => (
          <li key={`m:${m.path}:${m.line}:${i}`} className="border-b border-bd last:border-b-0">
            <Link to={href(m.path)} className="flex min-w-0 flex-col gap-0.5 px-4 py-2 hover:bg-s2 max-md:min-h-12">
              <span className="min-w-0 truncate font-mono text-[12px] text-tx2" title={m.path}>
                {`${m.path}:${m.line}`}
              </span>
              <span className="min-w-0 truncate font-mono text-[12px] text-tx3">{m.text}</span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}
