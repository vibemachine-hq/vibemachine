/**
 * Danger switches card (decision 51, tasks 319, 70, 326, VM-264): turn the presets `allow_approvals` /
 * `allow_security_changes` / `allow_all` on (re-entered owner password, auto-revert 1 h / 8 h / 7 days; VM-1928/VM-1929:
 * each is a permission preset, `permissions_presets.<switch>` = its expiry, shown with the switch) or off, in the global
 * layer or a project's; danger mode (`controllers.danger_mode`) in the global one. The state comes from the layer's
 * effective config; the shell's red banner shows active ones.
 * In a project's card a switch that is on only in the global layer is marked "on globally" (task VM-621): its project
 * toggle cannot turn it off (off only removes the project's own override), so it is disabled with the way to turn it
 * off — Settings › Security or the banner.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Button, Dialog, Toggle } from '../pages/controls.js';
import { Card, CardHeader, ErrorLine } from './kit.js';

const SWITCHES = [
  {
    key: 'allow_approvals',
    label: 'Controllers may approve gated actions',
    hint: 'Controllers can answer deploy/publish/delete approvals for you.',
  },
  {
    key: 'allow_security_changes',
    label: 'Controllers may change security settings',
    hint: 'gates, gate hooks, network, run_as, docker_in_run and the package policy.',
  },
  {
    key: 'allow_all',
    label: 'Controllers may do everything',
    hint: 'Every owner-only setting, parallel lanes and the security keys included — never these switches or the host root setup.',
    warn: 'This is the widest switch: a controller could raise parallel lanes, open the network and lift the gates at once.',
  },
  {
    key: 'danger_mode',
    label: 'Danger mode: the Controller acts as you',
    hint: 'The Controller gets your rights on a host (full machine access) for at most 24 hours; for that window it turns on the "do everything" preset for the Controller.',
    warn: 'Danger mode hands the Controller your host: it can change system files, run as root and act as you. Stay in the chat while it is on.',
    globalOnly: true,
  },
] as const satisfies readonly { key: string; label: string; hint: string; warn?: string; globalOnly?: boolean }[];
export type SwitchKey = (typeof SWITCHES)[number]['key'];

const DURATIONS = ['60', '480', 'off'] as const;
// VM-1928: switches are time-boxed permission presets; the longest window is 7 days (sent as null).
const DURATION_LABELS = { '60': '1 hour', '480': '8 hours', off: '7 days' } as const;
/** Danger mode is always timed (task VM-471): default 2 h, at most 24 h. */
const MODE_DURATIONS = ['60', '120', '480', '1440'] as const;
const MODE_DURATION_LABELS = { '60': '1 hour', '120': '2 hours', '480': '8 hours', '1440': '24 hours' } as const;

/** The switches of a layer: danger mode only in the global one. */
export function switchesOf(projectId: string | undefined) {
  return SWITCHES.filter((s) => !projectId || !('globalOnly' in s && s.globalOnly));
}

/** The extra warning of a switch, shown before the general one when it is turned on. */
function warnOf(key: SwitchKey): string {
  const s = SWITCHES.find((x) => x.key === key);
  return s && 'warn' in s ? s.warn : '';
}

/** "on · 52 min left" / "on · 3 h 05 min left" / "on until turned off" — the banner's time format (VM-734). */
export function onLabel(until: string | null, now = Date.now()): string {
  if (!until) return 'on until turned off';
  const min = Math.max(0, Math.round((Date.parse(until) - now) / 60_000));
  return min >= 60
    ? `on · ${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min left`
    : `on · ${min} min left`;
}

/** Whether a switch is on in a config document's effective config (an expired auto-revert counts as off). */
export function switchState(
  doc: ConfigDocument | undefined,
  key: SwitchKey,
  now = Date.now(),
): { on: boolean; until: string | null } {
  return stateIn(doc?.effective, key, now);
}

function stateIn(config: unknown, key: SwitchKey, now: number): { on: boolean; until: string | null } {
  const doc = config as
    { controllers?: Record<string, unknown>; permissions_presets?: Record<string, unknown> } | undefined;
  if (key !== 'danger_mode') {
    // A preset (VM-1929) is on while its marker, the expiry, lies ahead.
    const at = doc?.permissions_presets?.[key];
    const until = typeof at === 'string' ? at : null;
    return { on: until !== null && Date.parse(until) > now, until };
  }
  const c = doc?.controllers ?? {};
  const until = (c.danger_mode_until as string | null | undefined) ?? null;
  const on = c.danger_mode === true && (until === null || Date.parse(until) > now);
  return { on, until };
}

