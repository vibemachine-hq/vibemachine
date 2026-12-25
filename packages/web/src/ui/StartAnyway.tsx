/**
 * "Start anyway" (task VM-177): when the only reason no node takes a run is that its allocatable resources are taken,
 * the owner may start it regardless. The master marks such a refusal `forceable` (409 `no_placement`); a stored error
 * text (the provisioning session's `error`) is recognised by its wording.
 */
import type { UiMode } from '@vibem/shared';
import { ApiError } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { plainTerm, useKitMode } from './simple.js';

export interface Forceable {
  /** The node it would go to, when the master named it. */
  node: string | null;
  /** What is short, e.g. `not enough allocatable resources (memory: 4096 MB … > 6014 MB)`. */
  shortfall: string;
}

const SHORT = /not enough allocatable resources \([^)]*\)/;

/** The forced start a refusal allows, or null. */
export function forceableOf(err: unknown): Forceable | null {
  if (err instanceof ApiError) {
    const d = err.details as { forceable?: unknown; force_node?: unknown; overcommit?: unknown } | undefined;
    if (d?.forceable !== true) return null;
    return {
      node: typeof d.force_node === 'string' ? d.force_node : null,
      shortfall: typeof d.overcommit === 'string' ? d.overcommit : (SHORT.exec(err.message)?.[0] ?? ''),
    };
  }
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  const m = SHORT.exec(text);
  return m ? { node: null, shortfall: m[0] } : null;
}

/** MB the node would be over by, from `memory: X MB requested by … + Y MB > Z MB` (null when memory is not short). */
export function overMb(shortfall: string): number | null {
  const m = /memory: ([\d.]+) MB requested by [^+]*\+ ([\d.]+) MB > ([\d.]+) MB/.exec(shortfall);
  if (!m) return null;
  return Math.round(Number(m[1]) + Number(m[2]) - Number(m[3]));
}

/** What a forced start does to the node: the reason beside Start anyway. */
export function overcommitWarning(f: Forceable, mode: UiMode = 'expert'): string {
  const over = overMb(f.shortfall);
  return `Only the allocatable resources are taken. Starting anyway overcommits ${f.node ?? `the ${plainTerm('node', mode)}`}${over !== null ? ` by ${over} MB` : ''}; runs may be OOM-killed.`;
}

/** The warning and the button; `onForce` repeats the start with `force: true`. */
export function StartAnyway({
  forceable,
  onForce,
  pending,
  label = 'Start anyway',
}: {
  forceable: Forceable;
  onForce: () => void;
  pending?: boolean;
  label?: string;
}) {
  const mode = useKitMode();
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 text-[13px]" data-testid="start-anyway">
      <span className="min-w-0 flex-1 break-words text-yellow">{overcommitWarning(forceable, mode)}</span>
      <Button disabled={pending} onClick={onForce}>
        {label}
      </Button>
    </div>
  );
}
