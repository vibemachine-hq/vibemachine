/**
 * Settings › General (task 548; before: typed cards, task 376): every platform setting in intent groups, Basic by
 * default and Advanced for the rest (`SettingsGroups`), with the account order (states, manage link), the scheduler's
 * effective state and the trusted-networks note. Every change is staged in the page's `ConfigEditing`, so the sticky
 * bar saves them as one versioned patch. `TextKey` stays for the Notifications section.
 */
import { useQuery } from '@tanstack/react-query';
import { WORK_MODES, type Account } from '@vibem/shared';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { SettingsGroups } from './SettingsGroups.js';
import { ParallelismNote } from './WorkCycle.js';
import { FallbackReadiness, fallbackByMode } from './FallbackReadiness.js';
import { MODEL_TABLE_KEYS, ModelTable } from './ModelTable.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { useSchedulerStatus } from '../../ui/scheduler.js';
import { ACCOUNTS_KEYS, moveName, poolOrder, stateTone } from '../AccountsPage.js';
import { Button } from '../controls.js';
import { AccountLabel } from '../../ui/accountColors.js';

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

/** Typed access to one config key: the staged value if any, else the effective one. */
export function configValue(rows: readonly ConfigRow[], editing: ConfigEditing, path: string): unknown {
  const p = editing.pending.get(path);
  if (p?.kind === 'set') return p.value;
  const row = rows.find((r) => r.path === path);
  if (p?.kind === 'reset') return row?.overridden[0]?.value;
  return row?.value;
}

/**
 * A record key with free keys (`tools.pins`, `tools.policy`, `tools.exclude`; VM-1866): records merge per key, so the
 * explain has one row per key (`tools.pins.claude`) and none for the record itself. Assembled from those rows and the
 * staged per-key edits; a key reset at this layer falls back to the layer below or drops out.
 */
export function recordValue(
  rows: readonly ConfigRow[],
  editing: ConfigEditing | null,
  path: string,
): Record<string, unknown> {
  const whole = editing?.pending.get(path);
  if (whole?.kind === 'set') return (whole.value ?? {}) as Record<string, unknown>;
  const prefix = `${path}.`;
  const keys = new Set<string>();
  for (const r of rows) if (r.path.startsWith(prefix)) keys.add(r.path.slice(prefix.length));
  for (const p of editing?.pending.keys() ?? []) if (p.startsWith(prefix)) keys.add(p.slice(prefix.length));
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const leaf = `${prefix}${k}`;
    const v = editing ? configValue(rows, editing, leaf) : rows.find((r) => r.path === leaf)?.value;
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/**
 * Stages a record key as per-key edits (VM-1866): a changed or new key is set, a removed key is reset (the merge patch
 * sends `null`, which removes it from this layer). Staging the whole record would merge into the stored one and
 * never remove a key (Unpin kept the pin).
 */
export function stageRecord(
  rows: readonly ConfigRow[],
  editing: ConfigEditing,
  path: string,
  next: Record<string, unknown>,
): void {
  const cur = recordValue(rows, editing, path);
  if (editing.pending.has(path)) editing.undo(path);
  for (const k of new Set([...Object.keys(cur), ...Object.keys(next)])) {
    const leaf = `${path}.${k}`;
    if (k in next) {
      if (JSON.stringify(next[k]) !== JSON.stringify(cur[k])) stageValue(rows, editing, leaf, next[k]);
    } else if (rows.some((r) => r.path === leaf)) editing.edit(leaf, { kind: 'reset' });
    else editing.undo(leaf);
  }
}

/** Stages `value` for `path`, or drops the staged edit when it equals the stored value again. */
export function stageValue(rows: readonly ConfigRow[], editing: ConfigEditing, path: string, value: unknown) {
  const row = rows.find((r) => r.path === path);
  if (row && JSON.stringify(row.value) === JSON.stringify(value)) editing.undo(path);
  else editing.edit(path, { kind: 'set', value });
}

/**
 * A text field for a nullable string key: empty = null ("off" / host default). Shows a format error inline and
 * stages only valid values.
 */
export function TextKey({
  rows,
  editing,
  path,
  label,
  placeholder,
  pattern,
  error,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  path: string;
  label: string;
  placeholder: string;
  pattern: RegExp | ((v: string) => boolean);
  error: string;
}) {
  const current = configValue(rows, editing, path);
  const [text, setText] = useState<string | null>(null);
  // An explicitly cleared key (stored null or staged) says "off" instead of the default-looking example (task 463).
  const row = rows.find((r) => r.path === path);
  const cleared = current === null && (editing.pending.get(path)?.kind === 'set' || row?.source !== 'default');
  // One style for defaults (task 473): a key at its default shows the default as the placeholder, not as typed text.
  const atDefault = row?.source === 'default' && !editing.pending.has(path);
  const shown = text ?? (typeof current === 'string' && !atDefault ? current : '');
  const valid = (v: string) => v === '' || (typeof pattern === 'function' ? pattern(v) : pattern.test(v));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <input
        aria-label={label}
        value={shown}
        placeholder={cleared ? 'off' : atDefault && typeof current === 'string' ? current : placeholder}
        onChange={(e) => {
          const v = e.target.value.trim();
          setText(e.target.value);
          if (valid(v)) stageValue(rows, editing, path, v === '' ? null : v);
        }}
        onBlur={() => setText(null)}
        className={`${field} max-w-[260px] font-mono ${valid(shown.trim()) ? '' : 'border-red'}`}
      />
      {valid(shown.trim()) ? null : <span className="text-[12px] text-red">{error}</span>}
    </div>
  );
}