/** The config key a switch is stored under: a preset's marker, or danger mode's switch (VM-1929). */
export function switchKeyOf(key: SwitchKey): string {
  return key === 'danger_mode' ? 'controllers.danger_mode' : `permissions_presets.${key}`;
}

/**
 * A switch's state as a layer's card shows it (task VM-621): `inherited` = on in the effective config but not in this
 * project layer's own overrides (`doc.data`), i.e. on from the global layer. Always false in the global card.
 */
export function layerSwitchState(
  doc: ConfigDocument | undefined,
  key: SwitchKey,
  projectId: string | undefined,
  now = Date.now(),
): { on: boolean; until: string | null; inherited: boolean } {
  const st = switchState(doc, key, now);
  const inherited = !!projectId && st.on && !stateIn(doc?.data, key, now).on;
  return { ...st, inherited };
}

/** The card header's count: the layer's own switches, then the ones on globally ("1 switch on · 1 on globally"). */
export function switchCount(doc: ConfigDocument | undefined, projectId: string | undefined, now = Date.now()): string {
  const states = switchesOf(projectId).map((s) => layerSwitchState(doc, s.key, projectId, now));
  const own = states.filter((st) => st.on && !st.inherited).length;
  const inherited = states.filter((st) => st.inherited).length;
  return [own ? `${own} switch${own === 1 ? '' : 'es'} on` : '', inherited ? `${inherited} on globally` : '']
    .filter(Boolean)
    .join(' · ');
}

/** "on globally · 52 min left" for a switch inherited from the global layer. */
function timeLabel(st: { until: string | null; inherited: boolean }): string {
  const label = onLabel(st.until);
  return st.inherited ? label.replace(/^on/, 'on globally') : label;
}

