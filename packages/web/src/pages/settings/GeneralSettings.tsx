/**
 * Settings › General (task 548; before: typed cards, task 376): every platform setting in intent groups, Basic by
 * default and Advanced for the rest (`SettingsGroups`), with the account order (states, manage link), the scheduler's
 * effective state and the trusted-networks note. Every change is staged in the page's `ConfigEditing`, so the sticky
 * bar saves them as one versioned patch. `TextKey` stays for the Notifications section.
 */
import { useQuery } from '@tanstack/react-query';
import type { Account } from '@vibem/shared';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { SettingsGroups } from './SettingsGroups.js';
import { ParallelismNote } from './WorkCycle.js';
import { FallbackReadiness } from './FallbackReadiness.js';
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

/** Stages `value` for `path`, or drops the staged edit when it equals the stored value again. */
export function stageValue(rows: readonly ConfigRow[], editing: ConfigEditing, path: string, value: unknown) {
  const row = rows.find((r) => r.path === path);
  if (row && JSON.stringify(row.value) === JSON.stringify(value)) editing.undo(path);
  else editing.edit(path, { kind: 'set', value });
}

/**
 * A record key with free keys (`tools.pins`, `tools.policy`, `tools.exclude`; VM-1866): records merge key by key, so
 * the explain rows are its entries (`tools.pins.claude`), never the record itself. Assembles the record from those
 * rows and the staged edits of its entries (a reset entry falls back to the layer below, or goes).
 */
export function recordValue(
  rows: readonly ConfigRow[],
  editing: Pick<ConfigEditing, 'pending'>,
  path: string,
): Record<string, unknown> {
  const prefix = `${path}.`;
  const whole = editing.pending.get(path);
  const out: Record<string, unknown> =
    whole?.kind === 'set' && whole.value && typeof whole.value === 'object' ? { ...whole.value } : {};
  if (whole?.kind !== 'set') {
    for (const r of rows) if (r.path.startsWith(prefix)) out[r.path.slice(prefix.length)] = r.value;
  }
  for (const [p, e] of editing.pending) {
    if (!p.startsWith(prefix)) continue;
    const key = p.slice(prefix.length);
    if (e.kind === 'set') out[key] = e.value;
    else {
      const below = rows.find((r) => r.path === p)?.overridden.at(-1);
      if (below) out[key] = below.value;
      else delete out[key];
    }
  }
  return out;
}

/**
 * Stages `next` as the record at `path` entry by entry (VM-1866): a changed or new entry is set, a removed one reset
 * (the patch sends `null`, which removes the key from the layer), an entry back at its stored value unstaged.
 */
export function stageRecord(
  rows: readonly ConfigRow[],
  editing: ConfigEditing,
  path: string,
  next: Record<string, unknown>,
) {
  const prefix = `${path}.`;
  const keys = new Set(Object.keys(next));
  for (const r of rows) if (r.path.startsWith(prefix)) keys.add(r.path.slice(prefix.length));
  for (const p of editing.pending.keys()) if (p.startsWith(prefix)) keys.add(p.slice(prefix.length));
  if (editing.pending.has(path)) editing.undo(path);
  for (const key of keys) {
    const leaf = `${prefix}${key}`;
    const row = rows.find((r) => r.path === leaf);
    if (Object.hasOwn(next, key)) stageValue(rows, editing, leaf, next[key]);
    // A built-in default entry cannot be removed, only overridden.
    else if (row && row.source !== 'default') editing.edit(leaf, { kind: 'reset' });
    else editing.undo(leaf);
  }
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

const FALLBACK_PREFIX = 'limits.fallback.';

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
          parallelism: <ParallelismNote clusterCap={configValue(rows, editing, 'cluster.max_parallel_runs')} />,
        }}
        extras={{
          limits: (
            <>
              {/* A fallback provider that can run on too few nodes (VM-1655). */}
              <FallbackReadiness
                fallback={Object.fromEntries(
                  rows
                    .filter((r) => r.path.startsWith(FALLBACK_PREFIX))
                    .map((r) => [r.path.slice(FALLBACK_PREFIX.length), String(configValue(rows, editing, r.path))]),
                )}
              />
              <AccountOrder rows={rows} editing={editing} />
            </>
          ),
        }}
        // The Account order card is the one editor of limits.account_order (VM-361).
        replaced={['limits.account_order']}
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
