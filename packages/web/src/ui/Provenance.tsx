/**
 * Where a setting's value comes from (DESIGN §4 `ProvenanceBadge`, VM-2794): one word and one colour per layer on every
 * settings page. A place that needs the word in a sentence or a title takes it from {@link PROVENANCE_WORD}.
 */
import type { ConfigLayer } from '@vibem/shared';

export const PROVENANCE_WORD: Record<ConfigLayer, string> = {
  default: 'built-in',
  global: 'platform',
  project: 'this project',
  mode: 'mode',
  task: 'task',
};

export const LAYER_TONE: Record<ConfigLayer, 'tx3' | 'blue' | 'yellow' | 'teal'> = {
  default: 'tx3',
  global: 'tx3',
  project: 'blue',
  mode: 'yellow',
  task: 'teal',
};

/** What Reset does on a layer (its button's title): back to the value of the layer below. */
export const resetTitle = (layer: ConfigLayer): string =>
  layer === 'project' ? 'Reset to the platform value' : 'Reset to the built-in value';

/** built-in: filled grey; platform: grey outline; this project: blue outline (mode yellow, task teal). */
export function ProvenanceBadge({ source }: { source: ConfigLayer }) {
  const c = `var(--${LAYER_TONE[source]})`;
  return (
    <span
      data-provenance={source}
      className="inline-flex h-[18px] shrink-0 items-center rounded-[4px] border px-1.5 text-[11px] font-semibold whitespace-nowrap"
      style={
        source === 'default'
          ? { color: c, borderColor: 'transparent', background: `color-mix(in srgb, ${c} 14%, transparent)` }
          : { color: c, borderColor: `color-mix(in srgb, ${c} 55%, transparent)` }
      }
    >
      {PROVENANCE_WORD[source]}
    </span>
  );
}
