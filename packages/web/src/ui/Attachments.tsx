/**
 * Attachments in message composers (task 537): one hook and two pieces shared by every composer (controller, global
 * controller, manual chats, steer, takeover). Paste (Ctrl+V of a screenshot or copied files), drag & drop onto the
 * composer, the file picker (paperclip) and — useful on a phone — the camera/gallery picker (`accept="image/*"`).
 * Prepared attachments show as thumbnails/chips with a remove button until the message is sent.
 */
import type { MessageAttachment } from '@vibem/shared';
import { FileText, ImagePlus, Paperclip, PenLine, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
} from 'react';
import {
  DEFAULT_ATTACHMENT_LIMITS,
  draftsProblem,
  filesOf,
  formatSize,
  prepareFile,
  toPayload,
  xhrUpload,
  type AttachmentDraft,
  type AttachmentLimits,
  type Uploader,
} from './attachmentsModel.js';
import { AnnotateDialog } from './AnnotateDialog.js';
import { idbStore, isSentFile, registerComposer, type DraftAttachmentStore } from './drafts.js';
import { useGlobalEffectiveConfig } from './slots.js';
import {
  applyUploads,
  cancelUpload,
  restoreDrafts,
  subscribeUploads,
  trackUpload,
  uploadedDraft,
  uploading,
  uploadsVersion,
} from './uploads.js';

export interface ComposerAttachments {
  drafts: AttachmentDraft[];
  limits: AttachmentLimits;
  /** Files are being read/downscaled or uploaded (sending waits for them). */
  busy: boolean;
  /** The last problem (a file too large, unreadable, too many). */
  error: string | null;
  /** Over the count/total limits: the message cannot be sent like this. */
  problem: string | null;
  add(files: readonly File[], pasted?: boolean): Promise<void>;
  /** Takes a file out of the message; an upload still running is cancelled (VM-2636). */
  remove(id: string): void;
  /**
   * Replaces an image with its annotated version (VM-1004): the PNG goes through the same preparation (limits,
   * downscaling) and takes the original's place; a rejection carries the message.
   */
  replace(id: string, file: File): Promise<void>;
  clear(): void;
  payload(): MessageAttachment[];
  /** The ids of what `payload` sends, for `draftSent`. */
  ids(): string[];
  /** For the composer's textarea/input: pasted files become attachments, pasted text stays text. */
  onPaste(e: ClipboardEvent): void;
  /** Opens the file picker (the paperclip) of the composer's buttons; false when none is shown (`/attach`, VM-80). */
  pickFiles(): boolean;
  /** The composer's `AttachButtons` register their picker here. */
  setPicker(open: (() => void) | null): void;
  /** A file is dragged over the composer. */
  dragging: boolean;
  /** Spread on the composer's container. */
  dropProps: {
    onDragEnter(e: DragEvent): void;
    onDragOver(e: DragEvent): void;
    onDragLeave(e: DragEvent): void;
    onDrop(e: DragEvent): void;
  };
}

const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');

/** The composer's attachments with the owner's limits (config `attachments`). */
/**
 * `draftKey` (task VM-83): the composer's draft target — pending attachments are kept in IndexedDB under it and come
 * back after a reload; when they cannot be kept, a notice says so (the text draft is unaffected). An upload goes on
 * while another page is open; one that a reload cut off is reported like a failed upload (VM-2635).
 */
