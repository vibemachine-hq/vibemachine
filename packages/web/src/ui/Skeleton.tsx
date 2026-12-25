/**
 * Grey blocks in the size of the content while it loads (DESIGN §6, VM-2815): one look for lists, cards and the board
 * instead of a page that is blank but for the word "Loading…". Screen readers hear "Loading…" once per skeleton; the
 * blocks themselves are hidden from them. A section inside a card that already stands keeps its one `Note` line.
 */
import type { ReactNode } from 'react';
import { Card, CardHeader } from './kit.js';

/** One grey bar; `className` gives its size (`h-3 w-28`). */
export function SkeletonBar({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      className={`block max-w-full animate-pulse rounded bg-s3 motion-reduce:animate-none ${className}`}
    />
  );
}

function Frame({
  className = '',
  testId,
  children,
}: {
  className?: string;
  testId?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div role="status" className={`min-w-0 ${className}`} data-testid={testId ?? 'skeleton'}>
      <span className="sr-only">Loading…</span>
      {children}
    </div>
  );
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

function Rows({ rows, control }: { rows: number; control: boolean }) {
  return (
    <ul aria-hidden="true" className="divide-y divide-bd">
      {range(rows).map((i) =>
        control ? (
          <li key={i} className="flex items-center gap-3 px-4 py-3">
            <SkeletonBar className="h-3 w-28" />
            <SkeletonBar className="h-3 flex-1" />
            <SkeletonBar className="h-5 w-9 rounded-full" />
          </li>
        ) : (
          <li key={i} className="flex h-16 flex-col justify-center gap-2.5 px-4">
            <SkeletonBar className="h-3 w-3/4" />
            <SkeletonBar className="h-3 w-2/5" />
          </li>
        ),
      )}
    </ul>
  );
}

export function Skeleton({
  cards = [5],
  title = false,
  control = false,
  tiles = 0,
  bare = false,
  testId,
}: {
  /** One card per entry, with that many rows. */
  cards?: readonly number[];
  /** The cards' header: its text when it is known already, `true` for a grey bar. */
  title?: string | boolean;
  /** Rows of one line with a switch at the end (settings, the tools catalog) instead of two lines of text. */
  control?: boolean;
  /** A row of number tiles above the cards. */
  tiles?: number;
  /** Rows without a card around them, for a frame that stands already. */
  bare?: boolean;
  testId?: string;
}) {
  return (
    <Frame className="flex flex-col gap-4" testId={testId}>
      {tiles ? (
        <div aria-hidden="true" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {range(tiles).map((i) => (
            <Card key={i} className="flex h-[108px] flex-col gap-3 px-3.5 py-3.5">
              <SkeletonBar className="h-2.5 w-16" />
              <SkeletonBar className="h-5 w-24" />
              <SkeletonBar className="h-3 w-3/4" />
            </Card>
          ))}
        </div>
      ) : null}
      {cards.map((rows, i) =>
        bare ? (
          <Rows key={i} rows={rows} control={control} />
        ) : (
          <Card key={i}>
            {typeof title === 'string' ? (
              <CardHeader title={title} />
            ) : title ? (
              <div className="flex h-11 items-center border-b border-bd px-4">
                <SkeletonBar className="h-3 w-24" />
              </div>
            ) : null}
            <Rows rows={rows} control={control} />
          </Card>
        ),
      )}
    </Frame>
  );
}

/** The Kanban board while its tasks load: four columns of cards, on phones the groups below each other. */
export function BoardSkeleton() {
  return (
    <Frame>
      <div aria-hidden="true" className="grid gap-3 md:grid-cols-4">
        {[3, 1, 2, 2].map((cards, column) => (
          <div key={column} className="flex min-w-0 flex-col gap-2">
            <div className="flex h-8 items-center px-1">
              <SkeletonBar className="h-3 w-24" />
            </div>
            {range(cards).map((i) => (
              <Card key={i} className="flex h-16 flex-col justify-center gap-2.5 px-3">
                <SkeletonBar className="h-3 w-4/5" />
                <SkeletonBar className="h-3 w-2/5" />
              </Card>
            ))}
          </div>
        ))}
      </div>
    </Frame>
  );
}
