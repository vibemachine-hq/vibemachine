/**
 * Issue intake (task VM-1757): which new issues of synced repos and trackers become tasks — the rules, the per-author
 * cap and the issue comments (`integrations.issue_intake.*`). Edited on the Trackers tab (the platform value) and in a
 * project's Settings › Integrations (its own value); no longer a row of the Advanced settings.
 */
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { Card, CardHeader } from '../../ui/kit.js';

export const ISSUE_INTAKE_PREFIX = 'integrations.issue_intake';

/** The rows of the issue intake keys, in config order. */
export function intakeRows(rows: readonly ConfigRow[]): ConfigRow[] {
  return rows.filter((r) => r.path === ISSUE_INTAKE_PREFIX || r.path.startsWith(`${ISSUE_INTAKE_PREFIX}.`));
}

export function IssueIntakeCard({
  rows,
  editing,
  layer,
  reveal = null,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** A `?setting=` key to flash and keep in view. */
  reveal?: string | null;
}) {
  const [explained, setExplained] = useState<string | null>(null);
  const { hash } = useLocation();
  const ref = useRef<HTMLElement>(null);
  const list = intakeRows(rows);
  const shown = list.length > 0;
  // `#issue-intake` (a tracker card's link, settings search): the card renders after the config loads.
  useEffect(() => {
    if (shown && hash === '#issue-intake') ref.current?.scrollIntoView({ block: 'start' });
  }, [shown, hash]);
  if (!shown) return null;
  return (
    <section ref={ref} id="issue-intake" aria-label="Issue intake" className="min-w-0 scroll-mt-16">
      <Card>
        <CardHeader title="Issue intake" />
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-tx2">
          {layer === 'global'
            ? 'Which new issues become tasks: issues of the trackers used as issue sources and of repos that sync ' +
              "their repo host's issues. The default of every project; a project can set its own."
            : "Which new issues of this project's issue sources and synced repos become tasks. A value set here wins " +
              'over the platform value.'}
        </p>
        <ConfigTable
          rows={list}
          allRows={rows}
          layer={layer}
          pending={editing.pending}
          selected={explained}
          onSelect={setExplained}
          explainInline
          reveal={reveal}
          onEdit={editing.edit}
          onUndo={editing.undo}
          errors={editing.fieldErrors}
          saving={editing.saving}
        />
      </Card>
    </section>
  );
}