export function useComposerAttachments(
  draftKey: string | null = null,
  store: DraftAttachmentStore | null = idbStore(),
  /** Large files go up with progress before the message is sent (task VM-2106). */
  upload: Uploader = xhrUpload,
): ComposerAttachments {
  const effective = useGlobalEffectiveConfig().data as { attachments?: Partial<AttachmentLimits> } | undefined;
  const limits = useMemo(() => ({ ...DEFAULT_ATTACHMENT_LIMITS, ...effective?.attachments }), [effective]);
  const [drafts, setDrafts] = useState<AttachmentDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The key whose stored attachments are loaded: nothing is written before (it would overwrite them with []).
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  // Counts the swaps of this target's stored attachments (VM-2527): each loads them again.
  const [swaps, setSwaps] = useState(0);
  useEffect(
    () =>
      registerComposer({
        flush: () => undefined, // saved at once, see below
        reload: (targets, part) => {
          if (part === 'attachments' && draftKey && targets.includes(draftKey)) setSwaps((n) => n + 1);
        },
        sent: (to, message) => {
          if (to !== draftKey) return;
          setDrafts((prev) => (message.files.length ? prev.filter((d) => !message.files.includes(d.id)) : prev));
          setError(null);
        },
      }),
    [draftKey],
  );
  // A problem belongs to the message it came up in, not to the next chat shown here.
  useEffect(() => setError(null), [draftKey]);
  useEffect(() => {
    if (!draftKey || !store) return;
    let live = true;
    setLoadedKey(null);
    store.get(draftKey).then(
      (saved) => {
        if (!live) return;
        const restored = restoreDrafts((saved ?? []).filter((d) => !isSentFile(d.id)));
        setDrafts(restored.drafts);
        if (restored.lost) setError(restored.lost);
        setLoadedKey(draftKey);
      },
      () => live && setLoadedKey(draftKey),
    );
    return () => {
      live = false;
    };
  }, [draftKey, store, swaps]);
  useEffect(() => {
    if (!draftKey || !store || loadedKey !== draftKey) return;
    // Attachments change rarely (add, remove, send): saved at once, so leaving the page right after loses nothing.
    (drafts.length ? store.put(draftKey, drafts) : store.delete(draftKey)).catch((err: unknown) =>
      setError(
        `The attachments could not be kept for after a reload (${err instanceof Error ? err.message : String(err)}); the text is.`,
      ),
    );
  }, [drafts, draftKey, loadedKey, store]);
  // Progress and results of the uploads, also of those started before this composer was opened (VM-2635).
  const uploadsAt = useSyncExternalStore(subscribeUploads, uploadsVersion, uploadsVersion);
  const loaded = !draftKey || !store || loadedKey === draftKey;
  useEffect(() => {
    if (!loaded) return;
    const next = applyUploads(drafts);
    if (next.drafts === drafts) return;
    setDrafts(next.drafts);
    if (next.failed.length) setError((prev) => [prev, ...next.failed].filter(Boolean).join(' '));
  }, [drafts, uploadsAt, loaded]);
  const [pending, setPending] = useState(0);
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const picker = useRef<(() => void) | null>(null);
  const setPicker = useCallback((open: (() => void) | null) => {
    picker.current = open;
  }, []);

  const add = useCallback(
    async (files: readonly File[], pasted = false) => {
      if (files.length === 0) return;
      setError(null);
      setPending((n) => n + files.length);
      const problems: string[] = [];
      const uploads: Promise<void>[] = [];
      for (const file of files) {
        try {
          const draft = await prepareFile(file, limits, pasted);
          setDrafts((prev) => [...prev, draft]);
          if (uploading(draft)) {
            // Uploaded at once with progress (task VM-2106); a failure removes the chip and says why.
            uploads.push(
              trackUpload(draft.id, (onProgress, signal) => upload(file, draft.name, onProgress, signal)).then(
                async (res) => {
                  // The composer may be gone: the stored draft gets the upload too, for after a reload.
                  if (res) await store?.update(draft.id, (d) => uploadedDraft(d, res)).catch(() => undefined);
                },
              ),
            );
          }
        } catch (err) {
          problems.push(err instanceof Error ? err.message : String(err));
        } finally {
          setPending((n) => n - 1);
        }
      }
      if (problems.length) setError(problems.join(' '));
      await Promise.all(uploads);
    },
    [limits, upload, store],
  );

  return {
    drafts,
    limits,
    busy: pending > 0 || drafts.some(uploading),
    error,
    problem: draftsProblem(drafts, limits),
    add,
    remove: (id) => {
      cancelUpload(id);
      setDrafts((prev) => prev.filter((d) => d.id !== id));
    },
    replace: async (id, file) => {
      // Annotation is for images, which always travel inline.
      const next = await prepareFile(file, limits);
      const annotated = { ...next, note: next.note ? `annotated · ${next.note}` : 'annotated' };
      setDrafts((prev) => prev.map((d) => (d.id === id ? annotated : d)));
    },
    clear: () => {
      for (const d of drafts) cancelUpload(d.id);
      setDrafts([]);
      setError(null);
    },
    payload: () => toPayload(drafts),
    ids: () => drafts.map((d) => d.id),
    onPaste: (e) => {
      const files = filesOf(e.clipboardData);
      if (files.length === 0) return;
      e.preventDefault();
      void add(files, true);
    },
    pickFiles: () => {
      if (!picker.current) return false;
      picker.current();
      return true;
    },
    setPicker,
    dragging,
    dropProps: {
      onDragEnter: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current++;
        setDragging(true);
      },
      onDragOver: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: (e) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragging(false);
      },
      onDrop: (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setDragging(false);
        void add(filesOf(e.dataTransfer));
      },
    },
  };
}

/**
 * Paperclip (any file) and photo (camera or gallery on a phone) pickers. `bare`: borderless icon buttons for the
 * toolbar inside a `Composer` box (task VM-70); otherwise outlined buttons next to a field.
 */
