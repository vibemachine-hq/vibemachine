/**
 * Settings › Security (task 370, mockup `Security.dc.html`): change the owner password (current + new + confirm, a
 * strength hint; other sessions are signed out), the owner's active browser sessions (device, IP, last activity,
 * expiry; sign out one or all others) and the Danger zone switches.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PASSWORD_MIN_LENGTH, type AuthPasswordChanged, type AuthSession, type ConfigDocument } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { DangerSwitches } from '../../ui/DangerSwitches.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { latestError } from '../../lib/latestError.js';

export const AUTH_SESSIONS_KEY = ['auth', 'sessions'] as const;

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

/** A rough strength hint (length and character classes); the server only enforces the minimum length. */
export function passwordStrength(p: string): { label: string; tone: 'red' | 'yellow' | 'green' } | null {
  if (!p) return null;
  if (p.length < PASSWORD_MIN_LENGTH) return { label: `too short (min ${PASSWORD_MIN_LENGTH})`, tone: 'red' };
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  const score = (p.length >= 12 ? 1 : 0) + (p.length >= 16 ? 1 : 0) + (classes >= 3 ? 1 : 0);
  return score >= 2 ? { label: 'strong', tone: 'green' } : { label: 'fair — longer is better', tone: 'yellow' };
}

/** `Firefox · Linux` from a user agent (best effort; the raw string is the tooltip). */
export function deviceOf(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /curl|node|undici/i.test(ua)
            ? 'Script'
            : null;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iOS/.test(ua)
      ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux|X11/.test(ua)
            ? 'Linux'
            : null;
  const parts = [browser, os].filter(Boolean);
  return parts.length ? parts.join(' · ') : ua.slice(0, 40);
}

export function SecuritySettings({ doc }: { doc: ConfigDocument | undefined }) {
  return (
    <div className="flex flex-col gap-3">
      <ChangePassword />
      <Sessions />
      <DangerSwitches doc={doc} />
    </div>
  );
}

