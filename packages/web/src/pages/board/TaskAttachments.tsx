/**
 * Attachments of a task in the drawer (task VM-148, API VM-147): the files the owner (or a controller) attached — image
 * thumbnails opening a lightbox, file chips that download — plus what runs linked to the task, grouped by run. Files
 * are added with the pickers, by paste or by drag & drop (the composer's attachment code) and uploaded with "Attach".
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { pairUiShots, type Artifact, type UiShotPair } from '@vibem/shared';
import { FileText, Paperclip, Trash2 } from 'lucide-react';
import { createContext, useMemo, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { allPages } from '../../lib/allPages.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { ago, fullTime } from '../../ui/format.js';
import { Lightbox } from '../../ui/Lightbox.js';
import { Button, ConfirmDialog } from '../controls.js';
import { shortRun } from '../runs/model.js';
import { ErrorLine } from '../../ui/kit.js';
import { BuildLine } from '../builds/BuildMark.js';
import { useArtifactBuilds } from '../builds/buildQueries.js';
import { contentUrl } from '../runs/contentUrl.js';

export const taskAttachmentsKey = (id: string) => ['tasks', id, 'attachments'] as const;
export const attachmentCountsKey = (projectId: string) => ['artifacts', 'task-counts', projectId] as const;

/** Every file of a task, newest first: its own and those runs linked (the query of `taskAttachmentsKey`). */
export function loadTaskArtifacts(taskId: string): Promise<Artifact[]> {
  return allPages((query) => api.ops.listTaskAttachments({ params: { id: taskId }, query }));
}

/** Files attached to each task of the board (task id → count), for the paperclip on its card. */
export const AttachmentCounts = createContext<ReadonlyMap<string, number>>(new Map());

/** Task id → number of files attached to it (run-less task artifacts). */
export function countTaskAttachments(items: readonly Pick<Artifact, 'run_id' | 'task_ids'>[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of items) if (a.run_id === null) for (const t of a.task_ids) out.set(t, (out.get(t) ?? 0) + 1);
  return out;
}

export function useTaskAttachmentCounts(projectId: string): ReadonlyMap<string, number> {
  const q = useQuery({
    queryKey: attachmentCountsKey(projectId),
    // Only files without a run: the runs' screenshots would push the owner's out of the page (VM-2720).
    queryFn: () =>
      allPages<Pick<Artifact, 'run_id' | 'task_ids'>>((page) =>
        api.ops.listArtifacts({
          query: {
            project: projectId,
            filter: { run_id: 'null', kind: 'screenshot,attachment' },
            fields: 'id,run_id,task_ids',
            ...page,
          } as never,
        }),
      ),
    staleTime: 30_000,
  });
  return useMemo(() => countTaskAttachments(q.data ?? []), [q.data]);
}

/** Raster images the browser shows inline (SVG and other active types are served as downloads). */
export function isViewableImage(a: Pick<Artifact, 'mime'>): boolean {
  return /^image\/(png|jpe?g|gif|webp|avif)\b/i.test(a.mime);
}

/** The before/after pairs of a task's artifacts (raster images only), shown by `UiShots` above the attachments. */
export function uiShotPairs(items: readonly Artifact[]): UiShotPair<Artifact>[] {
  return pairUiShots(items.filter(isViewableImage));
}

/** A task's artifacts without the runs' pictures the Before / after section already shows (VM-2754). */
export function withoutShownShots(items: readonly Artifact[]): Artifact[] {
  const shown = new Set(uiShotPairs(items).flatMap((p) => [p.before?.id, p.after?.id, p.test?.id]));
  return items.filter((a) => a.run_id === null || !shown.has(a.id));
}

export interface AttachmentGroups {
  /** Attached to the task itself (no run), oldest first. */
  own: Artifact[];
  /** Linked by runs, newest run first, each run's artifacts oldest first. */
  runs: { runId: string; items: Artifact[] }[];
}

