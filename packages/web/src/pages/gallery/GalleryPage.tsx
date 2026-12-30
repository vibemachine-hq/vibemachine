/**
 * Gallery (task VM-3126): the pictures, videos, sounds and PDFs of tasks, runs and chats as thumbnails, newest first,
 * of one project (its Gallery tab) or of all (`/gallery`). The filters live in the address; the list loads page by
 * page. A picture opens the shared viewer, video and audio play in their tile, two pictures can be compared.
 */
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { GalleryItem, GallerySource, Project } from '@vibem/shared';
import { Columns2, Download, ExternalLink, FileText, ImageOff, Music, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { ENTITY_HIT, ENTITY_LINK, EntityLink } from '../../ui/EntityLink.js';
import { BAR_INPUT } from '../../ui/fields.js';
import { ago, fullTime, shortId } from '../../ui/format.js';
import { Chip, EmptyState, ErrorLine, Note, QueryLoadError, QueryRefreshError, SCROLL_FADE } from '../../ui/kit.js';
import { LoadOlder, nextCursor, pageItems, refreshOf, type ListPage } from '../../ui/LoadOlder.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { openPictures } from '../../ui/pictureViewer.js';
import { useProjects } from '../../ui/projects.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { Sheet, SHEET_FIELD } from '../../ui/Sheet.js';
import { Button, buttonLook, Dialog } from '../controls.js';
import { contentUrl } from '../runs/contentUrl.js';
import { CompareView } from './CompareView.js';
import {
  activeFilters,
  comparePair,
  FILTER_KEYS,
  galleryQuery,
  MEDIA_FILTERS,
  MEDIA_LABELS,
  parseFilters,
  runRef,
  SOURCE_FILTERS,
  SOURCE_LABELS,
  sourceHref,
  sourceText,
  togglePick,
  type FilterKey,
  type GalleryFilters,
} from './galleryModel.js';

export const galleryKey = (query: Record<string, unknown>) => ['artifacts', 'gallery', query] as const;

function useGallery(f: GalleryFilters, project?: string) {
  return useInfiniteQuery({
    queryKey: galleryKey(galleryQuery(f, project)),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listGallery({ query: galleryQuery(f, project, pageParam) as never })) as ListPage<GalleryItem>,
    getNextPageParam: nextCursor,
    // Another filter keeps the tiles at hand until its own arrive.
    placeholderData: keepPreviousData,
  });
}

