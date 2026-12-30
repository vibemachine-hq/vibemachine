// Files for the owner (task VM-1414): a `files` card a controller or chat session posted with `vibem chat file` — per
// file the name, size and type, Download, and a preview: images inline (several as a carousel, VM-3121), text and JSON (pretty-printed) as the first
// lines in a collapsible block, loaded when opened. The files are artifacts of the session.
import { useQuery } from '@tanstack/react-query';
import type { ChatRequest, ChatRequestFilesSpec } from '@vibem/shared';
import { ChevronRight, Download, FileText, Files } from 'lucide-react';
import { useState } from 'react';
import { Pictures, RASTER_IMAGE } from '../ui/Pictures.js';
import { RequestShell } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

/** Most bytes a preview loads, and lines it shows. */
export const PREVIEW_MAX_BYTES = 256 * 1024;
export const PREVIEW_LINES = 40;

const TEXT = /^(text\/|application\/(json|xml|yaml|x-yaml|toml|javascript|x-sh|x-ndjson|sql|csv)\b)|\+(json|xml)$/;

export const fileUrl = (id: string) => `/api/v1/artifacts/${encodeURIComponent(id)}/content`;

/** `1.2 MB`, `14 KB`, `512 B`. */
export function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** What the type chip says: `JSON`, `PNG`, `text`, else the extension or `file`. */
export function fileType(name: string, mime: string): string {
  if (mime === 'application/json' || /\+json$/.test(mime)) return 'JSON';
  if (mime.startsWith('image/')) return mime.slice(6).replace('svg+xml', 'svg').toUpperCase();
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1];
  if (ext) return ext.toLowerCase();
  return mime.startsWith('text/') ? 'text' : 'file';
}

/** How a file previews: an image, text (JSON pretty-printed), or none (binary, too large). */
export function previewKind(f: { mime: string; size: number }): 'image' | 'text' | null {
  if (RASTER_IMAGE.test(f.mime)) return 'image';
  if (TEXT.test(f.mime) && f.size <= PREVIEW_MAX_BYTES) return 'text';
  return null;
}

/** The text a preview shows: JSON pretty-printed, at most {@link PREVIEW_LINES} lines; `more` = lines left out. */
export function previewText(text: string, mime: string): { text: string; more: number } {
  let shown = text;
  if (mime === 'application/json' || /\+json$/.test(mime)) {
    try {
      shown = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // not valid JSON: as it is
    }
  }
  const lines = shown.replace(/\n$/, '').split('\n');
  return { text: lines.slice(0, PREVIEW_LINES).join('\n'), more: Math.max(0, lines.length - PREVIEW_LINES) };
}

type FileItem = Required<ChatRequestFilesSpec['files'][number]>;

const pictureOf = (f: FileItem) => ({ src: fileUrl(f.artifact_id), name: f.name, size: f.size });

export function FilesRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestFilesSpec;
  const files = spec.files.map((f) => ({
    artifact_id: f.artifact_id,
    name: f.name ?? f.artifact_id,
    mime: f.mime ?? 'application/octet-stream',
    size: f.size ?? 0,
  }));
  // Several pictures are one carousel (VM-3121); a single one stays in its file's row, like every other file.
  const pictures = files.filter((f) => previewKind(f) === 'image');
  const several = pictures.length > 1;
  const rows = several ? files.filter((f) => !pictures.includes(f)) : files;
  const title = spec.title ?? (files.length === 1 ? files[0]!.name : `${files.length} files`);
  return (
    <RequestShell
      request={request}
      title={title}
      state={request.state}
      lead="Files from"
      icon={<Files size={13} className="shrink-0" aria-hidden="true" />}
    >
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      {several ? (
        <div className="mt-2">
          <Pictures images={pictures.map(pictureOf)} />
        </div>
      ) : null}
      {rows.length ? (
        <ul className="mt-2 flex flex-col gap-2" data-testid="chat-files">
          {rows.map((f) => (
            <FileRow key={f.artifact_id} file={f} />
          ))}
        </ul>
      ) : null}
    </RequestShell>
  );
}

function FileRow({ file }: { file: FileItem }) {
  const kind = previewKind(file);
  const [open, setOpen] = useState(false);
  return (
    <li data-chat-file={file.name} className="min-w-0 rounded-md border border-bd bg-s1">
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
        <FileText size={14} className="shrink-0 text-tx3" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-mono text-[12px] text-tx" title={file.name}>
            {file.name}
          </span>
          <span className="block text-[11px] text-tx3">{`${fileType(file.name, file.mime)} · ${fileSize(file.size)}`}</span>
        </span>
        {kind === 'text' ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] text-tx2 hover:bg-s2 max-md:h-11"
          >
            <ChevronRight size={12} className={`transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
            Preview
          </button>
        ) : null}
        <a
          href={fileUrl(file.artifact_id)}
          download={file.name}
          aria-label={`Download ${file.name}`}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2.5 text-[12px] font-semibold text-tx hover:bg-s3 max-md:h-11 max-md:px-3"
        >
          <Download size={13} aria-hidden="true" />
          <span className="max-md:sr-only">Download</span>
        </a>
      </div>
      {kind === 'image' ? (
        <div className="px-2.5 pb-2.5">
          <Pictures images={[pictureOf(file)]} />
        </div>
      ) : null}
      {kind === 'text' && open ? <TextPreview file={file} /> : null}
    </li>
  );
}

function TextPreview({ file }: { file: FileItem }) {
  const q = useQuery({
    queryKey: ['artifacts', file.artifact_id, 'preview'],
    queryFn: async () => {
      const res = await fetch(fileUrl(file.artifact_id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`could not load the file (HTTP ${res.status})`);
      return previewText(await res.text(), file.mime);
    },
    staleTime: Infinity,
  });
  return (
    <div className="border-t border-bd px-2.5 py-2">
      {q.error ? (
        <p role="alert" className="text-[12px] text-red">
          {(q.error as Error).message}
        </p>
      ) : !q.data ? (
        <p className="text-[12px] text-tx3">Loading…</p>
      ) : (
        <>
          <pre
            data-testid="file-preview"
            className="max-h-80 overflow-auto rounded bg-s2 p-2 font-mono text-[11px] leading-[1.5] whitespace-pre"
          >
            {q.data.text}
          </pre>
          {q.data.more ? (
            <p className="mt-1 text-[11px] text-tx3">{`… ${q.data.more} more line${q.data.more === 1 ? '' : 's'} — download the file for all of it`}</p>
          ) : null}
        </>
      )}
    </div>
  );
}
