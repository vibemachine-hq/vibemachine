/**
 * Pictures of one chat message (task VM-3121): a single one is a plain preview, two or more are a carousel (swipe,
 * arrows, arrow keys) with the next one peeking in. A click opens the viewer at that picture with the whole set. The
 * height is fixed before anything loads, so the chat never jumps; every picture is shown whole, whatever its shape.
 */
import { ChevronLeft, ChevronRight, Download, ImageOff } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { formatSize } from './attachmentsModel.js';
import type { LightboxImage } from './Lightbox.js';
import { prefersReducedMotion } from './motion.js';
import { slideAt, slideTarget, type Strip } from './pictureView.js';
import { openPictures } from './pictureViewer.js';

/** Raster images the chat shows inline (an SVG is active content). */
export const RASTER_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

const HEIGHT = 'h-[320px] max-md:h-[240px]';
const FRAME =
  'rounded-md border border-bd bg-[repeating-conic-gradient(var(--s3)_0_25%,transparent_0_50%)] bg-[length:16px_16px]';

export function Pictures({ images, testId }: { images: readonly LightboxImage[]; testId?: string }) {
  if (!images.length) return null;
  if (images.length > 1) return <Carousel images={images} testId={testId} />;
  return (
    <div className={`flex min-w-0 ${HEIGHT}`}>
      <Picture images={images} index={0} testId={testId} />
    </div>
  );
}

function Picture({
  images,
  index,
  testId,
  className = '',
}: {
  images: readonly LightboxImage[];
  index: number;
  testId?: string;
  className?: string;
}) {
  const image = images[index]!;
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === image.src) {
    return (
      <div
        role="group"
        aria-label={image.name}
        className={`flex h-full w-full max-w-[420px] min-w-0 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-bd p-3 text-center text-[12px] text-tx2 ${className}`}
      >
        <ImageOff size={18} aria-hidden="true" className="text-tx3" />
        <p>This picture could not be loaded.</p>
        <a
          href={image.src}
          download={image.name}
          aria-label={`Download ${image.name}`}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2.5 font-semibold text-tx hover:bg-s3 max-md:min-h-11"
        >
          <Download size={13} aria-hidden="true" />
          Download
        </a>
      </div>
    );
  }
  return (
    <button
      type="button"
      data-picture={index}
      aria-label={`View ${image.name}`}
      title={image.name}
      onClick={(e) => openPictures(images, index, e.currentTarget)}
      className={`flex h-full max-w-full min-w-0 cursor-zoom-in items-center justify-center rounded-md ${className}`}
    >
      <img
        src={image.src}
        alt={image.name}
        loading="lazy"
        draggable={false}
        data-testid={testId}
        onError={() => setFailed(image.src)}
        className={`max-h-full max-w-full object-contain ${FRAME}`}
      />
    </button>
  );
}

function Carousel({ images, testId }: { images: readonly LightboxImage[]; testId?: string }) {
  const strip = useRef<HTMLUListElement>(null);
  /** Where a button's smooth scroll is heading, so quick presses add up. */
  const heading = useRef<number | null>(null);
  const [at, setAt] = useState({ index: 0, prev: false, next: true, fits: false });
  const count = images.length;

  const measure = (el: HTMLElement): Strip => ({
    starts: [...el.children].map((c) => (c as HTMLElement).offsetLeft),
    max: el.scrollWidth - el.clientWidth,
  });
  const settle = useCallback((left: number) => {
    const el = strip.current;
    if (!el) return;
    const s = measure(el);
    const next = {
      index: slideAt(left, s),
      prev: slideTarget(left, -1, s) !== null,
      next: slideTarget(left, 1, s) !== null,
      fits: s.max <= 2,
    };
    setAt((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
  }, []);
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    settle(el.scrollLeft);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => settle(el.scrollLeft));
    ro.observe(el);
    return () => ro.disconnect();
  }, [settle, count]);

  const scrollTo = (left: number) => {
    heading.current = left;
    settle(left);
    strip.current?.scrollTo({ left, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
  };
  const go = (dir: 1 | -1) => {
    const el = strip.current;
    const to = el && slideTarget(heading.current ?? el.scrollLeft, dir, measure(el));
    if (to !== null) scrollTo(to);
  };
  const onScroll = () => {
    const left = strip.current?.scrollLeft ?? 0;
    if (heading.current !== null && Math.abs(left - heading.current) > 2) return;
    heading.current = null;
    settle(left);
  };
  // The reader's own scrolling overrides a button's.
  const taken = () => {
    heading.current = null;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const el = strip.current;
    const slide = (e.target as HTMLElement).closest('li');
    const target = slide && (dir > 0 ? slide.nextElementSibling : slide.previousElementSibling);
    if (!el || !slide) return go(dir);
    if (!(target instanceof HTMLElement)) return;
    target.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true });
    scrollTo(Math.min(target.offsetLeft, measure(el).max));
  };

  const arrow =
    'inline-flex size-8 items-center justify-center rounded-md border border-bd bg-s2 text-tx2 hover:bg-s3 hover:text-tx disabled:opacity-40 max-md:size-11';
  return (
    <div
      role="group"
      aria-roledescription="carousel"
      aria-label={`${count} pictures`}
      data-testid="picture-carousel"
      onKeyDown={onKeyDown}
      className="flex w-full min-w-0 flex-col gap-1.5"
    >
      <ul
        ref={strip}
        onScroll={onScroll}
        onPointerDown={taken}
        onTouchStart={taken}
        onWheel={taken}
        className="relative flex snap-x snap-mandatory gap-2 overflow-x-auto overscroll-x-contain [scrollbar-width:none]"
      >
        {images.map((image, i) => (
          <li
            key={`${i}-${image.src}`}
            className="flex w-[85%] max-w-[420px] shrink-0 snap-start flex-col rounded-md border border-bd bg-s2"
          >
            <div className={`min-h-0 p-1.5 ${HEIGHT}`}>
              <Picture images={images} index={i} testId={testId} className="w-full" />
            </div>
            <div className="flex h-9 min-w-0 items-center gap-2 border-t border-bd pl-2.5 text-[11px] max-md:h-11">
              <span className="min-w-0 flex-1 truncate font-mono text-tx2" title={image.name}>
                {image.name}
              </span>
              {image.size ? <span className="shrink-0 text-tx3">{formatSize(image.size)}</span> : null}
              <a
                href={image.src}
                download={image.name}
                aria-label={`Download ${image.name}`}
                title="Download"
                className="flex h-full w-9 shrink-0 items-center justify-center text-tx3 hover:text-tx max-md:w-11"
              >
                <Download size={13} aria-hidden="true" />
              </a>
            </div>
          </li>
        ))}
      </ul>
      {at.fits ? null : (
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            aria-label="Previous picture"
            disabled={!at.prev}
            onClick={() => go(-1)}
            className={arrow}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <span className="flex items-center gap-1.5" aria-hidden="true">
            {count <= 10
              ? images.map((_, i) => (
                  <span key={i} className={`size-1.5 rounded-full ${i === at.index ? 'bg-ac' : 'bg-s3'}`} />
                ))
              : null}
          </span>
          <span className="font-mono text-[11px] text-tx3" aria-live="polite">{`${at.index + 1} / ${count}`}</span>
          <button type="button" aria-label="Next picture" disabled={!at.next} onClick={() => go(1)} className={arrow}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
