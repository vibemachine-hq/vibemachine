/**
 * Danger switches card (decision 51, tasks 319, 70, 326): turn `controllers.allow_approvals` /
 * `allow_security_changes` on (re-entered owner password, auto-revert 1 h / 8 h / until off) or off, in the global
 * layer or a project's. The state comes from the layer's effective config; the shell's red banner shows active ones.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Button, Dialog, Segmented } from '../pages/controls.js';
import { Card, CardHeader } from './kit.js';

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
] as const;
export type SwitchKey = (typeof SWITCHES)[number]['key'];

const DURATIONS = ['60', '480', 'off'] as const;
const DURATION_LABELS = { '60': '1 h', '480': '8 h', off: 'Until turned off' } as const;

/** Whether a switch is on in a config document's effective config (an expired auto-revert counts as off). */
export function switchState(
  doc: ConfigDocument | undefined,
  key: SwitchKey,
  now = Date.now(),
): { on: boolean; until: string | null } {
  const c = (doc?.effective as { controllers?: Record<string, unknown> } | undefined)?.controllers ?? {};
  const until = (c[`${key}_until`] as string | null | undefined) ?? null;
  const on = c[key] === true && (until === null || Date.parse(until) > now);
  return { on, until };
}

export function DangerSwitches({ doc, projectId }: { doc: ConfigDocument | undefined; projectId?: string }) {
  const qc = useQueryClient();
  const [turningOn, setTurningOn] = useState<SwitchKey | null>(null);
  const danger = useQuery({ queryKey: ['config', 'danger'], queryFn: () => api.ops.getDangerSwitches() });
  const toggle = useMutation({
    mutationFn: (b: { switch: SwitchKey; on: boolean; password?: string; revert_after_minutes?: number | null }) =>
      api.ops.setDangerSwitch({ body: { ...b, ...(projectId ? { project: projectId } : {}) } }),
    onSuccess: (state) => {
      qc.setQueryData(['config', 'danger'], state);
      setTurningOn(null);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  return (
    <Card className="border-red bg-[color-mix(in_srgb,var(--red)_4%,var(--s1))]">
      <CardHeader
        title={projectId ? 'Danger zone (this project)' : 'Danger zone (all projects)'}
        right={(() => {
          const on = SWITCHES.filter((s) => switchState(doc, s.key).on).length;
          return on ? <span className="text-red">{`${on} switch${on === 1 ? '' : 'es'} on`}</span> : undefined;
        })()}
      />
      <p className="px-4 pt-3 text-[13px] text-red">{danger.data?.warning ?? ''}</p>
      <ul className="divide-y divide-bd">
        {SWITCHES.map((s) => {
          const st = switchState(doc, s.key);
          return (
            <li key={s.key} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[13px] font-semibold">{s.label}</span>
                <span className="font-mono text-[11px] text-tx3">{`controllers.${s.key}`}</span>
                <span className="text-[12px] text-tx3">{s.hint}</span>
                {st.on ? (
                  <span className="text-[12px] text-red">
                    {st.until ? `On — turns off ${new Date(st.until).toLocaleString()}` : 'On until turned off'}
                  </span>
                ) : null}
              </span>
              {st.on ? (
                <Button
                  kind="danger"
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate({ switch: s.key, on: false })}
                >
                  Turn off
                </Button>
              ) : (
                <Button kind="danger" onClick={() => setTurningOn(s.key)}>
                  Turn on…
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {toggle.error && !turningOn ? (
        <p className="px-4 pb-3 text-[12px] text-red">{errorMessage(toggle.error)}</p>
      ) : null}
      {turningOn ? (
        <TurnOnDialog
          label={SWITCHES.find((s) => s.key === turningOn)!.label}
          warning={danger.data?.warning ?? ''}
          pending={toggle.isPending}
          error={toggle.error ? errorMessage(toggle.error) : null}
          onClose={() => {
            toggle.reset();
            setTurningOn(null);
          }}
          onConfirm={(password, minutes) =>
            toggle.mutate({ switch: turningOn, on: true, password, revert_after_minutes: minutes })
          }
        />
      ) : null}
    </Card>
  );
}

function TurnOnDialog({
  label,
  warning,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  label: string;
  warning: string;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (password: string, minutes: number | null) => void;
}) {
  const [password, setPassword] = useState('');
  const [dur, setDur] = useState<(typeof DURATIONS)[number]>('60');
  return (
    <Dialog
      title={`Turn on: ${label}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind="danger"
            disabled={!password || pending}
            onClick={() => onConfirm(password, dur === 'off' ? null : Number(dur))}
          >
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
          if (password && !pending) onConfirm(password, dur === 'off' ? null : Number(dur));
        }}
      >
        <p className="text-red">{warning}</p>
        <div className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Turn off automatically after</span>
          <Segmented
            label="Duration"
            value={dur}
            options={DURATIONS}
            labels={DURATION_LABELS}
            onChange={(v) => setDur(v)}
          />
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Owner password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-9 w-full rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx max-md:h-11"
          />
        </label>
        {error ? <p className="text-red">{error}</p> : null}
      </form>
    </Dialog>
  );
}
