/**
 * The runaway limits under the guard level (task VM-2824): one block per limit with the default of every kind of
 * session, the exceptions of this layer and the platform with their number, and "+ exception" for the other kinds. It is
 * the one editor of these keys; `data-setting` on each default or exception keeps `?setting=` links working.
 */
import { validateSetting } from '@vibem/shared';
import { useMe } from '../../auth/AuthGate.js';
import { FieldChangeLine } from '../../ui/ConfigChanges.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { configIssueText, type ConfigRow } from '../../ui/config.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { resolveSetting, SettingInput } from '../../ui/SettingField.js';
import { useKitMode } from '../../ui/simple.js';
import { Button } from '../controls.js';
import { configValue } from './GeneralSettings.js';
import {
  guardLimitRows,
  limitText,
  removeException,
  undoException,
  type GuardCell,
  type GuardLimitRow,
} from './guardLimitsModel.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

interface GuardLimitsProps {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
}

export function GuardLimits(props: GuardLimitsProps) {
  const me = useMe().data;
  return <GuardLimitsView {...props} refused={me && me.scope !== 'owner' ? NOT_ALLOWED : null} />;
}

export function GuardLimitsView({
  rows,
  editing,
  layer,
  refused = null,
}: GuardLimitsProps & { refused?: string | null }) {
  const limits = guardLimitRows(rows, editing, layer, configValue(rows, editing, 'guards.level'), useKitMode());
  const off = refused !== null || editing.saving;
  if (limits.length === 0) return null;
  return (
    <div className="min-w-0 border-t border-bd px-4 py-2.5" data-testid="guard-limits">
      <h3 className="text-[13px] text-tx">Limits per kind of session</h3>
      <p className="mt-0.5 max-w-[72ch] text-[12px] text-tx3">
        The most one session may do. The defaults follow the guard level; an exception replaces one of them.
      </p>
      {refused ? <p className="mt-1 text-[12px] text-tx3">{refused}</p> : null}
      <ul aria-label="Guard limits" className="mt-2 divide-y divide-bd rounded-md border border-bd">
        {limits.map((limit) => (
          <li
            key={limit.key}
            data-limit={limit.key}
            data-setting={`guards.run.default.${limit.key}`}
            className="flex min-w-0 flex-col gap-2 px-3 py-2.5"
          >
            <Limit limit={limit} editing={editing} layer={layer} off={off} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Limit({
  limit,
  editing,
  layer,
  off,
}: {
  limit: GuardLimitRow;
  editing: ConfigEditing;
  layer: 'global' | 'project';
  off: boolean;
}) {
  // An exception staged for removal stays listed with Undo until the save.
  const listed = limit.cells.filter((c) => c.exception || c.staged);
  const free = limit.cells.filter((c) => c.exception !== 'here' && !c.staged && !c.row.env_override);
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h4 className="text-[13px] font-semibold text-tx">{limit.label}</h4>
          {limit.hint ? <p className="max-w-[72ch] text-[12px] text-tx3">{limit.hint}</p> : null}
          <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx3">
            <span>Default:</span>
            {limit.cells.map((c) => (
              <span
                key={c.id}
                className="whitespace-nowrap"
                {...(listed.includes(c) ? {} : { 'data-setting': c.path })}
              >
                {`${c.label} `}
                <span className="font-mono text-tx2">{limitText(c.fallback)}</span>
              </span>
            ))}
          </p>
        </div>
        {free.length ? (
          <select
            aria-label={`Add an exception: ${limit.label}`}
            className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] text-blue disabled:opacity-60 max-md:h-11"
            value=""
            disabled={off}
            onChange={(e) => {
              const cell = free.find((c) => c.id === e.target.value);
              if (cell) editing.edit(cell.path, { kind: 'set', value: cell.start });
            }}
          >
            <option value="">+ exception for…</option>
            {free.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {listed.map((c) => (
        <Exception key={c.id} cell={c} limit={limit} editing={editing} layer={layer} off={off} />
      ))}
    </>
  );
}

function Exception({
  cell,
  limit,
  editing,
  layer,
  off,
}: {
  cell: GuardCell;
  limit: GuardLimitRow;
  editing: ConfigEditing;
  layer: 'global' | 'project';
  off: boolean;
}) {
  const { path, label, value, fallback, staged, exception, row } = cell;
  const edit = editing.pending.get(path);
  const error = (edit?.kind === 'set' ? edit.invalid : undefined) ?? editing.fieldErrors.get(path);
  const what = `${limit.label}, ${label}`;
  return (
    <div data-setting={path} data-exception={exception ?? 'removed'} className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="w-40 shrink-0 text-[13px] text-tx">{label}</span>
        {exception === 'here' ? (
          <SettingInput
            path={path}
            meta={{ ...resolveSetting(path, value), label: what }}
            value={value}
            disabled={off || !!row.env_override}
            onChange={(v) => {
              const issue = validateSetting(path, v);
              editing.edit(path, {
                kind: 'set',
                value: v,
                ...(issue ? { invalid: configIssueText(path, issue) } : {}),
              });
            }}
          />
        ) : (
          <span className="font-mono text-[13px] text-tx">{limitText(value)}</span>
        )}
        {row.env_override ? <Pill tone="yellow">{`set by ${row.env_override.name}`}</Pill> : null}
        {staged === 'set' ? <Pill tone="yellow">not saved yet</Pill> : null}
        {staged === 'removed' ? <Pill tone="yellow">exception removed when you save</Pill> : null}
        {exception === 'below' && !staged ? <span className="text-[12px] text-tx3">from the platform</span> : null}
        {exception === 'here' ? (
          <span className="text-[12px] text-tx3">{`instead of ${limitText(fallback)}`}</span>
        ) : null}
        {staged ? (
          <Button label={`Undo ${what}`} disabled={off} onClick={() => undoException(editing, limit, cell)}>
            Undo
          </Button>
        ) : null}
        {exception === 'here' && row.source === layer ? (
          <Button
            label={`Remove the exception: ${what}`}
            disabled={off}
            onClick={() => removeException(editing, limit, cell, layer)}
          >
            Remove
          </Button>
        ) : null}
      </div>
      <FieldChangeLine path={path} />
      {error ? <ErrorLine className="text-[12px]">{error}</ErrorLine> : null}
    </div>
  );
}
