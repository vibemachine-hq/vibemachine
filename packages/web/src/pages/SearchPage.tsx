/**
 * Global search (task 72, DESIGN §4 SearchResult, §5 "Search + palette"): `/search?q=…&types=task,inbox&project=<id>`.
 * A large query field (count + latency), type chips, a project select and the typed hits of `GET /search` (best
 * first) with the matched words highlighted. Each hit links to where the entity lives: tasks on their project board,
 * inbox items in the inbox, memory entries in the project's memory tab. The top bar's search navigates here.
 */
import { useQuery } from '@tanstack/react-query';
import type { SearchHit, SearchType } from '@vibem/shared';
import { Search } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Card, Chip, EmptyState, Note, Pill, StatusPill, type Tone } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────────────────────────────────────────

/** Searchable types in chip order (SPEC §4.11; kept local so the bundle does not load the zod schemas). */
export const SEARCH_TYPE_CHIPS = ['task', 'inbox', 'memory'] as const satisfies readonly SearchType[];

export const SEARCH_TYPE_LABEL: Record<SearchType, string> = { task: 'Tasks', inbox: 'Inbox', memory: 'Memory' };

/** Results per page of the search screen (API maximum is 100). */
export const SEARCH_PAGE_LIMIT = 50;

export interface SearchData {
  items: SearchHit[];
  /** Round trip of the request in ms (shown next to the count). */
  ms: number;
}

/** Query keys (all under `['search', …]`). */
export const searchKey = (q: string, types: readonly SearchType[], project: string | null, limit: number) =>
  ['search', 'list', q, types.length ? [...types].sort().join(',') : 'all', project ?? 'all', limit] as const;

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
  return type === 'task' ? 'blue' : type === 'inbox' ? 'ac' : 'teal';
}

export interface SnippetPart {
  text: string;
  mark: boolean;
}

/**
 * Splits an API snippet (hits wrapped in `**…**`) into plain and marked parts. Rendered as React text nodes, so
 * nothing in the snippet is ever interpreted as HTML; an unclosed `**` is kept as plain text.
 */
export function splitHighlights(snippet: string): SnippetPart[] {
  const pieces = snippet.split('**');
  const parts: SnippetPart[] = [];
  const push = (text: string, mark: boolean) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.mark === mark) last.text += text;
    else parts.push({ text, mark });
  };
  pieces.forEach((text, i) => {
    const unclosed = i % 2 === 1 && i === pieces.length - 1;
    push(unclosed ? `**${text}` : text, i % 2 === 1 && !unclosed);
  });
  return parts;
}

/**
 * Where a hit opens: task → its project board with the task drawer, inbox → the item's detail, memory → the entry in
 * the project's memory tab. `slugOf` maps project ids to slugs (the id is used while projects load).
 */
