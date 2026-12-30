/**
 * Project · Settings › Files (VM-3075, SPEC §17.46): large files outside git, added once and seen read-only by every
 * run at `/vibem/files` on any node. The section shows how much they take and may take, adds files and folders (the
 * upload is `projectFilesUpload.ts`: it goes on while other pages are open and after a lost connection), lists one
 * folder (`?dir=`), and says which nodes hold a copy.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, ProjectFileCopy, ProjectFileItem, ProjectFiles } from '@vibem/shared';
import { PROJECT_FILES_PATH, projectFilesSize } from '@vibem/shared/light';
import { Download, File as FileIcon, Folder, Link2, Trash2 } from 'lucide-react';
import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { CommandLine } from '../../ui/CommandLine.js';
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { ago, plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill, QueryLoadError, QueryRefreshError, type Tone } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { Button, ConfirmDialog } from '../controls.js';
import {
  dismissUpload,
  droppedEntries,
  pickedFiles,
  pickProblem,
  resumeUpload,
  startUpload,
  stopUpload,
  useUpload,
  type PickedEntry,
  type UploadState,
} from './projectFilesUpload.js';

export const projectFilesKey = (projectId: string, dir: string) => ['projects', projectId, 'files', dir] as const;

/** Unfinished uploads listed at once. */
const UPLOADS_SHOWN = 10;
const ICON =
  'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s3 hover:text-tx max-md:size-11';

const percent = (done: number, total: number) => (total === 0 ? 100 : Math.floor((done / total) * 100));

function Bar({ label, value }: { label: string; value: number }) {
  return (
    <span
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      className="block h-1 w-full overflow-hidden rounded bg-s3"
    >
      <span className="block h-full bg-ac transition-[width]" style={{ width: `${value}%` }} />
    </span>
  );
}

/** What a node's copy is worth to the next run there. */
export function copyState(c: ProjectFileCopy): { word: string; tone: Tone; text: string } {
  if (c.current) return { word: 'complete', tone: 'green', text: projectFilesSize(c.bytes) };
  if (c.state === 'fetching')
    return {
      word: 'copying',
      tone: 'blue',
      text: `${projectFilesSize(c.bytes_done)} of ${projectFilesSize(c.bytes_total)}`,
    };
  if (c.state === 'failed') return { word: 'failed', tone: 'red', text: c.error ?? 'The reason is not known.' };
  return { word: 'incomplete', tone: 'gray', text: `${projectFilesSize(c.bytes)}; the next run there copies the rest` };
}

