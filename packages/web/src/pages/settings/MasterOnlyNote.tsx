/**
 * Whole-master settings stored in a project (task VM-2840): a project's page has no row for a key only the whole
 * master's value is read of (`settingScope`), and the API refuses a new one. A value stored before that is listed here
 * with "Remove", which stages its removal into the page's Save bar like every other edit.
 */
import { MASTER_ONLY_REASON, settingMeta, settingScope } from '@vibem/shared';
import { Link } from 'react-router';
import { platformHref } from '../../ui/settingsSearchModel.js';
import { useMe } from '../../auth/AuthGate.js';
import { displayValue, type ConfigRow } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { Card, ErrorLine } from '../../ui/kit.js';
import { plainSetting, useKitMode } from '../../ui/simple.js';
import { Button } from '../controls.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

/** The setting a whole-master path belongs to (`tools.policy.claude` → `tools.policy`); null for a project's key. */
export function masterOnlyKey(path: string): string | null {
  const parts = path.split('.');
  for (let i = 1; i <= parts.length; i++) {
    const key = parts.slice(0, i).join('.');
    if (settingScope(key) === 'master') return key;
  }
  return null;
}

/** The whole-master settings a project stores, each once with its values. */
export function storedMasterOnly(rows: readonly ConfigRow[]): { key: string; values: string[] }[] {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const key = r.source === 'project' ? masterOnlyKey(r.path) : null;
    if (!key) continue;
    const inner = r.path.slice(key.length + 1);
    out.set(key, [...(out.get(key) ?? []), `${inner ? `${inner}: ` : ''}${displayValue(r.path, r.value)}`]);
  }
  return [...out].map(([key, values]) => ({ key, values }));
}

type Editing = Pick<ConfigEditing, 'pending' | 'edit' | 'undo' | 'saving' | 'fieldErrors'>;

export function MasterOnlyNote({ rows, editing }: { rows: readonly ConfigRow[]; editing: Editing }) {
  const me = useMe().data;
  return <MasterOnlyNoteView rows={rows} editing={editing} refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null} />;
}

export function MasterOnlyNoteView({
  rows,
  editing,
  refused = null,
}: {
  rows: readonly ConfigRow[];
  editing: Editing;
  /** Why the reader may not remove a value (the button is disabled, with the reason in sight). */
  refused?: string | null;
}) {
  const mode = useKitMode();
  const stored = storedMasterOnly(rows);
  if (stored.length === 0) return null;
  return (
    <Card>
      <div data-testid="master-only-note">
        <p className="border-b border-bd px-4 py-2.5 text-[13px] text-tx2">
          <span className="font-semibold text-yellow">No effect in this project.</span>{' '}
          {stored.length === 1
            ? 'This setting works only for the whole master. Remove it here and set it in the platform settings.'
            : 'These settings work only for the whole master. Remove them here and set them in the platform settings.'}
        </p>
        <ul aria-label="Settings without effect in this project" className="divide-y divide-bd">
          {stored.map(({ key, values }) => {
            const meta = settingMeta(key);
            const label = meta ? plainSetting(key, meta, mode).label : key;
            const staged = editing.pending.get(key)?.kind === 'reset';
            const error = [...editing.fieldErrors].find(([p]) => p === key || p.startsWith(`${key}.`))?.[1];
            return (
              <li
                key={key}
                data-setting={key}
                className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5"
              >
                <div className="flex min-w-0 flex-1 basis-48 flex-col">
                  <span className="text-[13px] text-tx">{label}</span>
                  <span className="font-mono text-[11px] [overflow-wrap:anywhere] text-tx3">
                    {`${key} = ${values.join(', ')}`}
                  </span>
                  <Link
                    to={platformHref({ kind: 'setting', id: key })}
                    className="w-fit text-[12px] text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
                  >
                    Platform setting
                  </Link>
                </div>
                {staged ? (
                  <>
                    <span className="text-[12px] text-tx3">Removed when you save</span>
                    <Button onClick={() => editing.undo(key)} disabled={editing.saving} label={`Keep ${label}`}>
                      Undo
                    </Button>
                  </>
                ) : (
                  <Button
                    onClick={() => editing.edit(key, { kind: 'reset' })}
                    disabled={editing.saving || refused !== null}
                    title={refused ?? undefined}
                    label={`Remove ${label}`}
                  >
                    Remove
                  </Button>
                )}
                {error ? <ErrorLine className="w-full text-[12px]">{error}</ErrorLine> : null}
              </li>
            );
          })}
        </ul>
        {refused ? <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">{refused}</p> : null}
      </div>
    </Card>
  );
}

/** A link to a whole-master key on a project page (an old bookmark, History): where it is set instead. */
export function MasterOnlyTarget({ path }: { path: string }) {
  const mode = useKitMode();
  const meta = settingMeta(path);
  return (
    <p
      role="status"
      data-setting={path}
      className="rounded-lg border border-dashed border-bd bg-s1 px-4 py-2.5 text-[13px] text-tx2"
    >
      {`${meta ? plainSetting(path, meta, mode).label : path} ${MASTER_ONLY_REASON.split(';')[0]}. `}
      <Link
        className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
        to={platformHref({ kind: 'setting', id: path })}
      >
        Open it in the platform settings
      </Link>
    </p>
  );
}