/** `project` = its Gallery tab; without it every project, with a project filter. */
export function GalleryPage({ project }: { project?: Pick<Project, 'id' | 'slug'> }) {
  const [params, setParams] = useLiveSearchParams();
  const filters = parseFilters(params);
  const q = useGallery(filters, project?.id);
  const phone = useMediaQuery(PHONE_QUERY);
  const [sheet, setSheet] = useState(false);
  const [picked, setPicked] = useState<GalleryItem[]>([]);
  const [comparing, setComparing] = useState(false);
  const [pdf, setPdf] = useState<GalleryItem | null>(null);
  const set = (change: Partial<GalleryFilters>) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(change)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  };
  const clear = () => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])));
  const items = pageItems(q.data);
  const pictures = items.filter((a) => a.media === 'image');
  const pair = comparePair(picked);
  // The phone shows the name beside its Filters button.
  const inSheet = activeFilters(filters, project ? ['name', 'project'] : ['name']);
  const filtered = !!filters.type || activeFilters(filters, project ? ['project'] : []) > 0;
  const fields = (stacked: boolean) => (
    <FilterFields filters={filters} onChange={set} items={items} projects={!project} stacked={stacked} />
  );
  return (
    <div className="mx-auto flex w-full max-w-[1240px] min-w-0 flex-col gap-3">
      <QueryRefreshError what="the gallery" q={refreshOf(q)} />
      <div className={`flex min-w-0 items-center gap-1.5 overflow-x-auto max-md:pb-1 ${SCROLL_FADE}`}>
        {(['', ...MEDIA_FILTERS] as const).map((t) => (
          <Chip key={t} active={filters.type === t} onClick={() => set({ type: t })}>
            {t ? MEDIA_LABELS[t] : 'All'}
          </Chip>
        ))}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <DelayedInput
          label="Name"
          placeholder="Search by name"
          value={filters.name}
          onChange={(name) => set({ name })}
          className="w-44 max-md:w-auto max-md:flex-1"
        />
        {phone ? (
          <Button onClick={() => setSheet(true)} label={inSheet ? `Filters, ${inSheet} set` : 'Filters'}>
            <SlidersHorizontal size={14} aria-hidden="true" />
            {inSheet ? `Filters ${inSheet}` : 'Filters'}
          </Button>
        ) : (
          fields(false)
        )}
        {filtered && !phone ? <Button onClick={clear}>Clear</Button> : null}
      </div>
      {sheet && phone ? (
        <Sheet title="Filters" label="Filters" onClose={() => setSheet(false)}>
          <div className="flex flex-col gap-3 px-4 pt-1 pb-3">
            {fields(true)}
            <div className="flex gap-2">
              <Button className="flex-1" onClick={clear} disabled={!filtered}>
                Clear
              </Button>
              <Button kind="primary" className="flex-1" onClick={() => setSheet(false)}>
                Done
              </Button>
            </div>
          </div>
        </Sheet>
      ) : null}
      {q.error && !q.data ? (
        <QueryLoadError what="the gallery" q={q} />
      ) : !q.data ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState title="Nothing found" action={<Button onClick={clear}>Clear the filters</Button>}>
            No picture, video, sound or PDF matches these filters.
          </EmptyState>
        ) : (
          <EmptyState title="Nothing here yet">
            Pictures, videos, sounds and PDFs attached to tasks, made by runs or sent in chats appear here.
          </EmptyState>
        )
      ) : (
        <ul
          aria-label="Gallery"
          aria-busy={q.isPlaceholderData || undefined}
          // One player at a time: starting one stops the others.
          onPlayCapture={(e) => {
            for (const m of e.currentTarget.querySelectorAll<HTMLMediaElement>('video, audio')) {
              if (m !== e.target) m.pause();
            }
          }}
          // Dense: a sound takes two columns, the next small tile fills the gap before it.
          className={`grid grid-flow-row-dense grid-cols-2 gap-2 md:grid-cols-[repeat(auto-fill,minmax(220px,1fr))] md:gap-3 ${q.isPlaceholderData ? 'opacity-60' : ''}`}
        >
          {items.map((a) => (
            <Tile
              key={a.id}
              item={a}
              showProject={!project}
              picked={picked.some((p) => p.id === a.id)}
              onPick={() => setPicked((p) => togglePick(p, a))}
              onOpen={(from) =>
                a.media === 'pdf'
                  ? setPdf(a)
                  : openPictures(
                      pictures.map((p) => ({ src: contentUrl(p.id), name: p.name, size: p.size })),
                      pictures.findIndex((p) => p.id === a.id),
                      from,
                    )
              }
            />
          ))}
        </ul>
      )}
      {q.isPlaceholderData ? null : <LoadOlder q={q} shown={items.length} what="files" />}
      {picked.length ? (
        <div
          role="region"
          aria-label="Compare"
          className="sticky bottom-3 z-10 mx-auto flex max-w-full min-w-0 items-center gap-2 rounded-lg border border-bd bg-s1 py-2 pr-2 pl-3 text-[13px] shadow-lg"
        >
          <span className="flex min-w-0 gap-1.5">
            {picked.map((p) => (
              <img
                key={p.id}
                src={contentUrl(p.id)}
                alt={p.name}
                title={p.name}
                className="size-8 shrink-0 rounded border border-bd bg-s2 object-contain"
              />
            ))}
          </span>
          <span className="min-w-0 text-tx2">{pair ? '2 pictures' : 'Pick a second picture'}</span>
          <Button kind="primary" disabled={!pair} onClick={() => setComparing(true)}>
            Compare
          </Button>
          <Button square label="Clear the selection" title="Clear the selection" onClick={() => setPicked([])}>
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      ) : null}
      {comparing && pair ? <CompareView pair={pair} onClose={() => setComparing(false)} /> : null}
      {pdf ? <PdfDialog item={pdf} onClose={() => setPdf(null)} /> : null}
    </div>
  );
}