export function ProjectFilesSection({ project }: { project: Project }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const [params] = useSearchParams();
  const dir = params.get('dir') ?? '';
  const upload = useUpload(project.id);
  const q = useQuery({
    queryKey: projectFilesKey(project.id, dir),
    queryFn: () =>
      api.ops.getProjectFiles({ params: { id: project.id }, query: dir ? { dir } : {} }) as Promise<ProjectFiles>,
    refetchInterval: (s) => (s.state.data?.copies.some((c) => c.state === 'fetching') ? 3_000 : 30_000),
  });
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [over, setOver] = useState(false);
  const [removing, setRemoving] = useState<ProjectFileItem | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['projects', project.id, 'files'] });
  const remove = useMutation({
    mutationFn: (path: string) => api.ops.removeProjectFiles({ params: { id: project.id }, query: { path } }),
    onSuccess: () => {
      setRemoving(null);
      void refresh();
    },
  });
  const discard = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) await api.ops.cancelProjectFileUpload({ params: { id: project.id, upload: id } });
    },
    onSettled: refresh,
  });

  const v = q.data;
  if (!v)
    return q.error ? (
      <Card>
        <QueryLoadError what="the project's files" q={q} />
      </Card>
    ) : (
      <Skeleton title control />
    );

  const refused = me && me.scope !== 'owner' ? 'Only the owner can change the files.' : null;
  const busy = upload?.status === 'running' || reading;
  const take = (entries: PickedEntry[]) => {
    const found = pickProblem(entries, v.limit_bytes);
    setProblem(found);
    if (!found) startUpload(project.id, entries);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (refused || busy) return;
    setReading(true);
    droppedEntries(e.dataTransfer, dir)
      .then(take, (err: unknown) => setProblem(errorMessage(err)))
      .finally(() => setReading(false));
  };
  const open = (to: string) => {
    const next = new URLSearchParams(params);
    if (to) next.set('dir', to);
    else next.delete('dir');
    return `?${next.toString()}`;
  };
  // The files this page is sending have their own progress above.
  const unfinished = upload?.status === 'running' ? [] : v.uploads;
  // `rev` covers only what runs get: it is null too when every file lost its content on the master.
  const empty = v.rev === null && v.missing === 0 && v.uploads.length === 0;

  return (
    <div className="flex flex-col gap-3">
      <QueryRefreshError what="the project's files" q={q} />
      <Card>
        <CardHeader title="Large files for every run" />
        <div className="flex flex-col gap-3 px-4 py-3 text-[13px] text-tx2">
          <p>
            Add game builds, datasets or media once: every run of this project sees them read-only at{' '}
            <code className="font-mono text-[12px] text-tx">{PROJECT_FILES_PATH}</code>, on any node. They never enter
            git, and no other project can read them.
          </p>
          <p data-testid="project-files-use" className="text-tx3">
            {`${projectFilesSize(v.stored_bytes)} of ${projectFilesSize(v.limit_bytes)} used`}
            {v.available_bytes === null ? '' : ` · room for ${projectFilesSize(v.available_bytes)} on the master`}
            {' · '}
            {v.in_backups ? 'in backups' : 'not in backups'}
            {' · '}
            <Link
              to={`/projects/${encodeURIComponent(project.slug)}/settings?setting=project_files.max_gb`}
              className="text-blue hover:underline"
            >
              Change the limit
            </Link>
          </p>
          <div
            data-testid="project-files-drop"
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={onDrop}
            className={`flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-3 ${over ? 'border-ac bg-s2' : 'border-bd'}`}
          >
            <Picker input={fileInput} label="Files to add" onPick={(files) => take(pickedFiles(files, dir))} />
            <Picker
              input={folderInput}
              label="Folder to add"
              folder
              onPick={(files) => take(pickedFiles(files, dir))}
            />
            <Button
              kind="primary"
              title={refused ?? undefined}
              disabled={busy || !!refused}
              onClick={() => fileInput.current?.click()}
            >
              Add files…
            </Button>
            <Button
              title={refused ?? undefined}
              disabled={busy || !!refused}
              onClick={() => folderInput.current?.click()}
            >
              Add a folder…
            </Button>
            <span className="min-w-0 text-[12px] text-tx3">
              {reading ? (
                'Reading the folder…'
              ) : (
                <>
                  <span className="max-md:hidden">{`or drop them here${dir ? ', ' : ''}`}</span>
                  {dir ? `into ${dir}` : ''}
                </>
              )}
            </span>
          </div>
          {problem ? <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{problem}</ErrorLine> : null}
          {upload ? <UploadPanel projectId={project.id} upload={upload} /> : null}
          {empty ? null : (
            <details className="text-[12px] text-tx3">
              <summary className="cursor-pointer max-md:py-3">Links and executable bits</summary>
              <CliHint slug={project.slug} />
            </details>
          )}
        </div>
      </Card>

      {unfinished.length ? (
        <Card>
          <CardHeader
            title="Unfinished uploads"
            right={
              <Button
                disabled={discard.isPending || !!refused}
                onClick={() => discard.mutate(unfinished.map((u) => u.id))}
              >
                {discard.isPending ? 'Discarding…' : unfinished.length === 1 ? 'Discard' : 'Discard all'}
              </Button>
            }
          />
          <Note>Add the same files again to go on where they stopped. After 7 days they are dropped.</Note>
          <ul className="divide-y divide-bd border-t border-bd text-[13px]">
            {unfinished.slice(0, UPLOADS_SHOWN).map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                <span className="min-w-0 flex-1 basis-[200px] [overflow-wrap:anywhere]">{u.path}</span>
                <span className="text-[12px] text-tx3">
                  {`${projectFilesSize(u.offset)} of ${projectFilesSize(u.size)} · ${ago(u.updated_at)}`}
                </span>
              </li>
            ))}
            {unfinished.length > UPLOADS_SHOWN ? (
              <li className="px-4 py-2 text-[12px] text-tx3">{`and ${unfinished.length - UPLOADS_SHOWN} more`}</li>
            ) : null}
          </ul>
          {discard.error ? (
            <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(discard.error)}</ErrorLine>
          ) : null}
        </Card>
      ) : null}

      {empty ? (
        <Card>
          <div className="px-4 py-3 text-[13px] text-tx2">
            <p className="font-[600] text-tx">No files yet</p>
            <CliHint slug={project.slug} />
          </div>
        </Card>
      ) : (
        <Card>
          <CardHeader
            title={<Path dir={dir} open={open} />}
            right={dir === '' ? `${plural(v.files, 'file')} · ${projectFilesSize(v.bytes)}` : undefined}
          />
          {v.missing ? (
            <p className="px-4 pt-3 text-[13px] text-red">
              {`${plural(v.missing, 'file')} lost the content on the master (a restore from a backup without project files); runs do not see them. Add them again.`}
            </p>
          ) : null}
          {v.items.length === 0 ? <Note>Nothing here.</Note> : null}
          <ul className="divide-y divide-bd text-[13px]">
            {v.items.map((i) => (
              <Item
                key={i.path}
                item={i}
                projectId={project.id}
                href={open(i.path)}
                onRemove={
                  refused
                    ? null
                    : () => {
                        remove.reset();
                        setRemoving(i);
                      }
                }
              />
            ))}
          </ul>
          {v.truncated ? <Note>{`Only the first ${v.items.length} are shown.`}</Note> : null}
        </Card>
      )}

      {v.rev !== null || v.copies.length ? (
        <Card>
          <CardHeader title="Copies on nodes" />
          {v.copies.length === 0 ? (
            <Note>No node has them yet. A node copies them before its first run of this project.</Note>
          ) : (
            <ul className="divide-y divide-bd text-[13px]">
              {v.copies.map((c) => (
                <Copy key={c.node_id} copy={c} />
              ))}
            </ul>
          )}
        </Card>
      ) : null}

      {removing ? (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          action="Remove"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing.path)}
          onClose={() => setRemoving(null)}
        >
          {removing.type === 'dir'
            ? `The folder ${removing.path} with ${plural(removing.files, 'file')} (${projectFilesSize(removing.size)})`
            : `${removing.path}${removing.type === 'file' ? ` (${projectFilesSize(removing.size)})` : ''}`}
          {' is deleted on the master and on every node. A run that uses it now keeps it until it ends.'}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function Picker({
  input,
  label,
  folder = false,
  onPick,
}: {
  input: React.RefObject<HTMLInputElement | null>;
  label: string;
  folder?: boolean;
  onPick: (files: File[]) => void;
}) {
  return (
    <input
      ref={input}
      type="file"
      multiple
      hidden
      aria-label={label}
      {...(folder ? { webkitdirectory: '' } : {})}
      onChange={(e) => {
        const files = [...(e.target.files ?? [])];
        // The same choice again must fire too.
        e.target.value = '';
        if (files.length) onPick(files);
      }}
    />
  );
}

