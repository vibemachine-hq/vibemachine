/**
 * The model table (VM-1676, owner plan 2026-12-13; config VM-1675): per session mode and provider the model and effort
 * its runs use, edited as one table in Settings › General (global and project). Rows = dev (with the dev task types
 * research and design under it, VM-1957: their cells show where the value comes from), test, merge, controller,
 * chat; columns = Claude and Codex, each cell a model picker and an effort picker. No column is marked as in use: a
 * run's provider is the provider of the account it gets (VM-1906), not a setting of the row. On a phone every mode is a
 * card with its two provider cells. On the project layer a cell the
 * project sets shows "overridden here" with Reset; a cell set in the global layer says so on the global page.
 */
import { PROVIDERS, providerName, type Provider } from '@vibem/shared';
import { Link } from 'react-router';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { resolveSetting, SettingInput } from '../../ui/SettingField.js';
import { ExpertOnly, OnDemand, plainTerm, useKitMode } from '../../ui/simple.js';
import { configValue, stageValue } from './GeneralSettings.js';

/**
 * The rows of the table: the session modes, and under dev the dev task types with a row of their own (VM-1957: a dev
 * run of a research or design task takes that row).
 */
export const MODEL_TABLE_ROWS = [
  { row: 'dev', label: 'Dev runs' },
  { row: 'research', label: 'Research tasks', taskType: true },
  { row: 'design', label: 'Design tasks', taskType: true },
  { row: 'test', label: 'Test runs' },
  { row: 'merge', label: 'Merge runs' },
  { row: 'controller', label: 'Controller' },
  { row: 'chat', label: 'Chats' },
] as const;

const FIELDS = ['model', 'effort'] as const;

/** The rows simple mode always shows (VM-2206): what builds, what checks and the controller; the rest on demand. */
export const MODEL_TABLE_PLAIN_ROWS: readonly string[] = ['dev', 'test', 'controller'];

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

/** The layer a cell's value comes from (VM-1957): the last of its fields' sources; a staged edit counts as this layer. */
export function cellSource(
  rows: readonly ConfigRow[],
  editing: ConfigEditing,
  layer: 'global' | 'project',
  row: string,
  provider: Provider,
): 'default' | 'global' | 'project' {
  const order = ['default', 'global', 'project'] as const;
  let best = 0;
  for (const f of FIELDS) {
    const path = `models.${row}.${provider}.${f}`;
    const p = editing.pending.get(path);
    const r = rows.find((x) => x.path === path);
    let source: string = r?.source ?? 'default';
    if (p?.kind === 'set') source = layer;
    else if (p?.kind === 'reset' && source === layer) source = r?.overridden.at(-1)?.source ?? 'default';
    best = Math.max(best, order.indexOf(source as (typeof order)[number]));
  }
  return order[best]!;
}

const SOURCE_LABEL = { default: 'built-in', global: 'global', project: 'project' } as const;