function ChangePassword() {
  const qc = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [done, setDone] = useState<AuthPasswordChanged | null>(null);
  const change = useMutation({
    mutationFn: () =>
      api.ops.authChangePassword({
        body: { current_password: current, new_password: next },
      }) as Promise<AuthPasswordChanged>,
    onSuccess: (r) => {
      setDone(r);
      setCurrent('');
      setNext('');
      setConfirm('');
      void qc.invalidateQueries({ queryKey: AUTH_SESSIONS_KEY });
    },
  });
  const strength = passwordStrength(next);
  const mismatch = confirm.length > 0 && confirm !== next;
  const ready = current.length > 0 && next.length >= PASSWORD_MIN_LENGTH && confirm === next && !change.isPending;
  return (
    <Card>
      <CardHeader title="Change password" />
      <form
        className="flex max-w-[420px] flex-col gap-3 px-4 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          setDone(null);
          if (ready) change.mutate();
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">Current password</span>
          <input
            className={field}
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">New password</span>
          <input
            className={field}
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            aria-describedby="new-password-hint"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-semibold tracking-[.06em] text-tx3 uppercase">Confirm new password</span>
          <input
            className={field}
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            aria-invalid={mismatch || undefined}
          />
        </label>
        <p id="new-password-hint" className="flex flex-wrap items-center gap-2 text-[12px] text-tx3">
          {strength ? <Pill tone={strength.tone}>{strength.label}</Pill> : null}
          {mismatch ? <span className="text-red">The passwords do not match.</span> : null}
          <span>{`At least ${PASSWORD_MIN_LENGTH} characters, 12+ recommended. Other sessions are signed out after the change.`}</span>
        </p>
        {change.error ? <ErrorLine className="text-[12px]">{errorMessage(change.error)}</ErrorLine> : null}
        {done ? (
          <Note tone="green">
            {`Password changed${done.sessions_signed_out ? ` — ${done.sessions_signed_out} other session${done.sessions_signed_out === 1 ? '' : 's'} signed out` : ''}.`}
          </Note>
        ) : null}
        <div>
          <Button kind="primary" type="submit" disabled={!ready}>
            {change.isPending ? 'Changing…' : 'Change password'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** This device first, then the most recently active (VM-732: sessions active "just now" sorted arbitrarily). */
export function sessionOrder<T extends { current?: boolean; last_seen_at: string }>(list: readonly T[]): T[] {
  return [...list].sort(
    (a, b) => Number(b.current === true) - Number(a.current === true) || b.last_seen_at.localeCompare(a.last_seen_at),
  );
}

function Sessions() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: AUTH_SESSIONS_KEY,
    queryFn: async () => ((await api.ops.getAuthSessions({})) as { items: AuthSession[] }).items,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: AUTH_SESSIONS_KEY });
  const one = useMutation({
    mutationFn: (id: string) => api.ops.deleteAuthSession({ params: { id } }),
    onSuccess: refresh,
  });
  const others = useMutation({ mutationFn: () => api.ops.signOutOtherSessions({}), onSuccess: refresh });
  const list = sessionOrder(q.data ?? []);
  const otherCount = list.filter((s) => !s.current).length;
  return (
    <Card>
      <CardHeader
        title="Active sessions"
        right={
          <span className="flex items-center gap-3">
            <span className="text-tx3 max-md:hidden">48 h sliding · max 30 days</span>
            <Button kind="danger" disabled={otherCount === 0 || others.isPending} onClick={() => others.mutate()}>
              Sign out all others
            </Button>
          </span>
        }
      />
      {q.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : !q.data ? (
        <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
      ) : list.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">
          No browser sessions — you are signed in through a trusted network or an API token.
        </p>
      ) : (
        // A table with a header row on desktop (artboard Security, task 386); stacked rows on phones.
        <table className="w-full text-[13px]" aria-label="Sessions">
          <thead className="text-[12px] text-tx3 max-md:hidden">
            <tr className="border-b border-bd">
              <th className="px-4 py-2 font-normal">Device</th>
              <th className="px-2 py-2 font-normal">IP</th>
              <th className="px-2 py-2 font-normal">Last activity</th>
              <th className="px-2 py-2 font-normal">Expires</th>
              <th className="px-4 py-2 font-normal">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-bd">
            {list.map((s) => (
              <tr
                key={s.id}
                className="align-middle max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:px-4 max-md:py-2"
              >
                <td
                  className="max-w-[320px] truncate px-4 py-2 font-semibold max-md:max-w-none max-md:basis-full max-md:p-0"
                  title={s.user_agent ?? ''}
                >
                  {deviceOf(s.user_agent)}
                  {s.current ? (
                    <span className="ml-2 align-middle">
                      <Pill tone="green">this device</Pill>
                    </span>
                  ) : null}
                </td>
                <td className="px-2 py-2 font-mono text-[12px] text-tx2 max-md:p-0">{s.ip ?? '—'}</td>
                <td className="px-2 py-2 text-[12px] text-tx3 max-md:p-0" title={fullTime(s.last_seen_at)}>
                  <span className="md:hidden">active </span>
                  {ago(s.last_seen_at)}
                </td>
                <td className="px-2 py-2 text-[12px] text-tx3 max-md:p-0" title={fullTime(s.expires_at)}>
                  <span className="md:hidden">expires </span>
                  {new Date(s.expires_at).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    hourCycle: 'h23',
                  })}
                </td>
                <td className="px-4 py-2 text-right max-md:ml-auto max-md:p-0">
                  {s.current ? (
                    // Reserves the Sign out button's height: every row is as tall as the others (VM-732).
                    <span aria-hidden="true" className="inline-block h-8 align-middle max-md:h-11" />
                  ) : (
                    <Button
                      label={`Sign out ${deviceOf(s.user_agent)} (${s.ip ?? 'unknown IP'})`}
                      disabled={one.isPending}
                      onClick={() => one.mutate(s.id)}
                    >
                      Sign out
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {latestError(one, others) ? (
        <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(latestError(one, others))}</ErrorLine>
      ) : null}
    </Card>
  );
}
