/**
 * File viewer of Workbench · Files (task 168, DESIGN `CodeViewer` / `ImageCompare`): one header pattern (path, size,
 * mime, Copy path, Download) over the body for the file's kind — highlighted code with line numbers, rendered
 * Markdown (with a Source toggle), images with zoom and a side-by-side compare, SVG (as an image, never inline), PDF in
 * the browser's viewer, binaries and too-large files as info with a Download link to `GET /files/raw` (VM-692).
 * `FileView` takes a `FilesRead`, so artifacts can reuse it.
 */
import { useQuery } from '@tanstack/react-query';
import { FILES_DOWNLOAD_MAX_BYTES, type FilesRead } from '@vibem/shared';
import { Columns2, Copy, Download, Maximize2, Minus, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { CodeLine, langOf } from '../../transcript/highlight.js';
import { Markdown } from '../../transcript/markdown.js';
import { copyText } from '../../ui/clipboard.js';
import { Card, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { plural } from '../../ui/format.js';
import { Button, Segmented } from '../controls.js';
import {
  baseName,
  contentBytes,
  filesKey,
  fileSize,
  imageSrc,
  isImagePath,
  languageName,
  lineCount,
  nextZoom,
  splitPath,
  STATUS_WORD,
  viewerKind,
  type TreeEntry,
  type Zoom,
} from './model.js';
import { BAR_INPUT } from '../../ui/fields.js';

/** Lines rendered before "Show all" (big generated files stay responsive). */
const CODE_PREVIEW_LINES = 3000;

/** The transcript Markdown sizes headings for chat; a file preview steps them h1 > h2 > h3 like a document. */
const MD_HEADINGS =
  "[&_[aria-level='1']]:text-[22px] [&_[aria-level='1']]:font-bold [&_[aria-level='2']]:text-[18px] [&_[aria-level='3']]:text-[15px]";

export function useFileRead(projectId: string, source: Record<string, string>, path: string | null) {
  const q = { ...source, path: path ?? '' };
  return useQuery({
    queryKey: filesKey(projectId, 'read', q),
    queryFn: () => api.ops.getFilesRead({ params: { id: projectId }, query: q as never }) as Promise<FilesRead>,
    enabled: path !== null,
    retry: false,
  });
}

export function FileViewer({
  projectId,
  source,
  path,
  line = null,
  compare,
  images,
  onCompare,
}: {
  projectId: string;
  source: Record<string, string>;
  path: string;
  /** Line to jump to and highlight (a content-search hit). */
  line?: number | null;
  compare: string | null;
  /** Tree entries: image files among them are offered for "Compare with". */
  images: readonly TreeEntry[];
  onCompare: (path: string | null) => void;
}) {
  const file = useFileRead(projectId, source, path);
  const other = useFileRead(projectId, source, compare);
  if (file.error) {
    return (
      <Card>
        <ViewerHeader path={path} />
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(file.error)}</ErrorLine>
      </Card>
    );
  }
  if (!file.data) {
    return (
      <Card>
        <ViewerHeader path={path} />
        <Note>Loading…</Note>
      </Card>
    );
  }
  const kind = viewerKind(file.data);
  const raw = `/api/v1/projects/${encodeURIComponent(projectId)}/files/raw?${new URLSearchParams({ ...source, path })}`;
  const status = images.find((e) => e.path === path)?.status ?? null;
  const candidates = images.filter((e) => e.type === 'file' && e.path !== path && isImagePath(e.path));
  return (
    <FileView
      file={file.data}
      rawUrl={raw}
      status={status}
      line={line}
      compare={
        kind === 'image' || kind === 'svg'
          ? {
              candidates: candidates.map((e) => e.path),
              path: compare,
              file: other.data ?? null,
              error: other.error ? errorMessage(other.error) : null,
              onChange: onCompare,
            }
          : undefined
      }
    />
  );
}

/**
 * Before/after of an image in Workbench · Files › Diff (VM-693, DESIGN §5): the file at the diff base (a commit of the
 * repo mirror) beside the browsed side (the ref or the live run's worktree). An added image shows only the after side,
 * a deleted one only the before side.
 */
export function DiffImages({
  projectId,
  source,
  base,
  path,
  status,
}: {
  projectId: string;
  source: Record<string, string>;
  /** The diff's base commit. */
  base: string;
  path: string;
  status: 'A' | 'M' | 'D';
}) {
  const repo: Record<string, string> = source.repo ? { repo: source.repo } : {};
  const before = useFileRead(projectId, { ...repo, ref: base }, status === 'A' ? null : path);
  const after = useFileRead(projectId, source, status === 'D' ? null : path);
  const pane = (q: typeof before, label: string, newer: boolean): ImagePaneSource => ({
    src: q.data ? imageSrc(q.data) : null,
    label,
    newer,
    error: q.error ? errorMessage(q.error) : q.data && !imageSrc(q.data) ? (q.data.hint ?? 'No preview.') : null,
  });
  const old = pane(before, `before · ${base.slice(0, 8)}`, false);
  const now = pane(after, 'after', true);
  return (
    <div className="p-2">
      <ImageCompare main={status === 'A' ? now : old} other={status === 'M' ? now : null} />
    </div>
  );
}

interface CompareProps {
  candidates: readonly string[];
  path: string | null;
  file: FilesRead | null;
  error: string | null;
  onChange: (path: string | null) => void;
}

/** A read file with its header and the body for its kind. */
export function FileView({
  file,
  rawUrl = null,
  status = null,
  line = null,
  compare,
}: {
  file: FilesRead;
  /**
   * Download of the file's bytes from the node (`GET /files/raw`, VM-692): the Download of binaries and too-large
   * files, whose content the read does not carry. Without it they have no Download.
   */
  rawUrl?: string | null;
  /** The file's git status letter in the tree (`M`, `A`, …): a pill in the header (VM-710). */
  status?: string | null;
  line?: number | null;
  compare?: CompareProps | undefined;
}) {
  const kind = viewerKind(file);
  // A search hit in Markdown opens the source, where the line exists.
  const [source, setSource] = useState(line !== null);
  useEffect(() => {
    if (line !== null) setSource(true);
  }, [line, file.path]);
  return (
    <Card>
      <ViewerHeader
        path={file.path}
        status={status}
        meta={fileMeta(file, kind)}
        download={
          kind !== 'too_large' && kind !== 'binary'
            ? file
            : rawUrl && file.size <= FILES_DOWNLOAD_MAX_BYTES
              ? { href: rawUrl, name: baseName(file.path) }
              : null
        }
        extra={
          kind === 'markdown' ? (
            <Segmented
              label="Markdown view"
              value={source ? 'source' : 'preview'}
              options={['preview', 'source'] as const}
              labels={{ preview: 'Preview', source: 'Source' }}
              onChange={(v) => setSource(v === 'source')}
            />
          ) : null
        }
      />
      {kind === 'code' || (kind === 'markdown' && source) ? (
        <CodeView text={file.content ?? ''} lang={langOf(file.path)} line={line} />
      ) : kind === 'markdown' ? (
        <div className="px-5 py-4">
          <Markdown text={file.content ?? ''} className={`max-w-[80ch] text-[14px] ${MD_HEADINGS}`} />
        </div>
      ) : kind === 'image' || kind === 'svg' ? (
        <ImageView file={file} compare={compare} />
      ) : kind === 'pdf' ? (
        <PdfView file={file} />
      ) : kind === 'empty' ? (
        <Note>Empty file.</Note>
      ) : (
        <div className="flex flex-col gap-1 px-4 py-4 text-[13px]">
          <p>{kind === 'too_large' ? 'Too large to show here.' : 'Binary file — no preview.'}</p>
          {file.hint ? <p className="text-tx3">{file.hint}</p> : null}
        </div>
      )}
    </Card>
  );
}

/**
 * `TypeScript · 182 lines · 6.3 KB` (VM-710, DESIGN §4 CodeViewer): language and lines for text files, the mime type
 * only for files without text (images, PDFs, binaries).
 */
export function fileMeta(file: FilesRead, kind = viewerKind(file)): string {
  const text = kind === 'code' || kind === 'markdown';
  const parts = text
    ? [languageName(file.path, file.mime), plural(lineCount(file.content ?? ''), 'line')]
    : [file.mime];
  return [...parts, fileSize(file.size)].filter(Boolean).join(' · ');
}

function ViewerHeader({
  path,
  status = null,
  meta,
  download,
  extra,
}: {
  path: string;
  status?: string | null;
  meta?: string;
  /** The read file (its content becomes the download), or a link to the raw download (VM-692). */
  download?: FilesRead | { href: string; name: string } | null;
  extra?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <header className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-bd px-4 py-2">
      {/* Long paths cut their directories, never the file name (VM-710). */}
      <h2 className="flex min-w-0 flex-[1_1_8rem] font-mono text-[12px] font-semibold" title={path}>
        {splitPath(path).dir ? <span className="min-w-0 truncate text-tx3">{splitPath(path).dir}</span> : null}
        <span className="max-w-full shrink-0 truncate">{splitPath(path).name}</span>
      </h2>
      {status && STATUS_WORD[status] ? (
        <Pill tone={status === 'D' ? 'red' : status === 'A' ? 'green' : 'yellow'}>{STATUS_WORD[status]}</Pill>
      ) : null}
      {meta ? <span className="shrink-0 font-mono text-[11px] text-tx3">{meta}</span> : null}
      <span className="flex shrink-0 items-center gap-1.5">
        {extra}
        <Button label="Copy path" title="Copy path" onClick={() => void copyText(path).then(setCopied)}>
          <Copy size={14} aria-hidden="true" />
          <span className="max-md:hidden">{copied ? 'Copied' : 'Path'}</span>
        </Button>
        {download && 'href' in download ? (
          <DownloadLink href={download.href} name={download.name} />
        ) : download ? (
          <DownloadButton file={download} />
        ) : null}
      </span>
    </header>
  );
}

function DownloadButton({ file }: { file: FilesRead }) {
  return (
    <Button
      label={`Download ${baseName(file.path)}`}
      title="Download"
      onClick={() => {
        const bytes = contentBytes(file);
        if (!bytes) return;
        const url = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
        const a = document.createElement('a');
        a.href = url;
        a.download = baseName(file.path);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}
    >
      <Download size={14} aria-hidden="true" />
    </Button>
  );
}

/** The Download of files without content in the read: a plain link to the attachment, the browser saves it. */
function DownloadLink({ href, name }: { href: string; name: string }) {
  return (
    <a
      href={href}
      download={name}
      aria-label={`Download ${name}`}
      title="Download"
      className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
    >
      <Download size={14} aria-hidden="true" />
    </a>
  );
}

function CodeView({ text, lang, line }: { text: string; lang: string; line: number | null }) {
  const lines = useMemo(() => text.replace(/\n$/, '').split('\n'), [text]);
  const [all, setAll] = useState(line !== null && line > CODE_PREVIEW_LINES);
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (line === null) return;
    if (line > CODE_PREVIEW_LINES) setAll(true);
    const row = pre.current?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    const box = pre.current?.parentElement;
    if (!row || !box) return;
    // Scroll only the code box when it scrolls itself (desktop), so the project header stays in view (task 355);
    // on a phone the box grows with the page and the page scrolls instead.
    if (box.scrollHeight > box.clientHeight) {
      const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      box.scrollTop = Math.max(0, top - box.clientHeight / 2 + row.clientHeight / 2);
    } else row.scrollIntoView({ block: 'center' });
  }, [line, lines, all]);
  const shown = all ? lines : lines.slice(0, CODE_PREVIEW_LINES);
  const width = String(lines.length).length;
  return (
    <div className="max-h-[calc(100vh-240px)] overflow-auto max-lg:max-h-none">
      <pre ref={pre} className="min-w-max py-2 font-mono text-[12px] leading-[19px]" aria-label="File content">
        {shown.map((l, k) => (
          <div
            key={k}
            id={`L${k + 1}`}
            data-line={k + 1}
            aria-current={line === k + 1 ? 'location' : undefined}
            className={`flex pr-4 ${line === k + 1 ? 'bg-yellow/20' : 'hover:bg-s2'}`}
          >
            <span
              className="sticky left-0 shrink-0 bg-s1 pr-3 pl-3 text-right text-tx3 select-none"
              style={{ minWidth: `calc(${width}ch + 1.5rem)` }}
              aria-hidden="true"
            >
              {k + 1}
            </span>
            <span>
              <CodeLine line={l} lang={lang} />
            </span>
          </div>
        ))}
      </pre>
      {lines.length > CODE_PREVIEW_LINES ? (
        <button type="button" onClick={() => setAll((a) => !a)} className="m-3 text-[12px] text-blue hover:underline">
          {all ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      ) : null}
    </div>
  );
}

function ImageView({ file, compare }: { file: FilesRead; compare?: CompareProps | undefined }) {
  const src = imageSrc(file);
  if (!src) return <Note>No preview.</Note>;
  const other =
    compare?.path != null
      ? {
          src: compare.file ? imageSrc(compare.file) : null,
          label: compare.file?.path ?? compare.path,
          error: compare.error,
        }
      : null;
  return (
    <ImageCompare
      main={{ src, label: file.path }}
      other={other}
      controls={
        compare && compare.candidates.length > 0 ? (
          <>
            <label className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3">
              <Columns2 size={14} aria-hidden="true" />
              <select
                aria-label="Compare with"
                value={compare.path ?? ''}
                onChange={(e) => compare.onChange(e.target.value || null)}
                className={`${BAR_INPUT} max-w-[240px]`}
              >
                <option value="">Compare with…</option>
                {compare.candidates.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            {compare.path ? (
              <Button label="Close compare" onClick={() => compare.onChange(null)}>
                <X size={14} aria-hidden="true" />
              </Button>
            ) : null}
          </>
        ) : null
      }
    />
  );
}

export interface ImagePaneSource {
  /** Image URL (data: or same-origin), null while loading. */
  src: string | null;
  label: string;
  error?: string | null;
  /** The newer of two compared panes: orange border and a "newer" mark (DESIGN §4 `ImageCompare`, VM-393). */
  newer?: boolean;
}

/**
 * DESIGN `ImageCompare`: zoom (Fit, 100 %, steps) over one image or two side by side (stacked on phones). Used by the
 * Workbench file viewer and the run's screenshot gallery (task 377); `controls` sit at the toolbar's right end.
 */
export function ImageCompare({
  main,
  other = null,
  controls = null,
  onFullScreen,
}: {
  main: ImagePaneSource;
  other?: ImagePaneSource | null;
  controls?: ReactNode;
  /** Adds a Full screen button. */
  onFullScreen?: () => void;
}) {
  const [zoom, setZoom] = useState<Zoom>('fit');
  const pane = (p: ImagePaneSource) => (
    <figure className="flex min-w-0 flex-1 flex-col gap-1">
      <figcaption className="flex min-w-0 items-baseline gap-1.5 font-mono text-[11px] text-tx3" title={p.label}>
        <span className="min-w-0 truncate">{p.label}</span>
        {other && p.newer ? <span className="shrink-0 font-sans font-semibold text-ac">newer</span> : null}
      </figcaption>
      <div
        data-newer={other && p.newer ? '' : undefined}
        className={`flex max-h-[calc(100vh-300px)] min-h-40 items-start justify-center-safe overflow-auto rounded-md border p-2 max-lg:max-h-[70vh] ${other && p.newer ? 'border-ac' : 'border-bd'}`}
        style={{
          backgroundImage:
            'repeating-conic-gradient(color-mix(in srgb, var(--tx3) 14%, transparent) 0% 25%, transparent 0% 50%)',
          backgroundSize: '16px 16px',
        }}
      >
        {p.error ? (
          <ErrorLine className="self-center text-[13px]">{p.error}</ErrorLine>
        ) : p.src ? (
          <img
            src={p.src}
            alt={baseName(p.label)}
            className={zoom === 'fit' ? 'h-auto max-w-full' : 'max-w-none'}
            style={zoom === 'fit' ? undefined : { zoom }}
          />
        ) : (
          <p className="self-center text-[13px] text-tx3">Loading…</p>
        )}
      </div>
    </figure>
  );
  return (
    <div className="flex flex-col gap-2 px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button label="Zoom out" onClick={() => setZoom((z) => nextZoom(z, -1))} disabled={zoom === 'fit'}>
          <Minus size={14} aria-hidden="true" />
        </Button>
        {/* "auto" while fitted: the Fit button beside it already says "Fit" (task 398). */}
        <span
          className="w-12 text-center font-mono text-[12px]"
          aria-live="polite"
          title={zoom === 'fit' ? 'Fitted to the pane' : undefined}
        >
          {zoom === 'fit' ? 'auto' : `${zoom * 100}%`}
        </span>
        <Button label="Zoom in" onClick={() => setZoom((z) => nextZoom(z, 1))} disabled={zoom === 4}>
          <Plus size={14} aria-hidden="true" />
        </Button>
        <Button onClick={() => setZoom('fit')} disabled={zoom === 'fit'}>
          Fit
        </Button>
        <Button onClick={() => setZoom(1)} disabled={zoom === 1}>
          100%
        </Button>
        {onFullScreen ? (
          <Button label="Full screen" onClick={onFullScreen}>
            <Maximize2 size={14} aria-hidden="true" />
          </Button>
        ) : null}
        {controls ? (
          <>
            <span className="flex-1" />
            {controls}
          </>
        ) : null}
      </div>
      {other ? (
        <div className="flex min-w-0 gap-3 max-md:flex-col" aria-label="Image compare">
          {pane(main)}
          {pane(other)}
        </div>
      ) : (
        pane(main)
      )}
    </div>
  );
}

function PdfView({ file }: { file: FilesRead }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const bytes = contentBytes(file);
    if (!bytes) return;
    const u = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  if (!url) return <Note>Loading…</Note>;
  return (
    <div className="flex flex-col gap-1 p-2">
      <iframe title={`PDF ${baseName(file.path)}`} src={url} className="h-[75vh] w-full rounded border border-bd" />
      <a href={url} target="_blank" rel="noreferrer" className="self-start px-1 text-[12px] text-blue hover:underline">
        Open in a new tab
      </a>
    </div>
  );
}
