/**
 * Account colours (task VM-348, docs/DESIGN.md "Account colours"): 64 fixed colours, one per account
 * (`Account.color` = the index), generated once by `scripts/account-palette.mjs` (OKLCH, no violet or purple). Every
 * colour keeps ≥ 3:1 on the light and the dark surfaces (as a dot or bar) and carries black or white text at ≥ 4.5:1
 * (as a chip background). Shown beside the account's name, never alone.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useBackCloses } from './backClose.js';
import { popoverPlace } from './TaskRef.js';

export const ACCOUNT_PALETTE: readonly string[] = [
  '#C64C8D',
  '#7F7C0C',
  '#1283A6',
  '#A46E0A',
  '#098784',
  '#CE511B',
  '#118A58',
  '#CE496E',
  '#638307',
  '#0D7FC1',
  '#92760A',
  '#0E8594',
  '#B86203',
  '#028972',
  '#D14B4B',
  '#278B1D',
  '#A2536F',
  '#677219',
  '#0574A1',
  '#8A660F',
  '#11787E',
  '#A1592F',
  '#047B5C',
  '#A6535B',
  '#4F7730',
  '#376FA9',
  '#7B6C00',
  '#11768C',
  '#995F18',
  '#0A796F',
  '#A65545',
  '#307A46',
  '#C6668F',
  '#868B14',
  '#0C8FBD',
  '#AF7C11',
  '#139496',
  '#C86C41',
  '#00986A',
  '#CC6676',
  '#699134',
  '#398ACE',
  '#9C8407',
  '#0A92A8',
  '#BF7324',
  '#189684',
  '#CC685C',
  '#46954F',
  '#D02F6E',
  '#65790D',
  '#0978AE',
  '#8D6C09',
  '#0B7D87',
  '#B25905',
  '#138066',
  '#D42F45',
  '#378109',
  '#056FDB',
  '#7C7301',
  '#157B96',
  '#9F6400',
  '#107E78',
  '#CE3D07',
  '#0B8249',
];

/** The colour of a palette index; out of range or unknown = the neutral gray token. */
export function accountColor(index: number | null | undefined): string {
  return index !== null && index !== undefined && ACCOUNT_PALETTE[index] ? ACCOUNT_PALETTE[index] : 'var(--gray)';
}

/** sRGB relative luminance of a `#RRGGBB` colour (WCAG 2). */
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two `#RRGGBB` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Text colour on a chip of the account's colour: black or white, whichever contrasts more. */
export function accountTextOn(index: number | null | undefined): string {
  const bg = index !== null && index !== undefined ? ACCOUNT_PALETTE[index] : undefined;
  if (!bg) return 'var(--tx)';
  return contrast(bg, '#000000') >= contrast(bg, '#FFFFFF') ? '#000000' : '#FFFFFF';
}

/** A round swatch of the account's colour (decorative: the name stands beside it). */
export function AccountDot({ color, size = 8 }: { color: number | null | undefined; size?: number }) {
  const style: CSSProperties = { width: size, height: size, background: accountColor(color) };
  return (
    <span
      aria-hidden="true"
      data-account-color={color ?? ''}
      className="inline-block shrink-0 rounded-full"
      style={style}
    />
  );
}

/** The account's name with its colour dot in front; `truncate` cuts a long name with an ellipsis. */
export function AccountLabel({
  name,
  color,
  className = '',
}: {
  name: string;
  color: number | null | undefined;
  className?: string;
}) {
  return (
    <span className={`inline-flex min-w-0 items-center gap-1.5 ${className}`}>
      <AccountDot color={color} />
      <span className="min-w-0 truncate" title={name}>
        {name}
      </span>
    </span>
  );
}

/**
 * The 64 swatches as a radio group (8 × 8, square cells that fill the width): the selected one is ringed, a swatch
 * another account uses names it in its tooltip and carries a small mark. Arrow keys move the selection.
 */
