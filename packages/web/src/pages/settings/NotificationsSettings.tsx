/**
 * Settings › Notifications (task 86, DESIGN `Notifications`; one table since VM-1734): rows = events, columns = the
 * connected channels, a checkbox per cell (`notifications.routes.<event>`) and the owner-only "approve from here" flag
 * per answering column (`notifications.approvals.<channel>`), staged into the global config like the other settings.
 * Integrations › Notifications holds web push devices and the channels' own settings; quiet hours and the digest live
 * in General's Schedule block (VM-1736; task 87 applies them).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ANSWERING_CHANNELS,
  NOTIFY_EVENTS,
  type Integration,
  type NotifyEvent,
  type PushSendResult,
  type PushSubscription,
} from '@vibem/shared';
import { BellRing, Send, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, ConfirmDialog } from '../controls.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { configValue, stageValue, TextKey } from './GeneralSettings.js';
import { flash, holdInView } from '../../ui/scroll.js';
import { ScrollX } from '../../ui/ScrollX.js';
import { ExpertOnly, OnDemand, useKitMode } from '../../ui/simple.js';
import { addedNotify } from '../integrations/model.js';
import { useIntegrations } from '../integrations/query.js';

export const PUSH_KEY = ['push', 'subscriptions'] as const;

/** The HTTPS how-to (docs/INSTALL.md › HTTPS): plain HTTP leaves a browser without web push (VM-1862). */
export const HTTPS_DOCS_URL =
  'https://github.com/vibemachine-hq/vibemachine/blob/main/docs/INSTALL.md#7-https-optional';

/** "a Telegram", "an Email": the indefinite article by the label's first letter (VM-1862). */
export function withArticle(label: string): string {
  return `${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label}`;
}

/**
 * The `notifications.*` keys the cards of this page edit (prefixes): "Other notification keys" leaves them out, so each
 * setting is edited in one place with one label and one look (task VM-360). A new card key belongs here too.
 */
export const NOTIFICATION_CARD_KEYS = [
  'notifications.routes',
  'notifications.approvals',
  'notifications.ui_url',
] as const;

export const NOTIFY_LABELS: Record<NotifyEvent, { label: string; hint: string }> = {
  inbox_blocking: { label: 'Inbox · blocking or urgent', hint: 'a question that holds work, or anything urgent' },
  inbox_approval: { label: 'Inbox · approval', hint: 'a gated action waits for you' },
  inbox_question: { label: 'Inbox · question (non-blocking)', hint: 'answer when convenient' },
  inbox_assumption: { label: 'Inbox · agent decision', hint: 'an agent assumed something; OK it when convenient' },
  run_failed: { label: 'Run failed', hint: 'a dev, test or merge run ended failed' },
  milestone_done: { label: 'Milestone done', hint: 'all its tasks done and acceptance checked' },
  account_limit: { label: 'Account login invalid', hint: 'an account must log in again on a node' },
  node_offline: { label: 'Node offline', hint: 'a node stopped sending heartbeats' },
  health: { label: 'System health', hint: 'a check failed or something became unavailable (not low urgency)' },
  digest: { label: 'Morning digest', hint: 'what happened since the previous digest, once a day' },
};

/** `applicationServerKey` from the base64url VAPID key. */
export function keyBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4);
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

type Support = 'ok' | 'insecure' | 'unsupported';

function pushSupport(): Support {
  if (typeof window === 'undefined') return 'unsupported';
  if (!window.isSecureContext) return 'insecure';
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window ? 'ok' : 'unsupported';
}

/** This browser's current push endpoint (null = not subscribed or unsupported). */
function useThisEndpoint(): [string | null, (e: string | null) => void] {
  const [endpoint, setEndpoint] = useState<string | null>(null);
  useEffect(() => {
    if (pushSupport() !== 'ok') return;
    let live = true;
    void navigator.serviceWorker.getRegistration().then(async (reg) => {
      const sub = await reg?.pushManager.getSubscription();
      if (live) setEndpoint(sub?.endpoint ?? null);
    });
    return () => {
      live = false;
    };
  }, []);
  return [endpoint, setEndpoint];
}

/** Notifications blocked for this site: enabling cannot work until the owner allows them (VM-732). */
function pushDenied(): boolean {
  return pushSupport() === 'ok' && Notification.permission === 'denied';
}

async function enableHere(): Promise<string> {
  if (Notification.permission === 'denied') {
    throw new Error('Notifications are blocked for this site — allow them in the browser’s site settings.');
  }
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed.');
  const reg = await navigator.serviceWorker.ready;
  const { public_key } = await api.ops.getPushKey({});
  // A subscription made with another key (the master's keys were rotated) cannot be reused.
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  let sub: globalThis.PushSubscription;
  try {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(public_key) });
  } catch {
    // The raw DOMException ("Registration failed - permission denied.") says nothing useful (VM-732).
    throw new Error(
      'The browser’s push service refused the subscription. Check that notifications are allowed for this site and ' +
        'that the browser can reach its push service (some browsers and private windows have none), then try again.',
    );
  }
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  await api.ops.subscribePush({ body: { endpoint: json.endpoint, keys: json.keys } });
  return json.endpoint;
}