function CliHint({ slug }: { slug: string }) {
  return (
    <div className="mt-1 flex flex-col gap-1.5 text-tx3">
      <p>
        A browser cannot see symbolic links and executable bits: linked files arrive as copies, and programs are
        recognised by their content. To keep a folder exactly as it is, add it with the CLI:
      </p>
      <CommandLine command={`vibem files add <path> --project ${slug}`} />
    </div>
  );
}

export function UploadPanel({ projectId, upload: u }: { projectId: string; upload: UploadState }) {
  const p = percent(u.bytesDone, u.bytes);
  const amount = `${projectFilesSize(u.bytesDone)} of ${projectFilesSize(u.bytes)}`;
  if (u.status === 'done')
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="project-files-upload">
        <p role="status" className="min-w-0 flex-1 text-green">
          {`Added ${plural(u.files, 'file')} (${projectFilesSize(u.bytes)}). The next runs see them.`}
        </p>
        <Button onClick={() => dismissUpload(projectId)}>Dismiss</Button>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="project-files-upload">
      <div className="flex min-w-0 flex-1 basis-[240px] flex-col gap-1">
        <p className="flex flex-wrap justify-between gap-x-3">
          <span role="status">
            {u.status === 'stopped'
              ? 'Upload stopped'
              : u.status === 'failed'
                ? 'Upload failed'
                : u.waiting
                  ? 'The master does not answer; trying again…'
                  : 'Uploading…'}
          </span>
          <span className="text-[12px] text-tx3 tabular-nums">
            {`${amount} · ${u.filesDone} of ${plural(u.files, 'file')} · ${p} %`}
          </span>
        </p>
        <Bar label="Upload" value={p} />
        {u.status === 'running' ? (
          <p className="truncate text-[12px] text-tx3" title={u.current ?? undefined}>
            {u.current ?? 'Preparing…'}
          </p>
        ) : null}
        {u.error ? <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{u.error}</ErrorLine> : null}
      </div>
      {u.status === 'running' ? (
        <Button onClick={() => stopUpload(projectId)}>Stop</Button>
      ) : (
        <>
          <Button onClick={() => resumeUpload(projectId)}>Go on</Button>
          <Button onClick={() => dismissUpload(projectId)}>Dismiss</Button>
        </>
      )}
    </div>
  );
}

