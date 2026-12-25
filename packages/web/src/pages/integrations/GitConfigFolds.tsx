/**
 * The `git.*` settings of the Git tab (VM-2789): two folded lines under the providers. "Commit author and polling" is
 * what an owner may want to change; "Limits" (push sizes, the git proxy) is left out in simple mode. A `?setting=` link
 * to one of the keys opens its fold with the key explained; Explain opens under a key on a click.
 */
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { Card } from '../../ui/kit.js';
import { useKitMode } from '../../ui/simple.js';
import { configGroupRows } from '../settings/GlobalSettings.js';

const COMMON: ReadonlySet<string> = new Set(['git.identity.name', 'git.identity.email', 'git.poll_minutes']);

export function GitConfigFolds({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const target = useSearchParams()[0].get('setting');
  const simple = useKitMode() === 'simple';
  const git = configGroupRows(rows, 'git');
  const common = git.filter((r) => COMMON.has(r.path));
  const limits = git.filter((r) => !COMMON.has(r.path));
  const asked = limits.some((r) => r.path === target);
  return (
    <>
      <ConfigFold title="Commit author and polling" rows={common} allRows={rows} editing={editing} target={target} />
      {simple && !asked ? null : (
        <ConfigFold title="Limits" rows={limits} allRows={rows} editing={editing} target={target} />
      )}
    </>
  );
}

function ConfigFold({
  title,
  rows,
  allRows,
  editing,
  target,
}: {
  title: string;
  rows: readonly ConfigRow[];
  allRows: readonly ConfigRow[];
  editing: ConfigEditing;
  target: string | null;
}) {
  const here = target !== null && rows.some((r) => r.path === target);
  const [open, setOpen] = useState(here);
  const box = useRef<HTMLDetailsElement>(null);
  const { select } = editing;
  useEffect(() => {
    if (!here) return;
    setOpen(true);
    select(target);
    box.current?.scrollIntoView?.({ block: 'center' });
    // Only when the link changes: `select` is a new function on every render.
  }, [here, target]);
  if (!rows.length) return null;
  const set = rows.filter((r) => r.source === 'global').length;
  // A value the master refused is never hidden behind a closed fold.
  const refused = rows.some((r) => editing.fieldErrors.has(r.path));
  return (
    <Card>
      <details
        ref={box}
        className="group min-w-0"
        open={open || refused}
        onToggle={(e) => setOpen(e.currentTarget.open)}
        data-fold={title}
      >
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 text-[13px] font-[650]">
          <span className="text-tx3 transition-transform group-open:rotate-90" aria-hidden="true">
            ▸
          </span>
          {title}
          {set ? <span className="ml-auto text-[12px] font-normal text-tx3">{`${set} changed`}</span> : null}
        </summary>
        <div className="border-t border-bd">
          <ConfigTable
            rows={rows}
            allRows={allRows}
            layer="global"
            pending={editing.pending}
            selected={editing.selected}
            onSelect={editing.select}
            onEdit={editing.edit}
            onUndo={editing.undo}
            errors={editing.fieldErrors}
            saving={editing.saving}
            explainInline
          />
        </div>
      </details>
    </Card>
  );
}