/** The owner's web push devices (shared by the devices card and the table's last delivery). */
function usePushSubscriptions() {
  return useQuery({
    queryKey: PUSH_KEY,
    queryFn: async () =>
      (await api.ops.listPushSubscriptions({ query: { limit: 100 } as never })).items as PushSubscription[],
  });
}

function WebPushCard() {
  const qc = useQueryClient();
  const support = pushSupport();
  const denied = pushDenied();
  const [here, setHere] = useThisEndpoint();
  const [result, setResult] = useState<string | null>(null);
  const list = usePushSubscriptions();
  const refresh = () => void qc.invalidateQueries({ queryKey: PUSH_KEY });
  const enable = useMutation({
    mutationFn: enableHere,
    onSuccess: (endpoint) => {
      setHere(endpoint);
      refresh();
    },
  });
  const say = (r: PushSendResult) =>
    setResult(
      [`${r.sent} sent`, r.failed ? `${r.failed} failed` : null, r.removed ? `${r.removed} expired and removed` : null]
        .filter(Boolean)
        .join(' · '),
    );
  const test = useMutation({
    mutationFn: (id?: string) => api.ops.testPush({ body: id ? { id } : {} }) as Promise<PushSendResult>,
    onSuccess: (r) => {
      say(r);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: async (s: PushSubscription) => {
      await api.ops.deletePushSubscription({ params: { id: s.id } });
      if (s.endpoint === here) {
        const reg = await navigator.serviceWorker.getRegistration();
        await (await reg?.pushManager.getSubscription())?.unsubscribe();
        setHere(null);
      }
    },
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const [removing, setRemoving] = useState<PushSubscription | null>(null);
  const items = list.data ?? [];
  const enabledHere = here !== null && items.some((s) => s.endpoint === here);
  const error = enable.error ?? test.error;
  return (
    <Card>
      <CardHeader
        title="Web push"
        right={
          <span className="flex items-center gap-1.5">
            {items.length ? (
              <Button onClick={() => test.mutate(undefined)} disabled={test.isPending}>
                <Send size={14} aria-hidden="true" /> Test all
              </Button>
            ) : null}
            {support === 'ok' && !enabledHere && !denied ? (
              <Button kind="primary" onClick={() => enable.mutate()} disabled={enable.isPending}>
                <BellRing size={14} aria-hidden="true" /> {enable.isPending ? 'Enabling…' : 'Enable on this device'}
              </Button>
            ) : null}
          </span>
        }
      />
      {result || error ? (
        <p role="status" className={`border-b border-bd px-4 py-2 text-[12px] ${error ? 'text-red' : 'text-tx2'}`}>
          {error ? errorMessage(error) : result}
        </p>
      ) : null}
      {support === 'insecure' ? (
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-yellow">
          <span className="block max-w-[72ch]">
            This page is served over plain HTTP, so this browser cannot receive push notifications. Open VibeMachine
            over HTTPS (or on localhost) to enable them here: put the master behind a TLS reverse proxy (the bundled{' '}
            <code className="font-mono">docker-compose.proxy.yml</code>) or a tunnel —{' '}
            <a href={HTTPS_DOCS_URL} target="_blank" rel="noreferrer" className="text-blue hover:underline">
              how to set up HTTPS
            </a>
            . Without HTTPS, an ntfy or Telegram channel below notifies your phone. Devices enabled elsewhere keep
            working.
          </span>
        </p>
      ) : denied && !enabledHere ? (
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-yellow">
          <span className="block max-w-[72ch]">
            Notifications are blocked for this site, so this browser cannot be enabled. Allow them in the browser’s site
            settings, then reload this page; devices enabled elsewhere keep working.
          </span>
        </p>
      ) : support === 'unsupported' ? (
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-tx3">
          <span className="block max-w-[72ch]">
            This browser has no Web Push. On iPhone and iPad, add VibeMachine to the Home Screen first (Share → Add to
            Home Screen), then enable notifications in the installed app.
          </span>
        </p>
      ) : null}
      {list.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(list.error)}</ErrorLine>
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">
          No devices yet. Notifications arrive on every device you enable — phone, tablet or desktop.
        </p>
      ) : (
        <ul className="divide-y divide-bd" aria-label="Push devices">
          {items.map((s) => (
            <li key={s.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-[13px]">
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="truncate font-[600]" title={s.user_agent ?? undefined}>
                  {s.label || 'Browser'}
                </span>
                {s.endpoint === here ? <Pill tone="ac">this device</Pill> : null}
                {s.failures > 0 ? <Pill tone="red">{`failing ×${s.failures}`}</Pill> : null}
                <span className="basis-full text-[12px] text-tx3">
                  <span title={fullTime(s.created_at)}>{`added ${ago(s.created_at)}`}</span>
                  {s.last_ok_at ? (
                    <span title={fullTime(s.last_ok_at)}>{` · last delivered ${ago(s.last_ok_at)}`}</span>
                  ) : null}
                </span>
                {s.last_error ? (
                  <span className="basis-full text-[12px] break-words text-red">{s.last_error}</span>
                ) : null}
              </span>
              <span className="flex shrink-0 gap-1">
                <Button onClick={() => test.mutate(s.id)} disabled={test.isPending} label={`Send a test to ${s.label}`}>
                  <Send size={13} aria-hidden="true" /> Test
                </Button>
                <Button
                  square
                  onClick={() => {
                    remove.reset();
                    setRemoving(s);
                  }}
                  label={`Remove ${s.label}`}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {removing ? (
        <ConfirmDialog
          title="Remove push device?"
          action="Remove"
          pending={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        >
          <b className="text-tx">{removing.label || 'Browser'}</b>
          {removing.endpoint === here
            ? ' (this device) gets no more notifications until you enable them here again.'
            : ' gets no more notifications. It can be added again only from that device.'}
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}

const ROUTE_NAMES = {
  webpush: 'web push',
  telegram: 'Telegram',
  ntfy: 'ntfy',
  discord: 'Discord',
  slack: 'Slack',
  matrix: 'Matrix',
  smtp: 'email',
  webhook: 'webhook',
} as const;
const ROUTE_HEADERS = {
  webpush: 'Web push',
  telegram: 'Telegram',
  ntfy: 'ntfy',
  discord: 'Discord',
  slack: 'Slack',
  matrix: 'Matrix',
  smtp: 'Email',
  webhook: 'Webhook',
} as const;
type RouteChannel = keyof typeof ROUTE_NAMES;
type AnsweringChannel = (typeof ANSWERING_CHANNELS)[number];
const isAnswering = (c: string): c is AnsweringChannel => (ANSWERING_CHANNELS as readonly string[]).includes(c);

/**
 * A column of the notification table: a built-in channel, or a notify integration the owner added (VM-1353), by its
 * name. `off` = nothing is sent through it now (not set up, or disabled), with the reason; `answers` = the channel
 * whose approvals flag it uses (its own, or its provider's for an added integration), null = no answer buttons.
 */
export type NotifyColumn = {
  key: string;
  header: string;
  name: string;
  integration: boolean;
  off: string | null;
  answers: AnsweringChannel | null;
};

/**
 * The columns of the notification table (VM-1734): the connected channels — web push always, a built-in channel once
 * its integration is set up, an enabled notify integration the owner added — and any channel a row still names, so it
 * can be taken out (struck through when nothing is sent through it). `integrations` undefined = still loading.
 */
export function notifyColumns(
  integrations: readonly Pick<Integration, 'name' | 'provider' | 'kinds' | 'enabled' | 'source'>[] | undefined,
  routed: ReadonlySet<string>,
): NotifyColumn[] {
  const builtIn: NotifyColumn[] = (Object.keys(ROUTE_NAMES) as RouteChannel[]).flatMap((ch) => {
    const connected = ch === 'webpush' || (integrations ? channelIntegration(integrations, ch) !== undefined : false);
    if (!connected && !routed.has(ch)) return [];
    const off = connected || !integrations ? null : 'not set up: nothing is sent';
    return [
      {
        key: ch,
        header: ROUTE_HEADERS[ch],
        name: ROUTE_NAMES[ch],
        integration: false,
        off,
        answers: isAnswering(ch) ? ch : null,
      },
    ];
  });
  const rows = (integrations ?? []).filter(
    (i) => i.kinds.includes('notify') && addedNotify(i) && !(i.name in ROUTE_NAMES),
  );
  const added: NotifyColumn[] = rows
    .filter((i) => i.enabled || routed.has(i.name))
    .map((i) => ({
      key: i.name,
      header: i.name,
      name: i.name,
      integration: true,
      off: i.enabled ? null : 'disabled: nothing is sent',
      answers: isAnswering(i.provider) ? i.provider : null,
    }));
  // Names a row routes that nothing answers to yet (integrations still loading, or a row since removed).
  const known = new Set([...builtIn, ...added].map((c) => c.key));
  const unknown: NotifyColumn[] = [...routed]
    .filter((n) => !known.has(n) && !(n in ROUTE_NAMES) && !rows.some((i) => i.name === n))
    .map((n) => ({
      key: n,
      header: n,
      name: n,
      integration: true,
      off: integrations ? 'no such integration: nothing is sent' : null,
      answers: null,
    }));
  return [...builtIn, ...added, ...unknown];
}

const APPROVALS = 'notifications.approvals';

/** The last notification sent through a column (VM-2188); `unknown` = still loading or nothing is sent through it. */
export type LastDelivery =
  | { state: 'ok'; at: string | null; error: null }
  | { state: 'failed'; at: string | null; error: string }
  | { state: 'none'; at: null; error: null; note: string }
  | { state: 'unknown' };

/**
 * A column's last delivery (VM-2188): a channel's from its integration's health (`health.delivery`, stamped by every
 * send and test message); web push from the devices (a failing device fails it, else the newest delivered push).
 */
export function lastDelivery(
  col: Pick<NotifyColumn, 'key' | 'integration' | 'off'>,
  integrations:
    readonly Pick<Integration, 'name' | 'provider' | 'kinds' | 'enabled' | 'source' | 'health'>[] | undefined,
  devices: readonly Pick<PushSubscription, 'label' | 'last_ok_at' | 'last_error' | 'failures'>[] | undefined,
): LastDelivery {
  if (col.off) return { state: 'unknown' };
  if (col.key === 'webpush') {
    if (!devices) return { state: 'unknown' };
    if (devices.length === 0) return { state: 'none', at: null, error: null, note: 'no device' };
    const failing = devices.find((d) => d.failures > 0);
    if (failing) {
      return {
        state: 'failed',
        at: null,
        error: `${failing.label}: ${failing.last_error ?? 'the push service refused it'}`,
      };
    }
    const at =
      devices
        .map((d) => d.last_ok_at)
        .filter((x): x is string => !!x)
        .sort()
        .at(-1) ?? null;
    return at ? { state: 'ok', at, error: null } : { state: 'none', at: null, error: null, note: 'none yet' };
  }
  if (!integrations) return { state: 'unknown' };
  const row = col.integration
    ? integrations.find((i) => i.name === col.key)
    : channelIntegration(integrations, col.key);
  const d = row?.health.delivery;
  if (!row) return { state: 'unknown' };
  if (!d) return { state: 'none', at: null, error: null, note: 'none yet' };
  return d.ok
    ? { state: 'ok', at: d.at, error: null }
    : { state: 'failed', at: d.at, error: d.error ?? 'not delivered' };
}

/**
 * A last delivery: "ok" / "failed" over "5 min ago" in a table cell, on one line in the phone list (`inline`); the
 * time and the error are in the title. "none yet" = nothing sent through it so far.
 */
function DeliveryCell({ d, inline = false }: { d: LastDelivery; inline?: boolean }) {
  if (d.state === 'unknown') return <span className="text-tx3">—</span>;
  if (d.state === 'none') return <span className="text-[12px] text-tx3">{d.note}</span>;
  return (
    <span
      className={`text-[12px] ${inline ? 'whitespace-nowrap' : 'inline-flex flex-col items-center leading-tight'}`}
      title={[d.at ? fullTime(d.at) : null, d.error].filter(Boolean).join(' · ') || undefined}
    >
      <span className={d.state === 'ok' ? 'text-green' : 'text-red'}>{d.state}</span>
      {d.at ? <span className="text-tx3">{inline ? ` · ${ago(d.at)}` : ago(d.at)}</span> : null}
    </span>
  );
}

/** Warning shown while any channel may answer approvals (decision 66, task 488). */
export const APPROVALS_WARNING =
  'Anyone who controls an allowed channel — a hijacked Telegram account, someone reading your ntfy topic, an ' +
  'unlocked phone — can approve deploys, package installs and other gated actions.';

/**
 * The notification table (VM-1734): rows = events, columns = connected channels, a checkbox per cell
 * (`notifications.routes.<event>`), and per answering column the owner-only "approve from here" flag
 * (`notifications.approvals.<channel>`). Per-event cards on phones.
 */
/**
 * The keys the notification table edits (VM-1758: the settings groups leave their rows out, so the table is the one
 * editor of them there too): a row per event and the "approve from here" flags.
 */
export function notificationTableKeys(rows: readonly ConfigRow[]): string[] {
  return rows.map((r) => r.path).filter((p) => p.startsWith('notifications.routes.') || p.startsWith(`${APPROVALS}.`));
}

/**
 * The event x channel table (VM-1734); also the Notifications control of Settings › General (VM-1758). An event's row
 * and a flag's cell carry its key (`data-setting`), so search results and `?setting=` links land on them.
 */
/** The events simple mode always lists (VM-2206); the rest are on demand unless ticked. */
export const PLAIN_EVENTS: readonly NotifyEvent[] = [
  'inbox_blocking',
  'inbox_approval',
  'inbox_question',
  'run_failed',
  'account_limit',
  'digest',
];

/** What simple mode's two lists are sorted by: the edits staged when the saved values were last seen to change. */
export interface TablePlacement {
  saved: string;
  pending: ConfigEditing['pending'];
}

/**
 * The placement to sort by now (VM-2729): a row stays where it is while the page is edited, so a tick does not move it
 * from under the finger. A save (the saved values change) or the next visit sorts anew, unsaved ticks included.
 */
export function tablePlacement(
  last: TablePlacement | null,
  rows: readonly ConfigRow[],
  pending: ConfigEditing['pending'],
): TablePlacement {
  const keys = new Set(notificationTableKeys(rows));
  const saved = JSON.stringify(rows.filter((r) => keys.has(r.path)).map((r) => [r.path, r.value]));
  return last?.saved === saved ? last : { saved, pending };
}

export function NotificationTableCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const phone = useMediaQuery(PHONE_QUERY);
  const lookup = useIntegrations();
  // A failed lookup leaves only what the rows name: the table says so and can retry (VM-1991).
  const integrations = lookup.data;
  const routeOf = (e: string) =>
    (configValue(rows, editing, `notifications.routes.${e}`) as string[] | undefined) ?? [];
  const routed = new Set(NOTIFY_EVENTS.flatMap((e) => routeOf(e)));
  const shown = notifyColumns(integrations, routed);
  const [last, setLast] = useState<TablePlacement | null>(null);
  const placement = tablePlacement(last, rows, editing.pending);
  if (placement !== last) setLast(placement);
  /** A key's value the lists are sorted by. */
  const placed = (path: string) => configValue(rows, { ...editing, pending: placement.pending }, path);
  const toggle = (e: NotifyEvent, col: NotifyColumn, on: boolean) => {
    const value = routeOf(e);
    stageValue(
      rows,
      editing,
      `notifications.routes.${e}`,
      on ? value.filter((c) => c !== col.key) : [...value, col.key],
    );
  };
  const approves = (ch: AnsweringChannel) => configValue(rows, editing, `${APPROVALS}.${ch}`) === true;
  const setApproves = (ch: AnsweringChannel, on: boolean) => stageValue(rows, editing, `${APPROVALS}.${ch}`, on);
  // Columns with their own flag; added integrations follow their provider's.
  // The column holding a flag's checkbox: the channel's own column, else the first added integration that follows it
  // (a second ntfy server while the built-in ntfy is not set up); the others say whose flag they follow.
  const holder = (flag: AnsweringChannel) =>
    shown.find((c) => !c.integration && c.answers === flag) ?? shown.find((c) => c.answers === flag);
  const flagged = shown.filter((c) => c.answers !== null && holder(c.answers) === c);
  const devices = usePushSubscriptions().data;
  const delivery = (col: NotifyColumn) => lastDelivery(col, integrations, devices);
  const failed = shown.flatMap((col) => {
    const d = delivery(col);
    return d.state === 'failed' ? [{ col, d }] : [];
  });
  const allowed = shown.filter((c) => c.answers !== null && c.off === null && approves(c.answers));
  const cell = (e: NotifyEvent, col: NotifyColumn) => {
    const on = routeOf(e).includes(col.key);
    return (
      <input
        type="checkbox"
        className="size-4 accent-[var(--ac)]"
        checked={on}
        aria-label={`${NOTIFY_LABELS[e].label}: ${col.name}`}
        onChange={() => toggle(e, col, on)}
      />
    );
  };
  const headerTitle = (col: NotifyColumn) =>
    col.integration
      ? `Integration ${col.name}${col.off ? ` (${col.off})` : ''}`
      : col.off
        ? `${col.header} (${col.off})`
        : undefined;
  const approvalCell = (col: NotifyColumn) =>
    col.answers === null ? (
      <span className="text-tx3" title="No answer buttons in this channel">
        —
      </span>
    ) : holder(col.answers) !== col ? (
      <span className="text-[11px] text-tx3" title={`Follows ${ROUTE_HEADERS[col.answers]}`}>
        {`as ${ROUTE_HEADERS[col.answers]}`}
      </span>
    ) : (
      <input
        type="checkbox"
        className="size-4 accent-[var(--ac)]"
        checked={approves(col.answers)}
        aria-label={`Approve from ${ROUTE_HEADERS[col.answers]}`}
        title={
          col.integration
            ? `The ${ROUTE_HEADERS[col.answers]} flag: every ${ROUTE_HEADERS[col.answers]} integration follows it`
            : undefined
        }
        onChange={(ev) => setApproves(col.answers!, ev.target.checked)}
      />
    );
  // Simple mode (VM-2206): the six events most owners route; the others and "Approve from here" on demand, unless
  // one was ticked when the lists were sorted (in use rows always show).
  const plain = useKitMode() === 'simple';
  const inUse = (e: NotifyEvent) => ((placed(`notifications.routes.${e}`) as string[] | undefined) ?? []).length > 0;
  const events = plain ? NOTIFY_EVENTS.filter((e) => PLAIN_EVENTS.includes(e) || inUse(e)) : NOTIFY_EVENTS;
  const more = plain ? NOTIFY_EVENTS.filter((e) => !events.includes(e)) : [];
  const approvalsShown =
    !plain || shown.some((c) => c.answers !== null && c.off === null && placed(`${APPROVALS}.${c.answers}`) === true);
  const phoneEvent = (e: NotifyEvent) => (
    <li
      key={e}
      className="flex min-w-0 flex-col gap-1.5 px-4 py-3 text-[13px]"
      data-event={e}
      data-setting={`notifications.routes.${e}`}
    >
      <span>
        <span className="block font-[600]">{NOTIFY_LABELS[e].label}</span>
        <span className="block text-[12px] text-tx3">{NOTIFY_LABELS[e].hint}</span>
      </span>
      <span className="flex min-w-0 flex-wrap gap-x-4">
        {shown.map((col) => (
          <label key={col.key} className="flex min-h-11 min-w-0 items-center gap-2" title={headerTitle(col)}>
            {cell(e, col)}
            <span
              className={`truncate ${col.integration ? 'max-w-[160px] font-mono text-[12px]' : ''} ${col.off ? 'line-through' : ''}`}
            >
              {col.header}
            </span>
          </label>
        ))}
      </span>
    </li>
  );
  const phoneApprove = (
    <li className="flex min-w-0 flex-col gap-1.5 px-4 py-3 text-[13px]" data-event="approvals">
      <span>
        <span className="block font-[600]">Approve from here</span>
        <span className="block text-[12px] text-tx3">
          approval items get Approve/Reject buttons in this channel · owner only
        </span>
      </span>
      <span className="flex min-w-0 flex-wrap gap-x-4">
        {flagged.map((col) => (
          <label
            key={col.key}
            className="flex min-h-11 items-center gap-2"
            data-setting={col.answers ? `${APPROVALS}.${col.answers}` : undefined}
          >
            {approvalCell(col)}
            <span className={col.off ? 'line-through' : ''}>{col.header}</span>
          </label>
        ))}
      </span>
    </li>
  );
  const routingTable = (label: string, list: readonly NotifyEvent[], approve: boolean, last: boolean) => (
    <table className="w-full text-[13px]" aria-label={label}>
      <thead className="text-[12px] text-tx3">
        <tr className="border-b border-bd">
          <th className="px-4 py-2 font-normal">Event</th>
          {shown.map((col) => (
            <th
              key={col.key}
              title={headerTitle(col)}
              className={`px-2 py-2 text-center font-normal ${shown.length > 5 ? 'w-[72px]' : 'w-[84px]'}`}
            >
              {/* An integration's own name, cut to the column (whole name in the title). */}
              <span
                className={`block truncate ${col.integration ? 'mx-auto max-w-[96px] font-mono text-[11px]' : ''} ${col.off ? 'line-through' : ''}`}
              >
                {col.header}
              </span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="divide-y divide-bd">
        {list.map((e) => (
          <tr key={e} data-setting={`notifications.routes.${e}`}>
            <td className="px-4 py-2">
              <span className="block">{NOTIFY_LABELS[e].label}</span>
              <span className="block text-[12px] text-tx3">{NOTIFY_LABELS[e].hint}</span>
            </td>
            {shown.map((col) => (
              <td key={col.key} className="px-2 py-2 text-center">
                <label className="inline-flex items-center justify-center">{cell(e, col)}</label>
              </td>
            ))}
          </tr>
        ))}
      </tbody>
      {approve || last ? (
        <tfoot className="border-t-2 border-bd">
          {approve ? (
            <tr>
              <th scope="row" className="px-4 py-2 font-normal">
                <span className="block">Approve from here</span>
                <span className="block text-[12px] text-tx3">
                  approval items get Approve/Reject buttons in this channel · owner only
                </span>
              </th>
              {shown.map((col) => (
                <td
                  key={col.key}
                  className="px-2 py-2 text-center"
                  data-setting={col.answers && holder(col.answers) === col ? `${APPROVALS}.${col.answers}` : undefined}
                >
                  <label className="inline-flex items-center justify-center">{approvalCell(col)}</label>
                </td>
              ))}
            </tr>
          ) : null}
          {last ? (
            <tr className="border-t border-bd">
              <th scope="row" className="px-4 py-2 font-normal">
                <span className="block">Last delivery</span>
                <span className="block text-[12px] text-tx3">the newest notification sent through the channel</span>
              </th>
              {shown.map((col) => (
                <td key={col.key} className="px-2 py-2 text-center" data-delivery={col.key}>
                  <DeliveryCell d={delivery(col)} />
                </td>
              ))}
            </tr>
          ) : null}
        </tfoot>
      ) : null}
    </table>
  );
  return (
    <Card>
      <CardHeader title="What notifies, where" />
      {lookup.error ? (
        <p role="alert" className="border-b border-bd px-4 py-2.5 text-[12px] break-words text-red">
          {`Could not load the integrations, so connected channels may be missing below: ${errorMessage(lookup.error).replace(/[.\s]+$/, '')}. `}
          <button
            type="button"
            className="text-blue hover:underline disabled:opacity-60 max-md:py-2"
            disabled={lookup.isFetching}
            onClick={() => void lookup.refetch()}
          >
            {lookup.isFetching ? 'Retrying…' : 'Retry'}
          </button>
        </p>
      ) : null}
      {routed.size === 0 ? (
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-yellow">
          No event is ticked for any channel, so nothing is sent.
        </p>
      ) : null}
      {phone ? (
        <>
          <ul className="flex flex-col divide-y divide-bd" aria-label="Notification routing">
            {events.map(phoneEvent)}
            {flagged.length && approvalsShown ? phoneApprove : null}
            <li className="flex min-w-0 flex-col gap-1.5 px-4 py-3 text-[13px]" data-event="delivery">
              <span>
                <span className="block font-[600]">Last delivery</span>
                <span className="block text-[12px] text-tx3">the newest notification sent through the channel</span>
              </span>
              <span className="flex min-w-0 flex-col gap-1">
                {shown.map((col) => (
                  <span key={col.key} className="flex min-w-0 items-center gap-2" data-delivery={col.key}>
                    <span
                      className={`truncate ${col.integration ? 'max-w-[160px] font-mono text-[12px]' : ''} ${col.off ? 'line-through' : ''}`}
                    >
                      {col.header}
                    </span>
                    <DeliveryCell d={delivery(col)} inline />
                  </span>
                ))}
              </span>
            </li>
          </ul>
          {plain && (more.length || (flagged.length && !approvalsShown)) ? (
            <OnDemand label="More events" className="border-t border-bd px-4 py-1">
              <ul className="flex flex-col divide-y divide-bd" aria-label="More events">
                {more.map(phoneEvent)}
                {flagged.length && !approvalsShown ? phoneApprove : null}
              </ul>
            </OnDemand>
          ) : null}
        </>
      ) : (
        <>
          <ScrollX hint="Swipe the table for more channels">
            {routingTable('Notification routing', events, approvalsShown, true)}
          </ScrollX>
          {plain && (more.length || !approvalsShown) ? (
            <OnDemand label="More events" className="border-t border-bd px-4 py-1">
              <ScrollX hint="Swipe the table for more channels">
                {routingTable('More events', more, !approvalsShown, false)}
              </ScrollX>
            </OnDemand>
          ) : null}
        </>
      )}
      <div className="flex flex-col gap-2 border-t border-bd px-4 py-2.5 text-[12px] text-tx3">
        {failed.length ? (
          <ul role="alert" className="flex max-w-[calc(72ch+1.5rem)] flex-col gap-1 break-words text-red">
            {failed.map(({ col, d }) => (
              <li key={col.key}>
                {`${col.header}: the last notification${d.at ? ` (${ago(d.at)})` : ''} was not delivered: ${d.error.replace(/[.\s]+$/, '')}. `}
                {col.key === 'webpush' ? 'Check the devices' : 'Fix it'} under{' '}
                <Link to="/integrations/notifications" className="text-blue hover:underline">
                  Integrations › Notifications
                </Link>
                .
              </li>
            ))}
          </ul>
        ) : null}
        {allowed.length ? (
          <p
            role="note"
            className="max-w-[calc(72ch+1.5rem)] rounded-md border border-yellow/40 bg-yellow/10 px-3 py-2 text-yellow"
          >
            {`${allowed.map((c) => c.header).join(', ')} can answer approvals. ${APPROVALS_WARNING}`}
          </p>
        ) : (
          <p>Approvals are answered in VibeMachine only; notifications link to them.</p>
        )}
        <ExpertOnly>
          <p className="max-w-[72ch]">
            A channel is on where a row ticks it. Each notification opens what it is about. Quiet hours and the morning
            digest are in the Schedule block under General. A channel connected under Integrations › Notifications (a
            built-in one, or another notify integration by its name) gets a column here.
          </p>
        </ExpertOnly>
      </div>
    </Card>
  );
}

/** The address Telegram and ntfy link to and ntfy answer buttons call (`notifications.ui_url`). */
function LinksCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const uiUrl = configValue(rows, editing, 'notifications.ui_url') as string | null | undefined;
  const here = typeof window === 'undefined' ? '' : window.location.origin;
  return (
    <Card>
      <CardHeader title="Links in messages" />
      <div className="flex flex-col gap-2 px-4 py-3 text-[12px] text-tx2">
        <label className="flex min-w-0 flex-col gap-1">
          VibeMachine address for “Open” links (optional)
          <TextKey
            rows={rows}
            editing={editing}
            path="notifications.ui_url"
            label="VibeMachine address"
            placeholder="http://192.0.2.10:3100"
            pattern={(v) => /^https?:\/\/[^\s]+$/.test(v)}
            error="An http(s) URL."
          />
          {here && uiUrl !== here ? (
            <span>
              <Button onClick={() => stageValue(rows, editing, 'notifications.ui_url', here)}>{`Use ${here}`}</Button>
            </span>
          ) : null}
        </label>
        <p className="max-w-[72ch] text-tx3">
          Telegram and ntfy messages open this address; ntfy answer buttons call it, so your phone must reach it.
        </p>
      </div>
    </Card>
  );
}

/** The built-in channels with their own sender (signed answer buttons, the Telegram chat, Slack's Socket Mode). */
export const BUILTIN_CHANNELS = [
  { name: 'telegram', label: 'Telegram', test: () => api.ops.testTelegram({}) },
  { name: 'ntfy', label: 'ntfy', test: () => api.ops.testNtfy({}) },
  { name: 'discord', label: 'Discord', test: () => api.ops.testDiscord({}) },
  { name: 'slack', label: 'Slack', test: () => api.ops.testSlack({}) },
  { name: 'matrix', label: 'Matrix', test: () => api.ops.testMatrix({}) },
  { name: 'smtp', label: 'Email', test: () => api.ops.testSmtp({}) },
  { name: 'webhook', label: 'Webhook', test: () => api.ops.testWebhook({}) },
] as const;

/** The integration a built-in channel sends through: named like it, of its provider (VM-1693); else the migrated one. */
export function channelIntegration<I extends Pick<Integration, 'name' | 'provider' | 'kinds' | 'enabled' | 'source'>>(
  rows: readonly I[],
  channel: string,
): I | undefined {
  const usable = rows.filter((r) => r.provider === channel && r.kinds.includes('notify') && r.enabled);
  return usable.find((r) => r.name === channel) ?? usable.find((r) => r.source === 'migrated');
}

/**
 * The built-in channels (VM-1693): whether each one's integration is set up (server, credentials and destination live
 * on the integration below; Add creates it), how many events the notification table sends to it (VM-1734: a channel is
 * on where the table ticks it) and a test message.
 */
function BuiltinChannelsCard({
  rows,
  editing,
  onAdd,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  onAdd?: (() => void) | undefined;
}) {
  const integrations = useIntegrations();
  const events = (name: string) =>
    NOTIFY_EVENTS.filter((e) =>
      ((configValue(rows, editing, `notifications.routes.${e}`) as string[] | undefined) ?? []).includes(name),
    ).length;
  const pending = [...editing.pending.keys()].some((k) => k.startsWith('notifications.routes'));
  return (
    <Card>
      <CardHeader title="Channels" />
      <p className="max-w-[72ch] px-4 pt-3 text-[12px] text-tx3">
        Each channel sends through its integration (server, credentials and where it posts are edited on its card
        below). Which events it gets is ticked in{' '}
        <Link to="/settings/notifications" className="text-blue hover:underline">
          Settings › Notifications
        </Link>
        .
      </p>
      <ul className="flex flex-col divide-y divide-bd px-4 py-1" aria-label="Built-in channels">
        {BUILTIN_CHANNELS.map((c) => (
          <BuiltinChannelRow
            key={c.name}
            channel={c}
            events={events(c.name)}
            integration={integrations.data ? (channelIntegration(integrations.data, c.name) ?? null) : undefined}
            pending={pending}
            onAdd={onAdd}
          />
        ))}
      </ul>
    </Card>
  );
}

function BuiltinChannelRow({
  channel,
  events,
  integration,
  pending,
  onAdd,
}: {
  channel: (typeof BUILTIN_CHANNELS)[number];
  /** How many events the notification table sends to it. */
  events: number;
  /** The channel's integration; null = none yet; undefined = still loading. */
  integration: Pick<Integration, 'id' | 'name'> | null | undefined;
  pending: boolean;
  onAdd?: (() => void) | undefined;
}) {
  const run = useMutation({
    mutationFn: () => channel.test() as Promise<{ ok: boolean; error: string | null }>,
  });
  return (
    <li className="flex min-w-0 flex-col gap-1 py-2.5" data-channel={channel.name}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex min-w-0 items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <span className="font-[600]">{channel.label}</span>
          <span className="text-[12px] text-tx3">
            {events ? `${events} event${events === 1 ? '' : 's'}` : 'no events ticked'}
          </span>
        </span>
        {integration === undefined ? null : integration ? (
          <a href={`#integration-${integration.id}`} className="text-[12px] text-blue hover:underline">
            {`via ${integration.name}`}
          </a>
        ) : (
          <span className="flex items-center gap-2 text-[12px] text-tx3">
            <Pill tone="yellow">not set up</Pill>
            {onAdd ? (
              <button type="button" className="text-blue hover:underline" onClick={onAdd}>
                {`Add ${withArticle(channel.label)} integration`}
              </button>
            ) : null}
          </span>
        )}
        <span className="ml-auto">
          <Button
            onClick={() => run.mutate()}
            disabled={run.isPending || pending}
            title={pending ? 'Save first' : undefined}
          >
            <Send size={14} aria-hidden="true" /> Send test
          </Button>
        </span>
      </div>
      {run.data ? (
        <p role="status" className={`text-[12px] ${run.data.ok ? 'text-green' : 'text-red'}`}>
          {run.data.ok ? 'Test notification sent.' : run.data.error}
        </p>
      ) : run.error ? (
        <ErrorLine className="text-[12px]">{errorMessage(run.error)}</ErrorLine>
      ) : null}
    </li>
  );
}

/**
 * Settings › Notifications (task VM-1038, VM-1734): global behaviour only — the notification table (routing and
 * approvals per channel) and the link target. The channels themselves (web push devices, Telegram, ntfy, Discord) are under Integrations › Notifications.
 */
export function NotificationsSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  // `?setting=` (a search result, VM-2595): the key's cell, or the table while its channel has no column.
  const asked = useSearchParams()[0].get('setting');
  const loaded = !useIntegrations().isPending;
  const table = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!asked || !loaded) return;
    const el = document.querySelector(`[data-setting="${CSS.escape(asked)}"]`) ?? table.current;
    if (!el) return;
    const release = holdInView(el, { block: el === table.current ? 'start' : 'center' });
    flash(el);
    return release;
  }, [asked, loaded]);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card>
        <p className="max-w-[calc(72ch+2rem)] px-4 py-3 text-[13px] text-tx2">
          Channels (web push devices, Telegram, ntfy, Discord, Slack, Matrix, email, webhook) are set up under{' '}
          <Link to="/integrations/notifications" className="text-blue hover:underline">
            Integrations › Notifications
          </Link>
          . Here: one table of which events go to which channel, where approvals may be answered, and the link
          notifications open.
        </p>
      </Card>
      <div ref={table} className="min-w-0 rounded-lg">
        <NotificationTableCard rows={rows} editing={editing} />
      </div>
      <LinksCard rows={rows} editing={editing} />
    </div>
  );
}

/**
 * Integrations › Notifications (task VM-1038): web push devices and the built-in channels' switches and tests; each
 * channel's own settings are its integration card below the panel (VM-1693).
 */
export function NotificationChannels({
  rows,
  editing,
  onAdd,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  onAdd?: (() => void) | undefined;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <WebPushCard />
      <BuiltinChannelsCard rows={rows} editing={editing} onAdd={onAdd} />
    </div>
  );
}