/** `Files / game / data`: every part but the last opens that folder. */
function Path({ dir, open }: { dir: string; open: (dir: string) => string }): ReactNode {
  if (dir === '') return 'Files';
  const parts = dir.split('/');
  return (
    <>
      <Link to={open('')} className="text-blue hover:underline">
        Files
      </Link>
      {parts.map((name, n) => (
        <span key={n}>
          <span className="text-tx3"> / </span>
          {n === parts.length - 1 ? (
            name
          ) : (
            <Link to={open(parts.slice(0, n + 1).join('/'))} className="text-blue hover:underline">
              {name}
            </Link>
          )}
        </span>
      ))}
    </>
  );
}

function Item({
  item: i,
  projectId,
  href,
  onRemove,
}: {
  item: ProjectFileItem;
  projectId: string;
  href: string;
  onRemove: (() => void) | null;
}) {
  const Icon = i.type === 'dir' ? Folder : i.type === 'symlink' ? Link2 : FileIcon;
  const facts = [
    i.type === 'symlink' ? `link to ${i.target ?? '?'}` : projectFilesSize(i.size),
    i.type === 'dir' ? plural(i.files, 'file') : null,
    i.executable ? 'executable' : null,
    i.type !== 'dir' && i.added_at ? `added ${ago(i.added_at)}` : null,
  ].filter(Boolean);
  return (
    <li className="flex items-center gap-2 py-1 pr-2 pl-4">
      <Icon size={15} aria-hidden="true" className="shrink-0 text-tx3" />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 py-1">
        <span className="min-w-0 flex-1 basis-[180px] [overflow-wrap:anywhere]">
          {i.type === 'dir' ? (
            <Link to={href} className="text-blue hover:underline max-md:py-2">
              {i.name}
            </Link>
          ) : (
            i.name
          )}
          {i.missing ? <span className="ml-2 text-[12px] text-red">content missing</span> : null}
        </span>
        <span className="text-[12px] text-tx3 [overflow-wrap:anywhere]">{facts.join(' · ')}</span>
      </div>
      {i.type === 'file' && i.sha256 && !i.missing ? (
        <a
          className={ICON}
          aria-label={`Download ${i.name}`}
          title="Download"
          download={i.name}
          href={`/api/v1/projects/${encodeURIComponent(projectId)}/project-files/content/${i.sha256}?name=${encodeURIComponent(i.name)}`}
        >
          <Download size={15} aria-hidden="true" />
        </a>
      ) : null}
      {onRemove ? (
        <button type="button" className={ICON} aria-label={`Remove ${i.name}`} title="Remove" onClick={onRemove}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
      ) : null}
    </li>
  );
}

function Copy({ copy: c }: { copy: ProjectFileCopy }) {
  const s = copyState(c);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
      <EntityLink to={{ kind: 'node', id: c.node_id }} className={ENTITY_HIT}>
        {c.node_name}
      </EntityLink>
      <Pill tone={s.tone}>{s.word}</Pill>
      <span
        className={`min-w-0 flex-1 basis-[180px] text-[12px] [overflow-wrap:anywhere] ${c.state === 'failed' ? 'text-red' : 'text-tx3'}`}
      >
        {s.text}
      </span>
      {c.state === 'fetching' && !c.current ? (
        <Bar label={`Copy to ${c.node_name}`} value={percent(c.bytes_done, c.bytes_total)} />
      ) : null}
    </li>
  );
}
