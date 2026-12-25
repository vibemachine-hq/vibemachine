/**
 * Annotate a screenshot before sending it (task VM-1004): the attached image on a canvas with Rectangle, Arrow, Text
 * and Blur, Undo and Clear. The canvas shows exactly what is sent (blur is the real pixelation). Save renders a new
 * PNG with the marks burned in and it replaces the attachment; the original never leaves the browser.
 */
import { ArrowUpRight, Droplets, Square, Type, Undo2 } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type SyntheticEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Button, Dialog, INPUT, Segmented } from '../pages/controls.js';
import { useDiscardGuard } from '../pages/DiscardGuard.js';
import {
  ANNOTATE_TOOL_LABELS,
  ANNOTATE_TOOLS,
  annotatedName,
  drawMarks,
  isEmptyMark,
  type AnnotateTool,
  type Mark,
} from './annotate.js';
import type { AttachmentDraft } from './attachmentsModel.js';

const ICONS: Record<AnnotateTool, typeof Square> = { rect: Square, arrow: ArrowUpRight, text: Type, blur: Droplets };

export function AnnotateDialog({
  draft,
  onSave,
  onClose,
}: {
  draft: AttachmentDraft;
  /** The annotated image as a PNG file; the caller turns it into the attachment. */
  onSave: (file: File) => Promise<void>;
  onClose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tool, setTool] = useState<AnnotateTool>('rect');
  const [text, setText] = useState('');
  const [marks, setMarks] = useState<Mark[]>([]);
  const [drawing, setDrawing] = useState<Mark | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Escape, Back, a click beside the dialog, ✕ and Cancel ask before they drop marks (VM-2684).
  const drawn = marks.length > 0 || drawing !== null;
  const { requestClose, question } = useDiscardGuard({
    dirty: drawn || text.trim() !== '',
    what: drawn ? 'the marks' : 'the text',
    onClose,
  });

  useEffect(() => {
    const image = new Image();
    image.onload = () => setImg(image);
    image.onerror = () => setLoadError('This image cannot be opened for annotation.');
    image.src = draft.preview ?? `data:${draft.mime};base64,${draft.data}`;
  }, [draft]);

  const render = useCallback(
    (target: HTMLCanvasElement, list: readonly Mark[]) => {
      if (!img) return;
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (target.width !== w) target.width = w;
      if (target.height !== h) target.height = h;
      const ctx = target.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      drawMarks(ctx, list, w, h);
    },
    [img],
  );

  useEffect(() => {
    if (canvas.current) render(canvas.current, drawing ? [...marks, drawing] : marks);
  }, [render, marks, drawing]);

  /** Pointer position in image pixels. */
  const at = (e: PointerEvent<HTMLCanvasElement>): [number, number] => {
    const c = e.currentTarget;
    const box = c.getBoundingClientRect();
    return [
      Math.round(((e.clientX - box.left) / Math.max(1, box.width)) * c.width),
      Math.round(((e.clientY - box.top) / Math.max(1, box.height)) * c.height),
    ];
  };

  const onDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!img || saving) return;
    const [x, y] = at(e);
    if (tool === 'text') {
      if (text.trim()) setMarks((m) => [...m, { tool: 'text', x, y, text: text.trim() }]);
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrawing({ tool, x1: x, y1: y, x2: x, y2: y });
  };
  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing || drawing.tool === 'text') return;
    const [x, y] = at(e);
    setDrawing({ ...drawing, x2: x, y2: y });
  };
  const onUp = () => {
    if (!drawing) return;
    if (!isEmptyMark(drawing)) setMarks((m) => [...m, drawing]);
    setDrawing(null);
  };

  const save = async () => {
    if (!img) return;
    setSaving(true);
    setSaveError(null);
    try {
      // Rendered on a fresh canvas: what is sent never depends on what the screen canvas holds.
      const out = document.createElement('canvas');
      render(out, marks);
      const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('this browser could not encode the image');
      await onSave(new File([blob], annotatedName(draft.name), { type: 'image/png' }));
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // Rendered on document.body (VM-1004 rejection): inside the composer it sat in the page's stacking context, so the
  // sticky project head and the transcript toolbar painted over the dialog and caught its clicks. React events still
  // bubble through the component tree, so the composer's paste/drop/key handlers must not see the dialog's own.
  if (typeof document === 'undefined') return null;
  const isolate = (e: SyntheticEvent) => e.stopPropagation();
  // Except Escape: the dialog listens for it on the window, and stopping the React event stops the real one (VM-2684).
  const isolateKeys = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') e.stopPropagation();
  };
  return createPortal(
    <div className="contents" onPaste={isolate} onDrop={isolate} onDragOver={isolate} onKeyDown={isolateKeys}>
      <Dialog
        title={`Annotate ${draft.name}`}
        size="wide"
        onClose={requestClose}
        actions={
          <>
            {saveError ? (
              <span role="alert" className="mr-auto min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
                {saveError}
              </span>
            ) : null}
            <Button onClick={requestClose} disabled={saving}>
              Cancel
            </Button>
            <Button kind="primary" onClick={() => void save()} disabled={!img || saving || marks.length === 0}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </>
        }
      >
        <div className="flex min-w-0 flex-col gap-2" data-testid="annotate">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Segmented
              label="Tool"
              value={tool}
              options={ANNOTATE_TOOLS}
              labels={Object.fromEntries(
                ANNOTATE_TOOLS.map((t) => {
                  const Icon = ICONS[t];
                  return [
                    t,
                    <span key={t} className="inline-flex items-center gap-1">
                      <Icon size={13} aria-hidden="true" />
                      {ANNOTATE_TOOL_LABELS[t]}
                    </span>,
                  ];
                }),
              )}
              onChange={setTool}
              disabled={saving}
              fill
            />
            <Button
              onClick={() => setMarks((m) => m.slice(0, -1))}
              disabled={saving || marks.length === 0}
              title="Undo the last mark"
            >
              <Undo2 size={13} aria-hidden="true" />
              Undo
            </Button>
            <Button onClick={() => setMarks([])} disabled={saving || marks.length === 0}>
              Clear
            </Button>
          </div>
          {tool === 'text' ? (
            <label className="flex min-w-0 items-center gap-2 text-[12px] text-tx2">
              Text
              <input
                className={INPUT}
                value={text}
                maxLength={120}
                // The guard above asks about it, not the shared dialog as well.
                data-discard-ok=""
                placeholder="Type, then click where it goes"
                onChange={(e) => setText(e.target.value)}
              />
            </label>
          ) : (
            <p className="text-[12px] text-tx3">
              {tool === 'blur'
                ? 'Drag over what must not be seen: it is pixelated in the image that is sent.'
                : 'Drag on the image to draw.'}
            </p>
          )}
          {loadError ? (
            <p role="alert" className="text-[12px] text-red">
              {loadError}
            </p>
          ) : (
            <div className="flex min-w-0 justify-center overflow-auto rounded-md border border-bd bg-s2 p-1">
              <canvas
                ref={canvas}
                data-testid="annotate-canvas"
                aria-label={`${draft.name} with ${marks.length} mark${marks.length === 1 ? '' : 's'}`}
                className="max-h-[60vh] max-w-full cursor-crosshair touch-none select-none object-contain"
                style={{ height: 'auto' }}
                onPointerDown={onDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={() => setDrawing(null)}
              />
            </div>
          )}
        </div>
      </Dialog>
      {question}
    </div>,
    document.body,
  );
}