/** The filters besides type and name: in the toolbar, or one under the other in the phone's sheet (`stacked`). */
function FilterFields({
  filters: f,
  onChange,
  items,
  projects,
  stacked,
}: {
  filters: GalleryFilters;
  onChange: (change: Partial<GalleryFilters>) => void;
  items: readonly GalleryItem[];
  projects: boolean;
  stacked: boolean;
}) {
  const lists = useId();
  const all = useProjects(projects).data ?? [];
  const tasks = new Map(items.flatMap((a) => a.tasks.map((t) => [t.key, t.title] as const)));
  const runs = new Map(items.flatMap((a) => (a.run ? [[shortId(a.run.id), a.run.mode] as const] : [])));
  const width = (w: string) => (stacked ? 'w-full' : w);
  const field = (label: string, control: ReactNode) =>
    stacked ? (
      <label className="flex min-w-0 flex-col gap-1">
        <span className={SHEET_FIELD}>{label}</span>
        {control}
      </label>
    ) : (
      control
    );
  const date = (key: Extract<FilterKey, 'from' | 'to'>, label: string) => (
    <label className={`flex min-w-0 gap-1 ${stacked ? 'flex-1 flex-col' : 'items-center text-[12px] text-tx3'}`}>
      <span className={stacked ? SHEET_FIELD : undefined}>{label}</span>
      <input
        type="date"
        aria-label={label}
        value={f[key]}
        min={key === 'to' ? f.from || undefined : undefined}
        max={key === 'from' ? f.to || undefined : undefined}
        onChange={(e) => onChange({ [key]: e.target.value })}
        className={`${BAR_INPUT} ${width('w-[132px]')}`}
      />
    </label>
  );
  return (
    <>
      {projects
        ? field(
            'Project',
            <select
              aria-label="Project"
              value={f.project}
              onChange={(e) => onChange({ project: e.target.value })}
              className={`${BAR_INPUT} ${width('max-w-44')}`}
            >
              <option value="">All projects</option>
              {all.map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>,
          )
        : null}
      {field(
        'Source',
        <select
          aria-label="Source"
          value={f.source}
          onChange={(e) => onChange({ source: e.target.value as GallerySource | '' })}
          className={`${BAR_INPUT} ${width('')}`}
        >
          <option value="">All sources</option>
          {SOURCE_FILTERS.map((s) => (
            <option key={s} value={s}>
              {SOURCE_LABELS[s]}
            </option>
          ))}
        </select>,
      )}
      {field(
        'Task',
        <DelayedInput
          label="Task"
          placeholder={stacked ? 'Task key' : 'Task'}
          value={f.task}
          onChange={(task) => onChange({ task })}
          list={`${lists}-tasks`}
          className={width('w-28')}
        />,
      )}
      {field(
        'Run',
        <DelayedInput
          label="Run"
          placeholder={stacked ? 'Run id or its last characters' : 'Run'}
          value={f.run}
          onChange={(run) => onChange({ run })}
          invalid={(run) => !!run && runRef(run) === null}
          list={`${lists}-runs`}
          className={width('w-28')}
        />,
      )}
      {stacked ? (
        <div className="flex gap-2">
          {date('from', 'From')}
          {date('to', 'To')}
        </div>
      ) : (
        <span className="flex items-center gap-2">
          {date('from', 'From')}
          {date('to', 'To')}
        </span>
      )}
      <datalist id={`${lists}-tasks`}>
        {[...tasks].map(([key, title]) => (
          <option key={key} value={key}>
            {title}
          </option>
        ))}
      </datalist>
      <datalist id={`${lists}-runs`}>
        {[...runs].map(([id, mode]) => (
          <option key={id} value={id}>{`${mode} run`}</option>
        ))}
      </datalist>
    </>
  );
}

const TYPING_MS = 300;

/** A text filter that applies when the typing pauses. */
function DelayedInput({
  label,
  placeholder,
  value,
  onChange,
  invalid,
  list,
  className = '',
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  invalid?: (v: string) => boolean;
  list?: string;
  className?: string;
}) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  // Changed from outside (Clear, Back): the field follows.
  useEffect(() => {
    if (value !== sent.current) setText(value);
    sent.current = value;
  }, [value]);
  const send = useEffectEvent(() => {
    const next = text.trim();
    if (next === sent.current) return;
    sent.current = next;
    onChange(next);
  });
  useEffect(() => {
    const timer = setTimeout(send, TYPING_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return (
    <input
      type="search"
      aria-label={label}
      aria-invalid={invalid?.(text.trim()) || undefined}
      placeholder={placeholder}
      value={text}
      list={list}
      onChange={(e) => setText(e.target.value)}
      className={`${BAR_INPUT} ${className}`}
    />
  );
}

export function Tile({
  item: a,
  showProject,
  picked,
  onPick,
  onOpen,
}: {
  item: GalleryItem;
  showProject: boolean;
  picked: boolean;
  onPick: () => void;
  onOpen: (from: HTMLElement) => void;
}) {
  const href = sourceHref(a);
  const source = sourceText(a);
  // A task's own file already names its task as the source.
  const tasks = a.source === 'task' ? a.tasks.slice(1) : a.tasks;
  const link = `${ENTITY_LINK} ${ENTITY_HIT}`;
  // One column leaves the browser's audio player no seek bar (VM-3151).
  const audio = a.media === 'audio';
  return (
    <li
      data-media={a.media}
      className={`${audio ? 'col-span-2' : ''} flex min-w-0 flex-col overflow-hidden rounded-lg border bg-s1 ${picked ? 'border-ac' : 'border-bd'}`}
    >
      <div className={`relative bg-s2 ${audio ? 'min-h-24 grow' : 'aspect-[4/3]'}`}>
        <TileMedia item={a} onOpen={onOpen} />
        {a.media === 'image' ? (
          <button
            type="button"
            aria-pressed={picked}
            aria-label={`Compare ${a.name}`}
            title={picked ? 'Do not compare' : 'Pick to compare'}
            onClick={onPick}
            className={`absolute top-1 right-1 flex size-8 items-center justify-center rounded-md border shadow-sm max-md:size-11 ${picked ? 'border-ac bg-ac text-white' : 'border-bd bg-s1/90 text-tx2 hover:text-tx'}`}
          >
            <Columns2 size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1 px-2.5 py-2 text-[12px] max-md:gap-2.5 max-md:text-[13px]">
        <span className="truncate font-mono" title={`${a.name} · ${formatSize(a.size)}`}>
          {a.name}
        </span>
        <span className="line-clamp-2 min-w-0 break-words text-tx2">
          {href ? (
            <Link to={href} title={source} className={link}>
              {source}
            </Link>
          ) : (
            source
          )}
        </span>
        {tasks.length ? (
          <span className="flex flex-wrap gap-x-2 text-tx3">
            {tasks.slice(0, 2).map((t) => (
              <EntityLink
                key={t.id}
                to={{ kind: 'task', project: a.project.slug, key: t.key }}
                title={t.title}
                className={ENTITY_HIT}
              >
                {t.key}
              </EntityLink>
            ))}
            {tasks.length > 2 ? <span>{`+${tasks.length - 2} more`}</span> : null}
          </span>
        ) : null}
        <span className="flex min-w-0 flex-wrap gap-x-2 text-tx3">
          {showProject ? (
            <EntityLink
              to={{ kind: 'project', slug: a.project.slug, internal: a.project.internal }}
              className={`min-w-0 break-words ${ENTITY_HIT}`}
            >
              {a.project.name}
            </EntityLink>
          ) : null}
          <time dateTime={a.created_at} title={fullTime(a.created_at)}>
            {ago(a.created_at)}
          </time>
        </span>
      </div>
    </li>
  );
}

function TileMedia({ item: a, onOpen }: { item: GalleryItem; onOpen: (from: HTMLElement) => void }) {
  const [failed, setFailed] = useState(false);
  const src = contentUrl(a.id);
  const center =
    'absolute inset-0 flex flex-col items-center justify-center gap-2 p-2 text-center text-[12px] text-tx3';
  if (failed && a.media !== 'image') {
    return (
      <div className={center}>
        <span>This browser cannot play the file.</span>
        <a href={src} download={a.name} className={buttonLook()}>
          <Download size={14} aria-hidden="true" />
          Download
        </a>
      </div>
    );
  }
  if (a.media === 'video') return <TileVideo src={src} name={a.name} onError={() => setFailed(true)} />;
  if (a.media === 'audio') {
    return (
      <div className={center}>
        <Music size={28} aria-hidden="true" />
        <audio
          controls
          preload="none"
          src={src}
          aria-label={a.name}
          onError={() => setFailed(true)}
          className="h-11 w-full"
        />
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-label={`${a.media === 'pdf' ? 'Open' : 'View'} ${a.name}`}
      onClick={(e) => onOpen(e.currentTarget)}
      className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[12px] text-tx3 hover:text-tx"
    >
      {a.media === 'pdf' ? (
        <>
          <FileText size={32} aria-hidden="true" />
          PDF
        </>
      ) : failed ? (
        <>
          <ImageOff size={28} aria-hidden="true" />
          Could not be loaded
        </>
      ) : (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="absolute inset-0 size-full object-contain"
        />
      )}
    </button>
  );
}

/** Plays in its tile. The file is asked for (its first frame only) once the tile comes near the window. */
function TileVideo({ src, name, onError }: { src: string; name: string; onError: () => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || near) return;
    if (typeof IntersectionObserver === 'undefined') return setNear(true);
    const seen = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), {
      rootMargin: '200px',
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [near]);
  return (
    <video
      ref={ref}
      controls
      playsInline
      preload="metadata"
      // Safari paints no frame before the start without a time.
      src={near ? `${src}#t=0.001` : undefined}
      aria-label={name}
      onError={onError}
      className="absolute inset-0 size-full bg-black object-contain"
    />
  );
}

/** PDFs come as downloads (never rendered from the master's address), so the page shows a copy of its own. */
function PdfDialog({ item, onClose }: { item: GalleryItem; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['artifacts', 'pdf', item.id],
    queryFn: async () => {
      const res = await fetch(contentUrl(item.id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Could not load ${item.name} (HTTP ${res.status}).`);
      return new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
    },
    staleTime: Infinity,
    gcTime: 0,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!q.data) return;
    const u = URL.createObjectURL(q.data);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [q.data]);
  return (
    <Dialog
      title={item.name}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <a href={contentUrl(item.id)} download={item.name} className={buttonLook()}>
            <Download size={14} aria-hidden="true" />
            Download
          </a>
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className={buttonLook()}>
              <ExternalLink size={14} aria-hidden="true" />
              Open in a new tab
            </a>
          ) : null}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      {q.error ? (
        <ErrorLine>{errorMessage(q.error)}</ErrorLine>
      ) : url ? (
        <iframe title={`PDF ${item.name}`} src={url} className="h-[65vh] w-full rounded border border-bd" />
      ) : (
        <Note>Loading…</Note>
      )}
    </Dialog>
  );
}
