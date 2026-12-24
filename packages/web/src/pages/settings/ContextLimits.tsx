/**
 * The context limits as one table (VM-2780): a row per kind of session, the columns Warning and Critical, the unit once
 * in the head. A cell takes tokens (`300,000`, `300k`) or a share of the window (`40%`); an empty Critical means none.
 * It is the one editor of `context_limits.*`; `data-setting` on a cell keeps `?setting=` links working.
 */
import { validateSetting } from '@vibem/shared';
import { FieldChangeLine } from '../../ui/ConfigChanges.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { configIssueText, type ConfigRow } from '../../ui/config.js';
import { ErrorLine, Pill } from '../../ui/kit.js';
import { ContextBox } from '../../ui/SettingField.js';
import { configValue, stageValue } from './GeneralSettings.js';

export const CONTEXT_ROWS = [
  { kind: 'dev', label: 'Dev runs' },
  { kind: 'test', label: 'Test runs' },
  { kind: 'merge', label: 'Merge runs' },
  { kind: 'controller', label: 'Project controllers' },
  { kind: 'chat', label: 'Chats' },
  { kind: 'global_controller', label: 'Controller' },
] as const;

const COLUMNS = [
  { field: 'warn', label: 'Warning' },
  { field: 'critical', label: 'Critical' },
] as const;

export function ContextLimitsTable({
  rows,
  editing,
  layer,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
}) {
  return (
    <div className="px-4 pt-1 pb-3">
      <p className="mb-2 max-w-[72ch] text-[12px] text-tx3">
        Past the warning a run finishes its step, hands over and ends; a controller starts again from a summary once it
        is idle. Past critical that happens at once. An empty Critical means none.
      </p>
      <table className="w-full max-w-[560px] text-[13px]" aria-label="Context limits">
        <thead>
          <tr className="text-start text-[12px] text-tx3">
            <th scope="col" className="py-1 text-start font-medium">
              Tokens, or % of the window
            </th>
            {COLUMNS.map((c) => (
              <th key={c.field} scope="col" className="w-[7.5rem] py-1 ps-2 text-start font-medium max-md:w-24">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {/* A project's page has no rows for the Controller, which only the whole master has (VM-2840). */}
          {CONTEXT_ROWS.filter(({ kind }) => rows.some((r) => r.path.startsWith(`context_limits.${kind}.`))).map(
            ({ kind, label }) => {
              const paths = COLUMNS.map((c) => `context_limits.${kind}.${c.field}`);
              const mine = paths.map((p) => rows.find((r) => r.path === p));
              const staged = paths.some((p) => editing.pending.has(p));
              const here = mine.some((r) => r?.source === layer);
              const inherited = layer === 'project' && mine.some((r) => r?.source === 'global');
              const env = mine.find((r) => r?.env_override)?.env_override;
              const errors = paths.flatMap((p) => {
                const e = editing.pending.get(p);
                return (e?.kind === 'set' ? e.invalid : undefined) ?? editing.fieldErrors.get(p) ?? [];
              });
              return (
                <tr key={kind} data-row={kind} className="border-t border-bd align-top">
                  <th scope="row" className="py-1.5 pe-2 text-start font-normal text-tx">
                    <span className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 max-md:min-h-11">
                      {label}
                      {env ? <Pill tone="yellow">{`set by ${env.name}`}</Pill> : null}
                      {here && !staged ? (
                        <Pill tone={layer === 'project' ? 'blue' : 'gray'}>
                          {layer === 'project' ? 'overridden here' : 'set here'}
                        </Pill>
                      ) : inherited && !staged ? (
                        <span className="text-[12px] text-tx3">from global</span>
                      ) : null}
                      {staged || here ? (
                        <button
                          type="button"
                          disabled={editing.saving}
                          aria-label={`${staged ? 'Undo' : 'Reset'} ${label}`}
                          title={staged ? undefined : layer === 'project' ? 'Reset to inherited' : 'Reset to default'}
                          className="text-[12px] text-blue hover:underline max-md:min-h-11"
                          onClick={() => {
                            paths.forEach((p, i) => {
                              if (staged) editing.undo(p);
                              else if (mine[i]?.source === layer) editing.edit(p, { kind: 'reset' });
                            });
                          }}
                        >
                          {staged ? 'Undo' : 'Reset'}
                        </button>
                      ) : null}
                    </span>
                    {paths.map((p) => (
                      <FieldChangeLine key={p} path={p} />
                    ))}
                    {errors.map((e) => (
                      <ErrorLine key={e} className="text-[12px]">
                        {e}
                      </ErrorLine>
                    ))}
                  </th>
                  {COLUMNS.map((c, i) => {
                    const path = paths[i]!;
                    return (
                      <td key={c.field} data-setting={path} className="py-1.5 ps-2">
                        <ContextBox
                          value={configValue(rows, editing, path)}
                          label={`${c.label} (${label})`}
                          nullable={c.field === 'critical'}
                          disabled={editing.saving || !!mine[i]?.env_override}
                          onChange={(v) => {
                            const err = validateSetting(path, v);
                            if (err) editing.edit(path, { kind: 'set', value: v, invalid: configIssueText(path, err) });
                            else stageValue(rows, editing, path, v);
                          }}
                        />
                      </td>
                    );
                  })}
                </tr>
              );
            },
          )}
        </tbody>
      </table>
    </div>
  );
}