export function hitHref(
  hit: Pick<SearchHit, 'type' | 'id' | 'project_id'>,
  slugOf: (id: string) => string | undefined,
): string {
  const id = encodeURIComponent(hit.id);
  if (hit.type === 'inbox') return `/inbox?item=${id}`;
  if (!hit.project_id) return hit.type === 'task' ? '/projects' : `/search`;
  const slug = encodeURIComponent(slugOf(hit.project_id) ?? hit.project_id);
  return hit.type === 'task' ? `/projects/${slug}/board?task=${id}` : `/projects/${slug}/memory?entry=${id}`;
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
): Promise<SearchData> {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const res = await api.ops.search({
    query: {
      q,
      limit,
      ...(types.length ? { types: types.join(',') } : {}),
      ...(project ? { project } : {}),
    } as never,
  });
  const ended = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return { items: (res as { items: SearchHit[] }).items, ms: Math.round(ended - started) };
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

/** DESIGN §4 SearchResult: type pill + title + meta, snippet with highlights. */
export function SearchResultRow({ hit, href, project }: { hit: SearchHit; href: string; project: string }) {
  return (
    <li className="min-w-0 border-b border-bd last:border-b-0">
      <Link to={href} className="flex min-w-0 flex-col gap-1 px-4 py-3 hover:bg-s2 max-md:min-h-12">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Pill tone={searchTypeTone(hit.type)}>{hit.type}</Pill>
          {hit.key ? <span className="shrink-0 font-mono text-[12px] text-tx2">{hit.key}</span> : null}
          <span className="min-w-0 flex-1 basis-40 truncate text-[14px] font-semibold" title={hit.title}>
            {hit.title}
          </span>
          {/* The title gets the space: the project name shrinks first (task 349). */}
          <span className="flex max-w-[40%] min-w-0 shrink items-center gap-1.5 text-[12px] text-tx3 max-md:max-w-full">
            <span className="min-w-0 truncate" title={project}>
              {project}
            </span>
            <StatusPill status={hit.status} />
          </span>
        </span>
        {hit.snippet ? (
          <Highlighted snippet={hit.snippet} className="line-clamp-2 text-[13px] break-words text-tx2" />
        ) : null}
      </Link>
    </li>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const q = (params.get('q') ?? '').trim();
  const types = parseTypes(params.get('types'));
  const project = params.get('project') || null;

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
  useEffect(() => setText(q), [q]);
  const debounced = useDebounced(text, 300);
  const typedRef = useRef(debounced);
  useEffect(() => {
    // Only a change of the debounced text writes the URL (a URL change alone must not write stale text back).
    if (typedRef.current === debounced) return;
    typedRef.current = debounced;
    if (debounced.trim() !== q) set({ q: debounced.trim() || null });
  }, [debounced, q]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    set({ q: text.trim() || null });
  };

  const search = useQuery({
    queryKey: searchKey(q, types, project, SEARCH_PAGE_LIMIT),
    queryFn: () => fetchSearch(q, types, project, SEARCH_PAGE_LIMIT),
    enabled: q.length > 0,
    staleTime: 15_000,
  });
  const projects = useProjects();
  const projectMap = new Map((projects.data ?? []).map((p) => [p.id, p]));
  const projectName = (id: string | null) => (id ? (projectMap.get(id)?.name ?? 'project') : 'Global');
  const slugOf = (id: string) => projectMap.get(id)?.slug;

  const items = search.data?.items ?? [];
  const filtered = types.length > 0 || project !== null;

  return (
    <div className="mx-auto flex max-w-[960px] min-w-0 flex-col gap-3">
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
        {q && search.data ? (
          <p className="text-[12px] text-tx2" aria-live="polite">
            <span className="font-mono">{items.length}</span>
            {` result${items.length === 1 ? '' : 's'}${items.length >= SEARCH_PAGE_LIMIT ? ' (top)' : ''} · `}
            <span className="font-mono">{`${search.data.ms} ms`}</span>
          </p>
        ) : null}
      </form>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filters">
        <Chip active={types.length === 0} onClick={() => set({ types: null })}>
          All
        </Chip>
        {SEARCH_TYPE_CHIPS.map((t) => (
          <Chip
            key={t}
            active={types.includes(t)}
            onClick={() => set({ types: toggleType(types, t).join(',') || null })}
            count={q && search.data && (types.length === 0 || types.includes(t)) ? countOf(items, t) : undefined}
          >
            {SEARCH_TYPE_LABEL[t]}
          </Chip>
        ))}
        <label className="ml-auto flex items-center gap-1.5 text-[12px] text-tx2 max-md:ml-0 max-md:w-full">
          <span>Project</span>
          <select
            value={project ?? ''}
            onChange={(e) => set({ project: e.target.value || null })}
            className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11 max-md:flex-1 md:w-52"
          >
            <option value="">All projects</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {!q ? (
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
                  onClick={() => set({ types: null, project: null })}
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
                href={hitHref(hit, slugOf)}
                project={projectName(hit.project_id)}
              />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function countOf(items: readonly SearchHit[], t: SearchType): number {
  return items.filter((h) => h.type === t).length;
}
