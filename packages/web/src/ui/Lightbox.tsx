/**
 * The full-screen picture viewer (task VM-148, zoom VM-3121), one for every place that opens pictures: chat, task
 * attachments, before/after shots, inbox, run artifacts. The picture fits the screen and zooms at the pointer (wheel,
 * trackpad, pinch), by double click or tap, with + and -, Fit and 100%; zoomed in, dragging pans. Previous/next by
 * buttons, arrow keys, a finger's swipe and thumbnails. Esc, Close or a click beside the picture closes it.
 */
import { ChevronLeft, ChevronRight, Download, ExternalLink, Minus, Plus, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { formatSize } from './attachmentsModel.js';
import {
  clampView,
  dataUrlSize,
  doubleScale,
  fitScale,
  isZoomed,
  MAX_SCALE,
  onPicture,
  stepScale,
  swipeStep,
  wheelFactor,
  zoomAt,
  type Point,
  type Size,
  type View,
} from './pictureView.js';
import { useModal } from './useModal.js';

export interface LightboxImage {
  src: string;
  name: string;
  /** Shown instead of the file name. */
  label?: string;
  /** Bytes, where the caller knows them. */
  size?: number;
}

/** The index after a step of `delta`, wrapping around the list. */
export function stepIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}

/** The size of a loaded picture nobody gave a size for: from its data URL or the browser's record of the download. */
function loadedSize(src: string): number | null {
  const inline = dataUrlSize(src);
  if (inline !== null) return inline;
  const entry = performance.getEntriesByName?.(new URL(src, location.href).href).at(-1);
  return (entry as PerformanceResourceTiming | undefined)?.decodedBodySize || null;
}

/** Pointer travel that still counts as a click (px). */
const CLICK_SLOP = 6;
const DOUBLE_MS = 350;

/** What was learned about the picture shown: another `src` starts afresh. `view` null = fitted to the screen. */
interface Shown {
  src: string;
  pic: Size | null;
  bytes: number | null;
  failed: boolean;
  view: View | null;
}
const fresh = (src: string): Shown => ({ src, pic: null, bytes: null, failed: false, view: null });

/** The fingers (or the mouse button) on the stage. */
interface Gesture {
  points: Map<number, Point>;
  start: Point;
  at: number;
  moved: boolean;
  /** Two fingers were down: what is left of them must not turn the page. */
  pinched: boolean;
}