export function GeneralSettings({
  rows,
  editing,
  advancedByDefault = false,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  /** Old "All keys" links open the Advanced view. */
  advancedByDefault?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SettingsGroups
        rows={rows}
        editing={editing}
        advancedByDefault={advancedByDefault}
        hints={{ 'cluster.scheduler': <SchedulerHint /> }}
        subgroupNotes={{
          // The work cycle's switch and numbers lead the Cycle subgroup (VM-1724): lanes and the cluster cap with them.
          cycle: <ParallelismNote clusterCap={configValue(rows, editing, 'cluster.max_parallel_runs')} />,
        }}
        extras={{
          // The model table (VM-1676) is the one editor of models.* (its rows are left out below).
          agents: <ModelTable rows={rows} editing={editing} rulesHref="/settings?setting=model_policy.rules" />,
          limits: (
            <>
              {/* A fallback provider that can run on too few nodes (VM-1655). */}
              <FallbackReadiness
                fallback={fallbackByMode(
                  configValue(rows, editing, 'limits.on_limit'),
                  configValue(rows, editing, 'limits.wait.then'),
                  Object.fromEntries(
                    WORK_MODES.map((m) => [m, configValue(rows, editing, `modes.${m}.provider`)] as const),
                  ),
                )}
              />
              <AccountOrder rows={rows} editing={editing} />
            </>
          ),
        }}
        // The Account order card is the one editor of limits.account_order (VM-361).
        replaced={['limits.account_order', ...MODEL_TABLE_KEYS]}
      />
      <Card>
        <CardHeader title="Trusted networks" />
        <p className="px-4 py-3 text-[13px] text-tx2">
          <span className="block max-w-[72ch]">
            Requests from trusted networks sign in automatically, and <span className="font-mono">X-Forwarded-For</span>{' '}
            is honoured only from trusted proxies. Both are set on the master (
            <span className="font-mono">VIBEM_TRUSTED_CIDRS</span>,{' '}
            <span className="font-mono">VIBEM_TRUSTED_PROXIES</span>
            ), not here, so a settings change cannot lock you out.
          </span>
        </p>
      </Card>
      <p className="px-1 text-[12px] text-tx3">
        Every change is versioned — see{' '}
        <Link className="text-blue hover:underline" to="/activity">
          Activity
        </Link>{' '}
        and{' '}
        <Link className="text-blue hover:underline" to="/activity/history">
          History &amp; undo
        </Link>
        .
      </p>
    </div>
  );
}