export function AttachButtons({
  att,
  disabled = false,
  bare = false,
}: {
  att: ComposerAttachments;
  disabled?: boolean;
  bare?: boolean;
}) {
  const files = useRef<HTMLInputElement>(null);
  const photos = useRef<HTMLInputElement>(null);
  const pick = (input: HTMLInputElement | null) => input?.click();
  // `/attach` in the composer opens the same picker (task VM-80).
  const { setPicker } = att;
  useEffect(() => {
    if (disabled) return;
    setPicker(() => files.current?.click());
    return () => setPicker(null);
  }, [setPicker, disabled]);
  const onChange = (e: { currentTarget: HTMLInputElement }) => {
    const list = [...(e.currentTarget.files ?? [])];
    e.currentTarget.value = '';
    void att.add(list);
  };
  const btn = `inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-tx2 hover:bg-s3 hover:text-tx disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11 max-md:w-11 ${bare ? '' : 'border border-bd bg-s2'}`;
  return (
    <>
      <button
        type="button"
        className={btn}
        disabled={disabled}
        onClick={() => pick(files.current)}
        title="Attach files — or paste / drop them here"
        aria-label="Attach files"
      >
        <Paperclip size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={btn}
        disabled={disabled}
        onClick={() => pick(photos.current)}
        title="Attach a photo or image"
        aria-label="Attach a photo"
      >
        <ImagePlus size={15} aria-hidden="true" />
      </button>
      <input ref={files} type="file" multiple hidden data-testid="attach-files" onChange={onChange} />
      <input
        ref={photos}
        type="file"
        accept="image/*"
        multiple
        hidden
        data-testid="attach-photos"
        onChange={onChange}
      />
    </>
  );
}

/** Thumbnails (images) and chips (files) with remove buttons, plus problems; nothing while empty. */
export function AttachmentTray({ att }: { att: ComposerAttachments }) {
  const [annotating, setAnnotating] = useState<AttachmentDraft | null>(null);
  const note = att.problem ?? att.error;
  if (att.drafts.length === 0 && !att.busy && !note) return null;
  return (
    <div className="flex flex-col gap-1.5" aria-label="Attachments">
      {annotating ? (
        <AnnotateDialog
          draft={annotating}
          onSave={(file) => att.replace(annotating.id, file)}
          onClose={() => setAnnotating(null)}
        />
      ) : null}
      {att.drafts.length || att.busy ? (
        <ul className="flex flex-wrap items-end gap-2">
          {att.drafts.map((d) => (
            <li
              key={d.id}
              className="relative flex items-center gap-2 rounded-md border border-bd bg-s2 p-1 pr-7 text-[12px]"
              title={`${d.name} · ${formatSize(d.size)}${d.note ? ` · ${d.note}` : ''}`}
            >
              {d.preview ? (
                <img
                  src={d.preview}
                  alt={d.name}
                  className="h-14 w-14 rounded object-cover max-md:h-16 max-md:w-16"
                  data-testid="attachment-thumb"
                />
              ) : (
                <FileText size={18} aria-hidden="true" className="ml-1 shrink-0 text-tx3" />
              )}
              <span className="flex max-w-[160px] min-w-0 flex-col">
                <span className="truncate font-mono text-[11px] text-tx">{d.name}</span>
                <span className="truncate text-[11px] text-tx3">
                  {formatSize(d.size)}
                  {d.note ? ` · ${d.note}` : ''}
                  {uploading(d) ? ` · uploading ${Math.floor((d.progress ?? 0) * 100)} %` : ''}
                </span>
                {uploading(d) ? (
                  <span
                    role="progressbar"
                    aria-label={`Uploading ${d.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.floor((d.progress ?? 0) * 100)}
                    data-testid="attachment-progress"
                    className="mt-1 block h-1 w-full overflow-hidden rounded bg-s3"
                  >
                    <span
                      className="block h-full bg-ac transition-[width]"
                      style={{ width: `${Math.floor((d.progress ?? 0) * 100)}%` }}
                    />
                  </span>
                ) : null}
              </span>
              {d.kind === 'image' && d.preview ? (
                <button
                  type="button"
                  onClick={() => setAnnotating(d)}
                  aria-label={`Annotate ${d.name}`}
                  title="Mark the problem: rectangle, arrow, text, blur"
                  data-testid="attachment-annotate"
                  className="absolute right-0.5 bottom-0.5 inline-flex h-6 w-6 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:h-8 max-md:w-8"
                >
                  <PenLine size={13} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => att.remove(d.id)}
                aria-label={`Remove ${d.name}`}
                className="absolute top-0.5 right-0.5 inline-flex h-6 w-6 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:h-8 max-md:w-8"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
          {att.busy && !att.drafts.some(uploading) ? (
            <li className="px-1 py-2 text-[12px] text-tx3">Preparing…</li>
          ) : null}
        </ul>
      ) : null}
      {note ? (
        <p role="alert" className="text-[12px] text-red">
          {note}
        </p>
      ) : null}
    </div>
  );
}

/** Drop hint over a composer while a file is dragged onto it. */
export function DropOverlay({ att }: { att: ComposerAttachments }) {
  if (!att.dragging) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-lg border-2 border-dashed border-ac bg-[color-mix(in_srgb,var(--ac)_10%,transparent)] text-[13px] font-semibold text-ac">
      Drop to attach
    </div>
  );
}