/** Splits a task's artifacts into its own attachments and the runs' artifacts per run. */
export function groupTaskArtifacts(items: readonly Artifact[]): AttachmentGroups {
  const byTime = [...items].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  const own = byTime.filter((a) => a.run_id === null);
  const runs = new Map<string, Artifact[]>();
  for (const a of byTime) if (a.run_id !== null) runs.set(a.run_id, [...(runs.get(a.run_id) ?? []), a]);
  return {
    own,
    runs: [...runs.entries()]
      .map(([runId, list]) => ({ runId, items: list }))
      .sort((a, b) => (a.items.at(-1)!.created_at < b.items.at(-1)!.created_at ? 1 : -1)),
  };
}

export function TaskAttachments({
  task,
  project,
  section,
}: {
  task: { id: string; key: string };
  /** Its project's slug, for the links to its builds. */
  project: string;
  section: (title: string, right: ReactNode, body: ReactNode) => ReactNode;
}) {
  const qc = useQueryClient();
  const att = useComposerAttachments();
  const [viewing, setViewing] = useState<{ list: Artifact[]; index: number } | null>(null);
  const list = useQuery({
    queryKey: taskAttachmentsKey(task.id),
    queryFn: () => loadTaskArtifacts(task.id),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: taskAttachmentsKey(task.id) });
    void qc.invalidateQueries({ queryKey: ['artifacts', 'task-counts'] });
  };
  const upload = useMutation({
    mutationFn: ({ attachments }: { attachments: ReturnType<typeof att.payload>; ids: string[] }) =>
      api.ops.addTaskAttachments({ params: { id: task.id }, body: { attachments } }),
    onSuccess: (_r, { ids }) => {
      // Files pasted or dropped while these were on their way stay for the next Attach (VM-2584).
      ids.forEach(att.remove);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.ops.deleteArtifact({ params: { id } }),
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  // The stored file goes for good, so the bin asks first (VM-2649).
  const [removing, setRemoving] = useState<Artifact | null>(null);
  const listed = withoutShownShots(list.data ?? []);
  const groups = groupTaskArtifacts(listed);
  // A file recorded as a build says which one it is and whether it is still the one to use (VM-3140).
  const builds = useArtifactBuilds(listed.filter((a) => !isViewableImage(a)).map((a) => a.id));
  const buildLine = (a: Artifact) => {
    const b = builds.get(a.id);
    return b ? <BuildLine build={b} project={project} /> : null;
  };
  const total = list.data?.length ?? 0;
  const open = (items: Artifact[], a: Artifact) => {
    const images = items.filter(isViewableImage);
    setViewing({ list: images, index: Math.max(0, images.indexOf(a)) });
  };
  const ready = att.drafts.length > 0 && !att.busy && !att.problem && !upload.isPending;
  return section(
    'Attachments',
    <span className="font-mono normal-case">{listed.length || ''}</span>,
    <div className="relative flex flex-col gap-2.5" {...att.dropProps}>
      <DropOverlay att={att} />
      {list.error ? <ErrorLine className="text-[12px]">{errorMessage(list.error)}</ErrorLine> : null}
      {groups.own.length ? (
        <ArtifactGrid
          items={groups.own}
          note={buildLine}
          onOpen={(a) => open(groups.own, a)}
          onRemove={(a) => {
            remove.reset();
            setRemoving(a);
          }}
        />
      ) : list.isPending || total > 0 ? null : (
        // Only when nothing is attached at all: run screenshots, below or under Before / after, are attachments too (VM-549).
        <p className="text-[12px] text-tx3">No files attached to this task yet.</p>
      )}
      {/* Paste target: the drawer has no text field for files, so this box takes Ctrl+V and drops. */}
      <div
        tabIndex={0}
        role="group"
        aria-label="Add files to the task"
        onPaste={att.onPaste}
        className="flex min-w-0 flex-col gap-2 rounded-md border border-dashed border-bd px-2 py-2 focus-visible:border-ac"
      >
        <AttachmentTray att={att} />
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <AttachButtons att={att} disabled={upload.isPending} />
          <span className="min-w-0 flex-1 text-[12px] text-tx3">Paste, drop or pick screenshots and files</span>
          {att.drafts.length ? (
            <Button
              kind="primary"
              disabled={!ready}
              onClick={() => upload.mutate({ attachments: att.payload(), ids: att.ids() })}
            >
              <Paperclip size={13} aria-hidden="true" />
              {upload.isPending ? 'Attaching…' : `Attach ${att.drafts.length}`}
            </Button>
          ) : null}
        </div>
        {upload.error ? <ErrorLine className="text-[12px]">{errorMessage(upload.error)}</ErrorLine> : null}
      </div>
      {groups.runs.map((g) => (
        <div key={g.runId} className="flex min-w-0 flex-col gap-1.5">
          <p className="text-[11px] text-tx3">
            {/* shortRun() already says 'run' (VM-549: 'from run run 2cacwkzm'). */}
            from <span className="font-mono text-tx2">{shortRun(g.runId)}</span>
          </p>
          <ArtifactGrid items={g.items} note={buildLine} onOpen={(a) => open(g.items, a)} />
        </div>
      ))}
      {removing ? (
        <ConfirmDialog
          title="Delete attachment?"
          action="Delete"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing.id)}
          onClose={() => setRemoving(null)}
        >
          <span className="font-mono text-tx">{removing.name}</span>
          {` (${formatSize(removing.size)}) is deleted from ${task.key} for good. There is no undo.`}
        </ConfirmDialog>
      ) : null}
      {viewing ? (
        <Lightbox
          images={viewing.list.map((a) => ({ src: contentUrl(a.id), name: a.name, size: a.size }))}
          index={viewing.index}
          onIndex={(index) => setViewing({ ...viewing, index })}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </div>,
  );
}

function ArtifactGrid({
  items,
  onOpen,
  onRemove,
  note,
}: {
  items: Artifact[];
  /** A line under a file's name. */
  note: (a: Artifact) => ReactNode;
  onOpen: (a: Artifact) => void;
  onRemove?: (a: Artifact) => void;
}) {
  const images = items.filter(isViewableImage);
  const files = items.filter((a) => !isViewableImage(a));
  const del = (a: Artifact) =>
    onRemove ? (
      <button
        type="button"
        aria-label={`Remove ${a.name}`}
        title="Remove"
        onClick={() => onRemove(a)}
        className="flex size-7 shrink-0 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-red max-md:size-11"
      >
        <Trash2 size={13} aria-hidden="true" />
      </button>
    ) : null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {images.length ? (
        <ul className="grid grid-cols-3 gap-1.5">
          {images.map((a) => (
            <li key={a.id} className="relative min-w-0">
              <button
                type="button"
                onClick={() => onOpen(a)}
                aria-label={`View ${a.name}`}
                title={`${a.name} · ${formatSize(a.size)} · ${fullTime(a.created_at)}`}
                className="block w-full overflow-hidden rounded-md border border-bd bg-s2 hover:border-tx3"
              >
                <img
                  src={contentUrl(a.id)}
                  alt=""
                  loading="lazy"
                  data-testid="task-attachment-thumb"
                  className="aspect-[4/3] w-full object-cover object-top"
                />
              </button>
              {onRemove ? (
                <span className="absolute top-0.5 right-0.5 rounded bg-s1/90 shadow-sm">{del(a)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {files.length ? (
        <ul className="flex min-w-0 flex-col gap-1">
          {files.map((a) => (
            <li key={a.id} className="flex min-w-0 flex-col rounded-md border border-bd bg-s2 pl-2 text-[12px]">
              <div className="flex min-w-0 items-center gap-2">
                <FileText size={14} aria-hidden="true" className="shrink-0 text-tx3" />
                <a
                  href={contentUrl(a.id)}
                  download={a.name}
                  className="min-w-0 flex-1 truncate py-1.5 font-mono text-[12px] text-tx hover:underline"
                  title={`${a.name} · ${fullTime(a.created_at)}`}
                >
                  {a.name}
                </a>
                <span className="shrink-0 font-mono text-[11px] text-tx3">{formatSize(a.size)}</span>
                <span className="shrink-0 text-[11px] text-tx3 max-md:hidden">{ago(a.created_at)}</span>
                {del(a) ?? <span className="w-1" />}
              </div>
              {note(a) ? <div className="min-w-0 pr-2 pb-1.5 pl-[22px]">{note(a)}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
