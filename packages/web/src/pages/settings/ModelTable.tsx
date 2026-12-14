/**
 * The model table (VM-1676, owner plan 2026-12-13; config VM-1675): per session mode and provider the model and effort
 * its runs use, edited as one table in Settings › General (global and project). Rows = dev, test, merge, controller,
 * chat; columns = Claude and Codex, each cell a model picker and an effort picker. The column a row uses now (its
 * provider) is marked. On a phone every mode is a card with its two provider cells. On the project layer a cell the
 * project sets shows "overridden here" with Reset; a cell set in the global layer says so on the global page.
 */
import { PROVIDERS, providerName, type Provider } from '@vibem/shared';
import { Link } from 'react-router';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { resolveSetting, SettingInput } from '../../ui/SettingField.js';
import { configValue, stageValue } from './GeneralSettings.js';

/** The rows of the table: the session modes, with the key holding the provider each uses. */
export const MODEL_TABLE_ROWS = [
  { row: 'dev', label: 'Dev runs', provider: 'modes.dev.provider' },
  { row: 'test', label: 'Test runs', provider: 'modes.test.provider' },
  { row: 'merge', label: 'Merge runs', provider: 'modes.merge.provider' },
  { row: 'controller', label: 'Controller', provider: 'controller.provider' },
  // A chat runs on the dev provider unless the owner picks one when opening it.
  { row: 'chat', label: 'Chats', provider: 'modes.dev.provider' },
] as const;

const FIELDS = ['model', 'effort'] as const;

/** Every key the table edits: their generic rows are left out of the page (one editor per key). */
export const MODEL_TABLE_KEYS: readonly string[] = MODEL_TABLE_ROWS.flatMap(({ row }) =>
  PROVIDERS.flatMap((p) => FIELDS.map((f) => `models.${row}.${p}.${f}`)),
);

/** Where a cell's value comes from on this page: set by this layer (`here`), or not. */
export function cellSetHere(
  rows: readonly ConfigRow[],
  editing: ConfigEditing,
  layer: 'global' | 'project',
  row: string,
  provider: Provider,
): boolean {
  return FIELDS.some((f) => {
    const path = `models.${row}.${provider}.${f}`;
    const p = editing.pending.get(path);
    if (p?.kind === 'set') return true;
    if (p?.kind === 'reset') return false;
    return rows.find((r) => r.path === path)?.source === layer;
  });
}

function Cell({
  rows,
  editing,
  layer,
  row,
  provider,
  active,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  row: string;
  provider: Provider;
  active: boolean;
}) {
  const here = cellSetHere(rows, editing, layer, row, provider);
  const ctx = { valueOf: (path: string) => configValue(rows, editing, path) };
  return (
    <div
      data-cell={`${row}.${provider}`}
      className={`flex min-w-0 flex-col gap-1.5 rounded-md border px-2.5 py-2 ${active ? 'border-ac bg-ac/10' : 'border-bd'}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
        {/* The provider label only where there is no column header (phone cards). */}
        <span className="font-medium text-tx md:hidden">{providerName(provider)}</span>
        {active ? <Pill tone="ac">in use</Pill> : null}
        {here ? (
          <Pill tone={layer === 'project' ? 'blue' : 'gray'}>
            {layer === 'project' ? 'overridden here' : 'set here'}
          </Pill>
        ) : null}
        {here && layer === 'project' ? (
          <button
            type="button"
            className="text-[12px] text-tx2 underline-offset-2 hover:text-tx hover:underline"
            title="Reset to inherited"
            onClick={() => {
              for (const f of FIELDS) {
                const path = `models.${row}.${provider}.${f}`;
                if (rows.find((r) => r.path === path)?.source === 'project') editing.edit(path, { kind: 'reset' });
                else editing.undo(path);
              }
            }}
          >
            Reset
          </button>
        ) : null}
      </div>
      {FIELDS.map((f) => {
        const path = `models.${row}.${provider}.${f}`;
        const value = configValue(rows, editing, path);
        return (
          <div key={f} data-setting={path} className="min-w-0">
            <SettingInput
              path={path}
              meta={resolveSetting(path, value)}
              value={value}
              ctx={ctx}
              onChange={(v) => stageValue(rows, editing, path, v)}
            />
          </div>
        );
      })}
    </div>
  );
}

export function ModelTable({
  rows,
  editing,
  layer = 'global',
  rulesHref,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer?: 'global' | 'project';
  /** Where the model rules (the exceptions of single runs) are edited. */
  rulesHref: string;
}) {
  const rules = configValue(rows, editing, 'model_policy.rules');
  const ruleCount = Array.isArray(rules) ? rules.length : 0;
  return (
    <Card>
      <CardHeader title="Models and effort" right={<span className="font-mono max-md:hidden">models</span>} />
      <div data-testid="model-table" className="flex min-w-0 flex-col gap-2 px-4 py-3">
        <p className="max-w-[72ch] text-[13px] text-tx2">
          The model and effort each kind of session uses, per provider. A session uses the column of its provider; when
          a usage limit switches it to the other provider, that provider&apos;s cell applies.
        </p>
        {/* Column headers: the table on wide screens; a phone shows one card per mode instead. */}
        <div
          aria-hidden
          className="grid grid-cols-[minmax(110px,160px)_minmax(0,1fr)_minmax(0,1fr)] gap-2 text-[12px] font-medium text-tx3 max-md:hidden"
        >
          <span>Mode</span>
          {PROVIDERS.map((p) => (
            <span key={p}>{providerName(p)}</span>
          ))}
        </div>
        <ul aria-label="Models per mode" className="flex min-w-0 flex-col gap-2">
          {MODEL_TABLE_ROWS.map(({ row, label, provider }) => {
            const using = configValue(rows, editing, provider);
            return (
              <li
                key={row}
                data-row={row}
                className="grid min-w-0 gap-2 md:grid-cols-[minmax(110px,160px)_minmax(0,1fr)_minmax(0,1fr)] max-md:rounded-md max-md:border max-md:border-bd max-md:p-2"
              >
                <span className="min-w-0 pt-2 text-[13px] font-medium text-tx max-md:pt-0">{label}</span>
                {PROVIDERS.map((p) => (
                  <Cell
                    key={p}
                    rows={rows}
                    editing={editing}
                    layer={layer}
                    row={row}
                    provider={p}
                    active={using === p}
                  />
                ))}
              </li>
            );
          })}
        </ul>
        <p className="text-[12px] text-tx3">
          {ruleCount
            ? `${ruleCount} model rule${ruleCount === 1 ? '' : 's'} adjust single runs (by task type, label, size or attempts); a task's model override wins over them. `
            : "No model rules: every run uses its cell; a task's model override still wins. "}
          <Link to={rulesHref} className="text-ac hover:underline">
            Model rules
          </Link>
        </p>
      </div>
    </Card>
  );
}
