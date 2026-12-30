/**
 * Two pictures compared over the whole window (task VM-3126): side by side with zoom (`ImageCompare` of the file
 * viewer), or on top of each other with a slider that uncovers one from the other. Esc, Back or ✕ closes it.
 */
import type { GalleryItem } from '@vibem/shared';
import { ArrowLeftRight, GripVertical, X } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { fullTime } from '../../ui/format.js';
import { ErrorLine } from '../../ui/kit.js';
import { isTopModal, useModal } from '../../ui/useModal.js';
import { Button, Segmented } from '../controls.js';
import { contentUrl } from '../runs/contentUrl.js';
import { ImageCompare } from '../workbench/FileViewer.js';
import { sliderKey, sourceText } from './galleryModel.js';

type Mode = 'side' | 'slider';
const label = (a: GalleryItem) => `${a.name} · ${sourceText(a)} · ${fullTime(a.created_at)}`;

export function CompareView({ pair, onClose }: { pair: readonly [GalleryItem, GalleryItem]; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>('side');
  const [swapped, setSwapped] = useState(false);
  const [left, right] = swapped ? [pair[1], pair[0]] : pair;
  useModal(root, { onBack: onClose });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && isTopModal(root.current) && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label="Compare pictures"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col bg-bg text-tx outline-none"
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-bd bg-s1 px-3 py-2">
        <Segmented<Mode>
          label="Compare"
          value={mode}
          options={['side', 'slider']}
          labels={{ side: 'Side by side', slider: 'Slider' }}
          onChange={setMode}
          nowrap
        />
        <Button square label="Swap the pictures" title="Swap the pictures" onClick={() => setSwapped((s) => !s)}>
          <ArrowLeftRight size={14} aria-hidden="true" />
        </Button>
        <span className="flex-1" />
        <Button square label="Close" title="Close (Esc)" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>
      {mode === 'side' ? (
        <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
          <ImageCompare
            main={{ src: contentUrl(left.id), label: label(left) }}
            other={{ src: contentUrl(right.id), label: label(right) }}
          />
        </div>
      ) : (
        <Slider key={`${left.id}-${right.id}`} left={left} right={right} />
      )}
    </div>,
    document.body,
  );
}

function Slider({ left, right }: { left: GalleryItem; right: GalleryItem }) {
  const stage = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(50);
  const [failed, setFailed] = useState<string | null>(null);
  const moveTo = (e: PointerEvent) => {
    const r = stage.current!.getBoundingClientRect();
    if (r.width) setAt(Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100)));
  };
  // Each picture is cut at the line, so an uneven pair never shows one through the other's margin.
  const picture = (a: GalleryItem, clipPath: string) => (
    <img
      src={contentUrl(a.id)}
      alt={a.name}
      draggable={false}
      onError={() => setFailed(a.name)}
      className="pointer-events-none absolute inset-0 size-full object-contain"
      style={{ clipPath }}
    />
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-3 pb-[max(12px,env(safe-area-inset-bottom))]">
      <div className="flex min-w-0 justify-between gap-3 font-mono text-[11px] text-tx3">
        <span className="min-w-0 truncate" title={label(left)}>{`← ${label(left)}`}</span>
        <span className="min-w-0 truncate text-right" title={label(right)}>{`${label(right)} →`}</span>
      </div>
      {failed ? <ErrorLine className="text-[13px]">{`${failed} could not be loaded.`}</ErrorLine> : null}
      <div
        ref={stage}
        data-testid="compare-slider"
        className="relative min-h-0 flex-1 cursor-ew-resize touch-none overflow-hidden rounded-md border border-bd bg-s2 select-none"
        onPointerDown={(e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          moveTo(e);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) moveTo(e);
        }}
      >
        {picture(left, `inset(0 ${100 - at}% 0 0)`)}
        {picture(right, `inset(0 0 0 ${at}%)`)}
        <div
          role="slider"
          tabIndex={0}
          aria-label="Part of the left picture shown"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(at)}
          aria-valuetext={`${Math.round(at)}%`}
          onKeyDown={(e) => {
            const next = sliderKey(at, e.key);
            if (next === null) return;
            e.preventDefault();
            setAt(next);
          }}
          className="group absolute inset-y-0 flex w-11 -translate-x-1/2 items-center justify-center outline-none!"
          style={{ left: `${at}%` }}
        >
          <span className="absolute inset-y-0 w-0.5 bg-ac" aria-hidden="true" />
          <span className="relative flex h-10 w-6 items-center justify-center rounded-full border border-ac bg-s1 text-tx shadow group-focus-visible:ring-2 group-focus-visible:ring-ac">
            <GripVertical size={14} aria-hidden="true" />
          </span>
        </div>
      </div>
    </div>
  );
}