export function Lightbox({
  images,
  index,
  onIndex,
  onClose,
}: {
  images: readonly LightboxImage[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const modalRoot = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const thumbs = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const lastClick = useRef<(Point & { at: number }) | null>(null);
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot, { onBack: onClose });
  const count = images.length;
  const current = images[Math.min(index, count - 1)];
  const src = current?.src ?? '';
  const [state, setState] = useState<Shown>(() => fresh(src));
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [swipe, setSwipe] = useState(0);
  const [grabbing, setGrabbing] = useState(false);

  const shown = state.src === src ? state : fresh(src);
  const { pic, failed } = shown;
  const update = (change: (s: Shown) => Partial<Shown>) =>
    setState((s) => {
      const base = s.src === src ? s : fresh(src);
      return { ...base, ...change(base) };
    });
  const fit = pic ? fitScale(pic, stage) : 1;
  const viewOf = (s: Shown): View => (s.view && s.pic ? clampView(s.view, s.pic, stage) : { scale: fit, x: 0, y: 0 });
  const view = viewOf(shown);
  const zoomed = isZoomed(view.scale, fit);
  /** Changes the view; back at the fitted size it follows the window again. */
  const move = (to: (v: View, pic: Size) => View) =>
    update((s) => {
      if (!s.pic) return {};
      const v = clampView(to(viewOf(s), s.pic), s.pic, stage);
      return { view: isZoomed(v.scale, fit) ? v : null };
    });
  const zoomTo = (scale: number, at: Point = { x: 0, y: 0 }) => move((v, p) => zoomAt(v, scale, at, p, stage));
  const step = (dir: 1 | -1) => move((v, p) => zoomAt(v, stepScale(v.scale, dir, fit), { x: 0, y: 0 }, p, stage));
  const go = (delta: number) => count > 1 && onIndex(stepIndex(index, delta, count));

  useEffect(() => {
    close.current?.focus();
  }, []);
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const row = thumbs.current;
    const el = row?.children[index] as HTMLElement | undefined;
    if (row && el) row.scrollLeft = el.offsetLeft - (row.clientWidth - el.clientWidth) / 2;
  }, [index]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The browser's own shortcuts (Ctrl and +, Alt and ←) stay its own.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === '+' || e.key === '=') step(1);
      else if (e.key === '-') step(-1);
      else if (e.key === '0') update(() => ({ view: null }));
      else if (e.key === '1') zoomTo(1);
      else return;
      // The viewer's keys stay with it: Esc must not also close the drawer or dialog below.
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  /** An event's place from the middle of the stage. */
  const pointOf = (e: { clientX: number; clientY: number }): Point => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  useEffect(() => {
    // React's wheel listener is passive: the page (or, for a trackpad pinch, the browser's zoom) would move as well.
    const el = stageRef.current;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const at = pointOf(e);
      move((v, p) => zoomAt(v, v.scale * wheelFactor(e), at, p, stage));
    };
    el?.addEventListener('wheel', onWheel, { passive: false });
    return () => el?.removeEventListener('wheel', onWheel);
  });

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // The failure message lies on the stage: a finger swipes on it too, but it is not captured (a captured tap would
    // click the stage instead of 'Download file'; a finger stays with its element anyway). A mouse only clicks there.
    const onMessage = (e.target as Element).closest('[role="alert"]') !== null;
    if (onMessage && e.pointerType === 'mouse') return;
    const at = pointOf(e);
    if (!onMessage) e.currentTarget.setPointerCapture?.(e.pointerId);
    const g = gesture.current;
    if (g?.points.size) {
      g.points.set(e.pointerId, at);
      g.moved = g.pinched = true;
      setSwipe(0);
      return;
    }
    gesture.current = {
      points: new Map([[e.pointerId, at]]),
      start: at,
      at: e.timeStamp,
      moved: false,
      pinched: false,
    };
    setGrabbing(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    const from = g?.points.get(e.pointerId);
    if (!g || !from) return;
    const to = pointOf(e);
    if (g.points.size >= 2) {
      const other = [...g.points].find(([id]) => id !== e.pointerId)![1];
      const span = (p: Point) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y));
      const middle = (p: Point): Point => ({ x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 });
      const [a, b] = [middle(from), middle(to)];
      const k = span(to) / span(from);
      move((v, p) => {
        const z = zoomAt(v, v.scale * k, a, p, stage);
        return { ...z, x: z.x + b.x - a.x, y: z.y + b.y - a.y };
      });
      g.points.set(e.pointerId, to);
      return;
    }
    const total = { x: to.x - g.start.x, y: to.y - g.start.y };
    if (!g.moved && Math.hypot(total.x, total.y) < CLICK_SLOP) return;
    g.moved = true;
    g.points.set(e.pointerId, to);
    if (zoomed) move((v) => ({ ...v, x: v.x + to.x - from.x, y: v.y + to.y - from.y }));
    else if (e.pointerType !== 'mouse' && !g.pinched && count > 1) setSwipe(total.x);
  };
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g?.points.delete(e.pointerId) || g.points.size) return;
    setGrabbing(false);
    setSwipe(0);
    if (e.type !== 'pointerup' || e.pointerType === 'mouse' || zoomed || g.pinched || !g.moved) return;
    const to = pointOf(e);
    const dir = swipeStep(to.x - g.start.x, to.y - g.start.y, e.timeStamp - g.at);
    if (dir) go(dir);
  };
  const onStageClick = (e: { clientX: number; clientY: number; timeStamp: number }) => {
    // The end of a pan, a swipe or a pinch is no click.
    if (gesture.current?.moved) return;
    const at = pointOf(e);
    if (!pic || !onPicture(at, view, pic)) return onClose();
    const last = lastClick.current;
    const double =
      last && e.timeStamp - last.at < DOUBLE_MS && Math.hypot(at.x - last.x, at.y - last.y) < CLICK_SLOP * 4;
    lastClick.current = double ? null : { ...at, at: e.timeStamp };
    if (!double) return;
    if (zoomed) update(() => ({ view: null }));
    else zoomTo(doubleScale(fit), at);
  };

  if (!current || typeof document === 'undefined') return null;
  const bytes = current.size ?? shown.bytes;
  const facts = [pic ? `${pic.w} × ${pic.h}` : null, bytes ? formatSize(bytes) : null].filter(Boolean).join(' · ');
  const inline = src.startsWith('data:');
  const label = current.label ?? current.name;
  const icon = 'flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-white/10 disabled:opacity-40';
  const nav =
    'absolute top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70';
  const width = pic ? pic.w * view.scale : 0;
  const height = pic ? pic.h * view.scale : 0;
  return createPortal(
    <div
      ref={modalRoot}
      role="dialog"
      aria-modal="true"
      aria-label={`Image ${label}`}
      className="fixed inset-0 z-[60] flex flex-col bg-[rgb(11_13_16/0.96)] text-[13px] text-white"
    >
      <div className="flex min-w-0 items-center gap-1 py-1 pr-2 pl-4">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono" title={label}>
            {label}
          </span>
          <span className="min-h-4 truncate text-[11px] leading-4 text-white/70" data-testid="picture-facts">
            {facts}
          </span>
        </span>
        {count > 1 ? <span className="shrink-0 px-2 font-mono text-white/70">{`${index + 1} / ${count}`}</span> : null}
        {/* Browsers refuse to open a data: address in a tab. */}
        {inline ? null : (
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            aria-label="Open original"
            title="Open original"
            className={icon}
          >
            <ExternalLink size={18} aria-hidden="true" />
          </a>
        )}
        <a href={src} download={current.name} aria-label="Download" title="Download" className={icon}>
          <Download size={18} aria-hidden="true" />
        </a>
        <button ref={close} type="button" onClick={onClose} aria-label="Close" title="Close (Esc)" className={icon}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={stageRef}
          data-testid="picture-stage"
          className={`absolute inset-0 touch-none overflow-hidden select-none ${zoomed ? (grabbing ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onClick={onStageClick}
        >
          {failed ? (
            <div
              role="alert"
              onClick={(e) => e.stopPropagation()}
              style={{ transform: swipe ? `translateX(${swipe}px)` : undefined }}
              className="absolute inset-x-14 top-1/2 flex -translate-y-1/2 flex-col items-center gap-3 text-center"
            >
              <p>This picture could not be loaded. The file may be gone or damaged.</p>
              <a
                href={src}
                download={current.name}
                draggable={false}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-white/30 px-3 font-semibold hover:bg-white/10 max-md:min-h-11"
              >
                <Download size={14} aria-hidden="true" />
                Download file
              </a>
            </div>
          ) : (
            <img
              key={src}
              src={src}
              alt={current.name}
              draggable={false}
              onLoad={(e) => {
                const el = e.currentTarget;
                // A file without pixels cannot be shown either.
                if (!el.naturalWidth) return update(() => ({ failed: true }));
                update(() => ({ pic: { w: el.naturalWidth, h: el.naturalHeight }, bytes: loadedSize(src) }));
              }}
              onError={() => update(() => ({ failed: true }))}
              className={`absolute max-w-none ${pic ? '' : 'opacity-0'}`}
              style={{
                width: width || undefined,
                height: height || undefined,
                left: Math.round((stage.w - width) / 2 + view.x + swipe),
                top: Math.round((stage.h - height) / 2 + view.y),
                // Screenshots of small screens keep their pixels instead of a blur.
                imageRendering: view.scale > 1 ? 'pixelated' : undefined,
              }}
            />
          )}
        </div>
        {failed || pic ? null : (
          <p className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-white/70">
            Loading…
          </p>
        )}
        {count > 1 ? (
          <>
            <button type="button" aria-label="Previous image" onClick={() => go(-1)} className={`${nav} left-2`}>
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Next image" onClick={() => go(1)} className={`${nav} right-2`}>
              <ChevronRight size={22} aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col items-center gap-1 pt-1 pb-[max(8px,env(safe-area-inset-bottom))]">
        <div role="group" aria-label="Zoom" className="flex items-center">
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out (-)"
            disabled={!pic || !zoomed}
            onClick={() => step(-1)}
            className={icon}
          >
            <Minus size={18} aria-hidden="true" />
          </button>
          <span className="w-14 text-center font-mono" data-testid="picture-zoom">
            {pic ? `${Math.round(view.scale * 100)}%` : '–'}
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in (+)"
            disabled={!pic || view.scale >= MAX_SCALE}
            onClick={() => step(1)}
            className={icon}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
          <ZoomPreset
            label="Fit"
            title="Fit to the screen (0)"
            on={!zoomed}
            disabled={!pic}
            className={icon}
            onClick={() => update(() => ({ view: null }))}
          />
          <ZoomPreset
            label="100%"
            title="Real size (1)"
            on={Math.abs(view.scale - 1) < 0.001}
            disabled={!pic}
            className={icon}
            onClick={() => zoomTo(1)}
          />
        </div>
        {count > 1 ? (
          <div
            ref={thumbs}
            className="relative flex max-w-full gap-1.5 overflow-x-auto px-3 py-1 [@media(max-height:499px)]:hidden"
          >
            {images.map((image, i) => (
              <button
                key={`${i}-${image.src}`}
                type="button"
                aria-label={`Show ${image.name}`}
                aria-current={i === index ? 'true' : undefined}
                title={image.name}
                onClick={() => onIndex(i)}
                className={`h-12 w-14 shrink-0 overflow-hidden rounded border-2 bg-white/10 ${i === index ? 'border-ac' : 'border-transparent opacity-60 hover:opacity-100'}`}
              >
                <img
                  src={image.src}
                  alt=""
                  loading="lazy"
                  draggable={false}
                  onError={(e) => (e.currentTarget.style.visibility = 'hidden')}
                  className="size-full object-cover"
                />
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

function ZoomPreset({
  label,
  title,
  on,
  disabled,
  className,
  onClick,
}: {
  label: string;
  title: string;
  on: boolean;
  disabled: boolean;
  className: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={`${className} w-auto min-w-11 px-2 ${on ? 'font-semibold' : 'text-white/70'}`}
    >
      {label}
    </button>
  );
}