export function AccountColorPicker({
  value,
  onChange,
  usedBy = new Map(),
  label = 'Colour',
}: {
  value: number;
  onChange: (index: number) => void;
  /** Palette index → names of the other accounts with that colour. */
  usedBy?: ReadonlyMap<number, readonly string[]>;
  label?: string;
}) {
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 8, ArrowUp: -8 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = (value + step + ACCOUNT_PALETTE.length) % ACCOUNT_PALETTE.length;
    onChange(next);
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-index="${next}"]`)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className="grid max-w-[360px] grid-cols-8 gap-1.5" onKeyDown={move}>
      {ACCOUNT_PALETTE.map((c, i) => {
        const others = usedBy.get(i) ?? [];
        const selected = i === value;
        return (
          <button
            key={c}
            type="button"
            role="radio"
            data-index={i}
            aria-checked={selected}
            aria-label={`Colour ${i}${others.length ? `, used by ${others.join(', ')}` : ''}`}
            title={others.length ? `Used by ${others.join(', ')}` : `Colour ${i}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(i)}
            className={`relative aspect-square w-full rounded-md outline-offset-2 ${
              selected ? 'ring-2 ring-tx ring-offset-2 ring-offset-s1' : 'hover:scale-110'
            }`}
            style={{ background: c }}
          >
            {others.length ? (
              <span
                aria-hidden="true"
                className="absolute top-1/2 left-1/2 size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{ background: accountTextOn(i) }}
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The account's colour as one square with "Change" (VM-2802): the 64 swatches open in a popover. Arrow keys try colours
 * with it open; a click, Enter, Escape, Back or a press beside it closes it.
 */
export function AccountColorField({
  value,
  onChange,
  usedBy,
}: {
  value: number;
  onChange: (index: number) => void;
  usedBy?: ReadonlyMap<number, readonly string[]>;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const id = useId();
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`Change colour (now ${value})`}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 shrink-0 items-center gap-2 rounded-md border border-bd bg-s2 px-2.5 text-[13px] text-tx hover:bg-s3 max-md:h-11"
      >
        <span
          aria-hidden="true"
          data-account-color={value}
          className="size-4 rounded"
          style={{ background: accountColor(value) }}
        />
        Change
      </button>
      {open ? (
        <ColorPopover id={id} anchor={button} value={value} onChange={onChange} usedBy={usedBy} onClose={close} />
      ) : null}
    </>
  );
}

const POPOVER_WIDTH = 320;

function ColorPopover({
  id,
  anchor,
  value,
  onChange,
  usedBy,
  onClose,
}: {
  id: string;
  anchor: RefObject<HTMLButtonElement | null>;
  value: number;
  onChange: (index: number) => void;
  usedBy: ReadonlyMap<number, readonly string[]> | undefined;
  /** `refocus`: the focus goes back to the button. */
  onClose: (refocus: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useBackCloses(true, () => onClose(true));
  useLayoutEffect(() => {
    const update = () => {
      const a = anchor.current?.getBoundingClientRect();
      const height = box.current?.offsetHeight;
      if (!a || height === undefined) return;
      const { left, top } = popoverPlace(
        a,
        { width: POPOVER_WIDTH, height },
        { width: innerWidth, height: innerHeight },
      );
      // A low window (a phone in landscape) has room neither below nor above: over the button then.
      setPlace({ left, top: Math.max(8, Math.min(top, innerHeight - 8 - height)) });
    };
    update();
    box.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    addEventListener('resize', update);
    addEventListener('scroll', update, true);
    return () => {
      removeEventListener('resize', update);
      removeEventListener('scroll', update, true);
    };
  }, [anchor]);
  useEffect(() => {
    // Capture phase: Escape closes only the popover, not the dialog around it.
    const key = (e: globalThis.KeyboardEvent) => {
      // Tab goes on from the button, as if the popover stood right behind it.
      if (e.key === 'Tab') onClose(true);
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose(true);
    };
    const outside = (e: Event) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.current?.contains(t)) onClose(false);
    };
    addEventListener('keydown', key, true);
    addEventListener('pointerdown', outside);
    addEventListener('focusin', outside);
    return () => {
      removeEventListener('keydown', key, true);
      removeEventListener('pointerdown', outside);
      removeEventListener('focusin', outside);
    };
  }, [anchor, onClose]);
  // Inside the dialog (everything outside a modal is inert), but not in its scrolling body, which would cut it off.
  const host = anchor.current?.closest('[role="dialog"]') ?? document.body;
  return createPortal(
    <div
      ref={box}
      id={id}
      role="group"
      aria-label="Account colours"
      onClick={(e) => {
        if ((e.target as Element).closest('[role="radio"]')) onClose(true);
      }}
      style={{ width: POPOVER_WIDTH, left: place?.left ?? -9999, top: place?.top ?? 0 }}
      className="fixed z-50 flex max-h-[calc(100dvh-16px)] flex-col gap-2 overflow-y-auto rounded-lg border border-bd bg-s1 p-3 text-[12px] text-tx3 shadow-xl"
    >
      <AccountColorPicker value={value} onChange={onChange} {...(usedBy ? { usedBy } : {})} />
      <p>Shown beside the name on runs, limits and usage. A dot marks colours other accounts use.</p>
    </div>,
    host,
  );
}
