/**
 * Settings › General as typed cards (task 376, mockup GlobalSettings.dc.html): Time (owner timezone, quiet hours,
 * morning digest, pausing inbox countdowns), Inbox & scheduler, Trusted networks (read-only: set on the master) and the
 * account order. Every change is staged in the page's `ConfigEditing`, so the sticky bar saves them as one versioned
 * patch ("Save · N changes"); the raw key table lives under "All keys".
 */
import { useQuery } from '@tanstack/react-query';
import type { Account } from '@vibem/shared';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { ProvenanceBadge } from '../../ui/ConfigEditor.js';
import { showValue, type ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { useSchedulerStatus } from '../../ui/scheduler.js';
import { ACCOUNTS_KEYS, moveName, poolOrder, stateTone } from '../AccountsPage.js';
import { Button, Segmented, Toggle } from '../controls.js';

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

const TIME_RANGE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Label column + control; the key's provenance on the right. */
function Row({
  label,
  hint,
  path,
  rows,
  children,
}: {
  label: string;
  hint?: ReactNode;
  path?: string;
  rows: readonly ConfigRow[];
  children: ReactNode;
}) {
  const row = path ? rows.find((r) => r.path === path) : undefined;
  const source = row?.source;
  const env = row?.env_override;
  return (
    <div className="grid grid-cols-[200px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-1.5">
      <div className="flex min-w-0 flex-col max-md:col-span-1">
        <span className="text-[13px] text-tx">{label}</span>
        {hint ? <span className="text-[12px] text-tx3">{hint}</span> : null}
        {env ? (
          <span className="text-[12px] font-semibold text-yellow">
            {`Overridden by the environment (${env.name}): ${showValue(env.value)}`}
          </span>
        ) : null}
      </div>
      <div className="min-w-0 max-md:col-span-2 max-md:row-start-2">{children}</div>
      <span className="justify-self-end max-md:col-start-2 max-md:row-start-1">
        {source ? <ProvenanceBadge source={source} /> : null}
      </span>
    </div>
  );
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

function validZone(z: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

export function GeneralSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const tz = configValue(rows, editing, 'schedule.timezone');
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader title="Time" right={<span className="text-[12px] text-tx3 max-md:hidden">global</span>} />
        <div className="divide-y divide-bd">
          <Row
            label="Owner timezone"
            hint={tz ? undefined : 'empty = the master host’s zone'}
            path="schedule.timezone"
            rows={rows}
          >
            <div className="flex flex-wrap items-center gap-2">
              <TextKey
                rows={rows}
                editing={editing}
                path="schedule.timezone"
                label="Owner timezone"
                placeholder="e.g. Europe/Lisbon"
                pattern={validZone}
                error="Expected an IANA timezone such as Europe/Lisbon."
              />
              {browserZone && browserZone !== tz ? (
                <Button onClick={() => stageValue(rows, editing, 'schedule.timezone', browserZone)}>
                  {`Use ${browserZone}`}
                </Button>
              ) : null}
            </div>
          </Row>
          <Row label="Quiet hours" hint="no notifications; empty = off" path="schedule.quiet_hours" rows={rows}>
            <TextKey
              rows={rows}
              editing={editing}
              path="schedule.quiet_hours"
              label="Quiet hours"
              placeholder="23:00-08:00"
              pattern={TIME_RANGE}
              error="Expected HH:MM-HH:MM."
            />
          </Row>
          <Row label="Morning digest" hint="summary notification; empty = off" path="notifications.digest" rows={rows}>
            <TextKey
              rows={rows}
              editing={editing}
              path="notifications.digest"
              label="Morning digest"
              placeholder="08:30"
              pattern={HHMM}
              error="Expected HH:MM."
            />
          </Row>
          <Row
            label="Pause inbox auto-resolve countdowns during quiet hours"
            path="inbox.pause_in_quiet_hours"
            rows={rows}
          >
            <Toggle
              label="Pause inbox auto-resolve countdowns during quiet hours"
              on={configValue(rows, editing, 'inbox.pause_in_quiet_hours') === true}
              onChange={(on) => stageValue(rows, editing, 'inbox.pause_in_quiet_hours', on)}
            />
          </Row>
          <Row label="Urgent items bypass quiet hours" path="notifications.urgent_bypass_quiet" rows={rows}>
            <Toggle
              label="Urgent items bypass quiet hours"
              on={configValue(rows, editing, 'notifications.urgent_bypass_quiet') === true}
              onChange={(on) => stageValue(rows, editing, 'notifications.urgent_bypass_quiet', on)}
            />
          </Row>
        </div>
      </Card>
      <Card>
        <CardHeader title="Messages" />
        <div className="divide-y divide-bd">
          <Row
            label="Send messages with"
            hint="in every chat, controller and inbox answer; the other combination inserts a new line"
            path="ui.send_with"
            rows={rows}
          >
            <Segmented
              label="Send messages with"
              options={['enter', 'ctrl_enter'] as const}
              labels={{ enter: 'Enter', ctrl_enter: 'Ctrl+Enter' }}
              value={configValue(rows, editing, 'ui.send_with') as 'enter' | 'ctrl_enter' | undefined}
              onChange={(v) => stageValue(rows, editing, 'ui.send_with', v)}
            />
          </Row>
        </div>
      </Card>
      <Card>
        <CardHeader title="Scheduler" />
        <div className="divide-y divide-bd">
          <Row label="Start runs automatically" hint={<SchedulerHint />} path="cluster.scheduler" rows={rows}>
            <Segmented
              label="Scheduler"
              disabled={!!rows.find((r) => r.path === 'cluster.scheduler')?.env_override}
              options={['on', 'off'] as const}
              value={configValue(rows, editing, 'cluster.scheduler') as 'on' | 'off' | undefined}
              onChange={(v) => stageValue(rows, editing, 'cluster.scheduler', v)}
            />
          </Row>
          <Row label="Parallel runs" hint="across all projects" path="cluster.max_parallel_runs" rows={rows}>
            <NumberKey rows={rows} editing={editing} path="cluster.max_parallel_runs" label="Parallel runs" min={1} />
          </Row>
          <Row
            label="Parallel lanes"
            hint="dev runs at once per project (1 = one stream); a project may set its own"
            path="parallel.max_lanes"
            rows={rows}
          >
            <NumberKey rows={rows} editing={editing} path="parallel.max_lanes" label="Parallel lanes" min={1} max={8} />
          </Row>
        </div>
      </Card>
      <Card>
        <CardHeader title="Trusted networks" />
        <p className="px-4 py-3 text-[13px] text-tx2">
          Requests from trusted networks sign in automatically, and <span className="font-mono">X-Forwarded-For</span>{' '}
          is honoured only from trusted proxies. Both are set on the master (
          <span className="font-mono">VIBEM_TRUSTED_CIDRS</span>,{' '}
          <span className="font-mono">VIBEM_TRUSTED_PROXIES</span>
          ), not here, so a settings change cannot lock you out.
        </p>
      </Card>
      <AccountOrder rows={rows} editing={editing} />
      <p className="px-1 text-[12px] text-tx3">
        Every change is versioned — see{' '}
        <Link className="text-ac hover:underline" to="/activity">
          Activity
        </Link>{' '}
        and{' '}
        <Link className="text-ac hover:underline" to="/history">
          History &amp; undo
        </Link>
        . Every key with its provenance:{' '}
        <Link className="text-ac hover:underline" to="/settings?section=advanced">
          All keys
        </Link>
        .
      </p>
    </div>
  );
}

function NumberKey({
  rows,
  editing,
  path,
  label,
  min,
  max,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  path: string;
  label: string;
  min: number;
  max?: number;
}) {
  const v = configValue(rows, editing, path);
  // One style for defaults (task 473/479): a key at its default shows the default as the placeholder.
  const atDefault = rows.find((r) => r.path === path)?.source === 'default' && !editing.pending.has(path);
  return (
    <input
      aria-label={label}
      type="number"
      min={min}
      max={max}
      value={typeof v === 'number' && !atDefault ? v : ''}
      placeholder={typeof v === 'number' ? String(v) : undefined}
      onChange={(e) => {
        const n = Number(e.target.value);
        if (Number.isInteger(n) && n >= min && (max === undefined || n <= max)) stageValue(rows, editing, path, n);
      }}
      className={`${field} max-w-[120px] font-mono`}
    />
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
  return (
    <Card>
      <CardHeader
        title="Account order"
        right={
          <Link className="text-[12px] text-ac hover:underline" to="/accounts">
            manage accounts →
          </Link>
        }
      />
      {!q.data ? (
        <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
      ) : accounts.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">No accounts yet — add one on the Accounts page.</p>
      ) : (
        <ol className="divide-y divide-bd" aria-label="Account order">
          {accounts.map((a, i) => (
            <li key={a.id} className="flex min-w-0 items-center gap-2 px-4 py-1.5">
              <span className="w-5 shrink-0 font-mono text-[12px] text-tx3">{i + 1}</span>
              <span className="min-w-[80px] flex-1 truncate text-[13px] font-semibold" title={a.name}>
                {a.name}
              </span>
              <span className="max-md:hidden">
                <Pill tone="tx3" mono>
                  {`${a.provider} · ${a.kind}`}
                </Pill>
              </span>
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
      <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
        Runs take the first available account allowed for the project; on a limit the next one is used per the limit
        policy.
      </p>
    </Card>
  );
}

/** Effective scheduler state under the switch (task 530): takes effect at once, no restart. */
function SchedulerHint() {
  const s = useSchedulerStatus().data;
  if (!s) return <>off = manual starts only</>;
  if (s.enabled) return <>on — the loop starts runs by itself; off = manual starts only</>;
  return <>{`now off${s.reason ? ` — ${s.reason}` : ''}`}</>;
}