function Cell({
  rows,
  editing,
  layer,
  row,
  provider,
  showSource = false,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  row: string;
  provider: Provider;
  /** Show where the value comes from (the dev task type rows, VM-1957). */
  showSource?: boolean;
}) {
  const here = cellSetHere(rows, editing, layer, row, provider);
  const source = showSource ? cellSource(rows, editing, layer, row, provider) : null;
  const ctx = { valueOf: (path: string) => configValue(rows, editing, path) };
  return (
    <div
      data-cell={`${row}.${provider}`}
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-bd px-2.5 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
        {/* The provider label only where there is no column header (phone cards). */}
        <span className="font-medium text-tx md:hidden">{providerName(provider)}</span>
        {here ? (
          <Pill tone={layer === 'project' ? 'blue' : 'gray'}>
            {layer === 'project' ? 'overridden here' : 'set here'}
          </Pill>
        ) : source ? (
          <span data-source={source} className="text-tx3">
            {`from ${SOURCE_LABEL[source]}`}
          </span>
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

/** How many model rules name a task type in `when.types` (VM-1957: only they change the model of its row). */
function rulesNaming(rules: unknown, type: string): number {
  if (!Array.isArray(rules)) return 0;
  return rules.filter((r: unknown) => {
    const types = (r as { when?: { types?: unknown } } | null)?.when?.types;
    return Array.isArray(types) && types.includes(type);
  }).length;
}

export function ModelTable({
  rows,
  editing,
  layer = 'global',
  rulesHref,
  embedded = false,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer?: 'global' | 'project';
  /** Where the model rules (the exceptions of single runs) are edited. */
  rulesHref: string;
  /** Inside the How agents work card (Advanced, VM-2780), whose subgroup has the title: no card of its own. */
  embedded?: boolean;
}) {
  const rules = configValue(rows, editing, 'model_policy.rules');
  const ruleCount = Array.isArray(rules) ? rules.length : 0;
  const plain = useKitMode() === 'simple';
  const item = (r: (typeof MODEL_TABLE_ROWS)[number]) => {
    const { row, label } = r;
    const taskType = 'taskType' in r;
    const typeRules = taskType && !plain ? rulesNaming(rules, row) : 0;
    return (
      <li
        key={row}
        data-row={row}
        className="grid min-w-0 gap-2 md:grid-cols-[minmax(110px,160px)_minmax(0,1fr)_minmax(0,1fr)] max-md:rounded-md max-md:border max-md:border-bd max-md:p-2"
      >
        {taskType ? (
          <span className="flex min-w-0 flex-col pt-2 md:pl-3 max-md:pt-0">
            <span className="text-[13px] font-medium text-tx">{label}</span>
            <span className="text-[12px] text-tx3">
              dev task type
              {typeRules
                ? ` · ${typeRules} model rule${typeRules === 1 ? '' : 's'} for ${row} tasks can change it`
                : ''}
            </span>
          </span>
        ) : (
          <span className="min-w-0 pt-2 text-[13px] font-medium text-tx max-md:pt-0">{label}</span>
        )}
        {PROVIDERS.map((p) => (
          <Cell
            key={p}
            rows={rows}
            editing={editing}
            layer={layer}
            row={row}
            provider={p}
            showSource={taskType && !plain}
          />
        ))}
      </li>
    );
  };
  // Simple mode (VM-2206): dev, test and controller; the other kinds behind a fold that opens by itself when one of
  // them is set at this layer.
  const more = MODEL_TABLE_ROWS.filter((r) => !MODEL_TABLE_PLAIN_ROWS.includes(r.row));
  const moreSetHere = more.some((r) => PROVIDERS.some((p) => cellSetHere(rows, editing, layer, r.row, p)));
  const description = (
    <p className="max-w-[72ch] text-[13px] text-tx2">
      The model and effort each kind of session uses, per provider. A session uses the column of the provider of its
      account: the first usable account by priority decides; when a usage limit switches it to the other provider, that
      provider&apos;s cell applies. Dev runs of research and design tasks use their own rows.
    </p>
  );
  const body = (
    <div data-testid="model-table" className="flex min-w-0 flex-col gap-2 px-4 py-3">
      {plain ? <OnDemand label="How the columns work">{description}</OnDemand> : description}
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
      {plain ? (
        <>
          <ul aria-label="Models per mode" className="flex min-w-0 flex-col gap-2">
            {MODEL_TABLE_ROWS.filter((r) => MODEL_TABLE_PLAIN_ROWS.includes(r.row)).map(item)}
          </ul>
          <OnDemand label="More kinds of work" open={moreSetHere}>
            <ul aria-label="More kinds of work" className="flex min-w-0 flex-col gap-2">
              {more.map(item)}
            </ul>
          </OnDemand>
        </>
      ) : (
        <ul aria-label="Models per mode" className="flex min-w-0 flex-col gap-2">
          {MODEL_TABLE_ROWS.map(item)}
        </ul>
      )}
      <ExpertOnly>
        <p className="text-[12px] text-tx3">
          {ruleCount
            ? `${ruleCount} model rule${ruleCount === 1 ? '' : 's'} adjust single runs (by task type, label, size or attempts; on the research and design rows only rules naming the type change the model); a task's model override wins over them. `
            : "No model rules: every run uses its cell; a task's model override still wins. "}
          <Link to={rulesHref} className="text-ac hover:underline">
            Model rules
          </Link>
        </p>
      </ExpertOnly>
    </div>
  );
  if (embedded) return body;
  return (
    <Card>
      <CardHeader
        title={`Models and ${plainTerm('effort', plain ? 'simple' : 'expert')}`}
        right={plain ? undefined : <span className="font-mono max-md:hidden">models</span>}
      />
      {body}
    </Card>
  );
}
