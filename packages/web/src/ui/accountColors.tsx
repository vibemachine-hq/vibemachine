/**
 * Account colours (task VM-348, docs/DESIGN.md "Account colours"): 64 fixed colours, one per account
 * (`Account.color` = the index), generated once by `scripts/account-palette.mjs` (OKLCH, no violet or purple). Every
 * colour keeps ≥ 3:1 on the light and the dark surfaces (as a dot or bar) and carries black or white text at ≥ 4.5:1
 * (as a chip background). Shown beside the account's name, never alone.
 */
import type { CSSProperties, KeyboardEvent } from 'react';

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
