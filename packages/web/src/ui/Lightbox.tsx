/**
 * Full-size image viewer (task VM-148): a dark overlay with the image fitted to the screen, its name, "2 / 5",
 * download and close; previous/next buttons and ←/→ keys move through the list, Esc or a click on the backdrop closes.
 */
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useModal } from './useModal.js';
import { createPortal } from 'react-dom';

export interface LightboxImage {
  src: string;
  name: string;
}

/** The index after a step of `delta`, wrapping around the list. */
export function stepIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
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
  // Focus in, Tab kept inside, the page behind inert, focus back on close (VM-2052).
  useModal(modalRoot, { onBack: onClose });
  const count = images.length;
  const current = images[Math.min(index, count - 1)];
  useEffect(() => {
    close.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight' && count > 1) onIndex(stepIndex(index, 1, count));
      else if (e.key === 'ArrowLeft' && count > 1) onIndex(stepIndex(index, -1, count));
      else return;
      // The viewer's keys stay with it: Esc must not also close the drawer or dialog below.
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [index, count, onIndex, onClose]);
  if (!current || typeof document === 'undefined') return null;
  const nav =
    'absolute top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70';
  return createPortal(
    <div
      ref={modalRoot}
      role="dialog"
      aria-modal="true"
      aria-label={`Image ${current.name}`}
      className="fixed inset-0 z-[60] flex flex-col bg-[rgb(11_13_16/0.96)]"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="flex min-w-0 items-center gap-3 px-4 py-2 text-[13px] text-white">
        <span className="min-w-0 flex-1 truncate font-mono" title={current.name}>
          {current.name}
        </span>
        {count > 1 ? <span className="shrink-0 font-mono text-white/70">{`${index + 1} / ${count}`}</span> : null}
        <a
          href={current.src}
          download={current.name}
          aria-label="Download"
          title="Download"
          className="flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-white/10"
        >
          <Download size={18} aria-hidden="true" />
        </a>
        <button
          ref={close}
          type="button"
          onClick={onClose}
          aria-label="Close"
          title="Close (Esc)"
          className="flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-white/10"
        >
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center px-2 pb-4 md:px-16"
        onClick={(e) => e.target === e.currentTarget && onClose()}
      >
        <img src={current.src} alt={current.name} className="max-h-full max-w-full object-contain" />
        {count > 1 ? (
          <>
            <button
              type="button"
              aria-label="Previous image"
              onClick={() => onIndex(stepIndex(index, -1, count))}
              className={`${nav} left-2`}
            >
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Next image"
              onClick={() => onIndex(stepIndex(index, 1, count))}
              className={`${nav} right-2`}
            >
              <ChevronRight size={22} aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