function AccountOrder({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const q = useQuery({
    queryKey: ACCOUNTS_KEYS.list,
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
  });
  const order = (configValue(rows, editing, 'limits.account_order') as string[] | undefined) ?? [];
  const accounts = poolOrder(q.data ?? [], order);
  const names = accounts.map((a) => a.name);
  // Stored names no account answers to (task VM-120): never shown as real accounts, removable.
  const unknown = q.data ? order.filter((n) => !names.includes(n)) : [];
  return (
    // `data-setting`: search results and "?setting=limits.account_order" jump here (VM-361).
    <div data-setting="limits.account_order" className="min-w-0 rounded-lg">
      <Card>
        <CardHeader
          title="Account order"
          right={
            <Link className="text-[12px] text-blue hover:underline" to="/integrations/ai">
              manage accounts →
            </Link>
          }
        />
        {!q.data ? (
          <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
        ) : accounts.length === 0 ? (
          unknown.length === 0 && (
            <p className="px-4 py-3 text-[13px] text-tx3">
              No accounts yet.{' '}
              <Link className="text-blue hover:underline" to="/integrations/ai">
                Add an account
              </Link>{' '}
              to let runs start.
            </p>
          )
        ) : (
          <ol className="divide-y divide-bd" aria-label="Account order">
            {accounts.map((a, i) => (
              <li key={a.id} className="flex min-w-0 items-center gap-2 px-4 py-1.5">
                <span className="w-5 shrink-0 font-mono text-[12px] text-tx3">{i + 1}</span>
                <AccountLabel name={a.name} color={a.color} className="min-w-[80px] flex-1 text-[13px] font-semibold" />
                <span className="max-md:hidden">
                  <Pill tone="tx3" mono>
                    {`${a.provider} · ${a.kind}`}
                  </Pill>
                </span>
                {a.enabled === false ? <Pill tone="tx3">disabled</Pill> : null}
                <Pill tone={stateTone(a.state)}>{a.state}</Pill>
                <Button
                  label={`Move ${a.name} up`}
                  disabled={i === 0}
                  onClick={() => stageValue(rows, editing, 'limits.account_order', moveName(names, a.name, -1))}
                >
                  <ArrowUp size={14} aria-hidden="true" />
                </Button>
                <Button
                  label={`Move ${a.name} down`}
                  disabled={i === accounts.length - 1}
                  onClick={() => stageValue(rows, editing, 'limits.account_order', moveName(names, a.name, 1))}
                >
                  <ArrowDown size={14} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ol>
        )}
        {unknown.length > 0 && (
          <ul className="divide-y divide-bd border-t border-bd" aria-label="Unknown accounts in the order">
            {unknown.map((n) => (
              <li key={n} className="flex min-w-0 items-center gap-2 px-4 py-1.5">
                <span className="min-w-[80px] flex-1 truncate font-mono text-[13px] text-tx3 line-through" title={n}>
                  {n}
                </span>
                <Pill tone="red">unknown account</Pill>
                <Button
                  label={`Remove ${n} from the order`}
                  title="No account has this name; remove it from the order"
                  onClick={() =>
                    stageValue(
                      rows,
                      editing,
                      'limits.account_order',
                      order.filter((x) => x !== n),
                    )
                  }
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
          <span className="block max-w-[72ch]">
            {order.length === 0 && accounts.length > 0
              ? "No order set: this is the accounts' priority order. Moving one saves it as the order. "
              : ''}
            {configValue(rows, editing, 'limits.account_strategy') === 'order'
              ? 'Runs take the first available account allowed for the project; on a limit the next one is used per the limit policy.'
              : 'Runs take the available account with the most headroom (Account choice); this order breaks ties and ranks accounts without limit reports.'}
          </span>
        </p>
      </Card>
    </div>
  );
}

/** Effective scheduler state under the switch (task 530): takes effect at once, no restart. */
function SchedulerHint() {
  const s = useSchedulerStatus().data;
  if (!s) return <>off = manual starts only</>;
  if (s.enabled) return <>on — the loop starts runs by itself; off = manual starts only</>;
  // The label says what off means; the scheduler's reason would repeat it (VM-732). A lock is news, so it is named.
  return <>{s.locked_by ? `now off — locked by the environment (${s.locked_by})` : 'now off'}</>;
}