export function DangerSwitches({ doc, projectId }: { doc: ConfigDocument | undefined; projectId?: string }) {
  const qc = useQueryClient();
  const [turningOn, setTurningOn] = useState<SwitchKey | null>(null);
  const [dur, setDur] = useState<(typeof DURATIONS)[number]>('60');
  const danger = useQuery({ queryKey: ['config', 'danger'], queryFn: () => api.ops.getDangerSwitches() });
  const toggle = useMutation({
    mutationFn: (b: {
      switch: SwitchKey;
      on: boolean;
      password?: string;
      revert_after_minutes?: number | null;
      node?: string;
    }) => api.ops.setDangerSwitch({ body: { ...b, ...(projectId ? { project: projectId } : {}) } }),
    onSuccess: (state) => {
      qc.setQueryData(['config', 'danger'], state);
      setTurningOn(null);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  return (
    <Card className="border-red bg-[color-mix(in_srgb,var(--red)_7%,var(--s1))]">
      <CardHeader
        title={projectId ? 'Danger zone (this project)' : 'Danger zone (all projects)'}
        right={(() => {
          const count = switchCount(doc, projectId);
          return count ? <span className="text-red">{count}</span> : undefined;
        })()}
      />
      <p className="max-w-[calc(72ch+2rem)] px-4 pt-3 text-[13px] font-semibold text-red">
        {danger.data?.warning ?? ''}
      </p>
      <ul className="divide-y divide-bd">
        {switchesOf(projectId).map((s) => {
          const st = layerSwitchState(doc, s.key, projectId);
          return (
            <li key={s.key} className="flex items-center gap-3 px-4 py-3">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[13px] font-semibold">{s.label}</span>
                <span className="font-mono text-[11px] [overflow-wrap:anywhere] text-tx3">
                  {s.key === 'danger_mode' ? switchKeyOf(s.key) : `preset · ${switchKeyOf(s.key)}`}
                </span>
                <span className="max-w-[72ch] text-[12px] text-tx3">{s.hint}</span>
                {st.on && st.until ? (
                  <span data-testid="danger-until" className="text-[12px] text-tx2">
                    {s.key === 'danger_mode' ? 'Ends' : 'Its permissions expire'} {new Date(st.until).toLocaleString()}
                  </span>
                ) : null}
                {st.inherited ? (
                  <span data-testid="danger-inherited" className="text-[12px] text-tx2">
                    On for all projects — turn it off in{' '}
                    <Link to="/settings?section=security" className="text-blue hover:underline">
                      Settings › Security
                    </Link>{' '}
                    or with the banner's Turn off.
                  </span>
                ) : null}
                {/* Phones: the remaining time on a line of its own, never over the key (task VM-407). */}
                {st.on ? (
                  <span
                    data-testid="danger-time"
                    className="font-mono text-[12px] text-red md:hidden"
                    title={st.until ? new Date(st.until).toLocaleString() : undefined}
                  >
                    {timeLabel(st)}
                  </span>
                ) : null}
              </span>
              {st.on ? (
                <span
                  data-testid="danger-time"
                  className="shrink-0 font-mono text-[12px] text-red max-md:hidden"
                  title={st.until ? new Date(st.until).toLocaleString() : undefined}
                >
                  {timeLabel(st)}
                </span>
              ) : null}
              {/* Off → on asks for the password (dialog); on → off is immediate. */}
              <Toggle
                danger
                on={st.on}
                label={s.label}
                disabled={toggle.isPending || st.inherited}
                onChange={(on) => (on ? setTurningOn(s.key) : toggle.mutate({ switch: s.key, on: false }))}
              />
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-bd px-4 py-3">
        <label className="flex items-center gap-2 text-[12px] text-tx3">
          Turn off after
          <select
            aria-label="Turn off after"
            value={dur}
            onChange={(e) => setDur(e.target.value as (typeof DURATIONS)[number])}
            className="h-8 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
          >
            {DURATIONS.map((d) => (
              <option key={d} value={d}>
                {DURATION_LABELS[d]}
              </option>
            ))}
          </select>
        </label>
        {/* Below the select on phones, not squeezed into a narrow column beside it (VM-734). */}
        <span className="max-w-[72ch] min-w-0 flex-1 basis-60 text-[12px] text-tx3 max-md:basis-full">
          Turning a switch on asks for your password · every change is audited · a red banner shows on every page while
          one is on.
        </span>
      </div>
      {toggle.error && !turningOn ? (
        <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(toggle.error)}</ErrorLine>
      ) : null}
      {turningOn ? (
        <TurnOnDialog
          label={SWITCHES.find((s) => s.key === turningOn)!.label}
          mode={turningOn === 'danger_mode'}
          duration={DURATION_LABELS[dur]}
          warning={[warnOf(turningOn), danger.data?.warning ?? ''].filter(Boolean).join(' ')}
          pending={toggle.isPending}
          error={toggle.error ? errorMessage(toggle.error) : null}
          onClose={() => {
            toggle.reset();
            setTurningOn(null);
          }}
          onConfirm={(password, mode) =>
            toggle.mutate({
              switch: turningOn,
              on: true,
              password,
              revert_after_minutes: mode ? mode.minutes : dur === 'off' ? null : Number(dur),
              ...(mode?.node ? { node: mode.node } : {}),
            })
          }
        />
      ) : null}
    </Card>
  );
}

function TurnOnDialog({
  label,
  mode = false,
  duration,
  warning,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  label: string;
  /** Danger mode (task VM-471): its own duration (≤ 24 h) and the host node. */
  mode?: boolean;
  /** The "Turn off after" choice of the card. */
  duration: string;
  warning: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (password: string, mode?: { minutes: number; node: string | null }) => void;
}) {
  const [password, setPassword] = useState('');
  const [modeDur, setModeDur] = useState<(typeof MODE_DURATIONS)[number]>('120');
  const [node, setNode] = useState('');
  const nodes = useQuery({
    queryKey: ['nodes', 'danger-mode'],
    enabled: mode,
    queryFn: async () =>
      (await api.ops.listNodes({ query: { limit: 200 } as never })).items as { id: string; name: string }[],
  });
  const confirm = () => onConfirm(password, mode ? { minutes: Number(modeDur), node: node || null } : undefined);
  return (
    <Dialog
      title={`Turn on: ${label}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={!password || pending} onClick={confirm}>
            Turn on
          </Button>
        </>
      }
    >
      {/* A form so the password field has one (Chrome warns otherwise) and Enter confirms (task 342). */}
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (password && !pending) confirm();
        }}
      >
        <p className="text-red">{warning}</p>
        {mode ? (
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx3">Turns off after</span>
              <select
                aria-label="Danger mode duration"
                value={modeDur}
                onChange={(e) => setModeDur(e.target.value as (typeof MODE_DURATIONS)[number])}
                className="h-9 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
              >
                {MODE_DURATIONS.map((d) => (
                  <option key={d} value={d}>
                    {MODE_DURATION_LABELS[d]}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-[12px] text-tx3">Host</span>
              <select
                aria-label="Danger mode host"
                value={node}
                onChange={(e) => setNode(e.target.value)}
                className="h-9 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
              >
                <option value="">The master&apos;s host</option>
                {(nodes.data ?? []).map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : (
          <p className="text-[12px] text-tx2">
            {duration === DURATION_LABELS.off
              ? 'Stays on until you turn it off (change "Turn off after" on the card).'
              : `Turns off automatically after ${duration} (change "Turn off after" on the card).`}
          </p>
        )}
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Owner password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-9 w-full rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx max-md:h-11"
          />
        </label>
        {error ? <ErrorLine>{error}</ErrorLine> : null}
      </form>
    </Dialog>
  );
}
