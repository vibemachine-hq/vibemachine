/**
 * Settings › Notifications (task 86, DESIGN `Notifications`): Web push devices (enable on this device, test, remove)
 * and the routing table — which event kinds notify — staged into the global config like the other settings
 * (`notifications.routes.<kind>`). Telegram (task 88) and ntfy (task 289) add their columns later; quiet hours and
 * the digest live in General (task 87 applies them).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  NOTIFY_EVENTS,
  type NotifyEvent,
  type PushSendResult,
  type PushSubscription,
  type SecretInput,
} from '@vibem/shared';
import { BellRing, Send, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button, Segmented, Toggle } from '../controls.js';
import { configValue, stageValue, TextKey } from './GeneralSettings.js';
import { SecretField } from '../../ui/SecretField.js';
import { ScrollX } from '../../ui/ScrollX.js';
import { addedNotify } from '../integrations/model.js';
import { useIntegrations } from '../integrations/query.js';

export const PUSH_KEY = ['push', 'subscriptions'] as const;

/**
 * The `notifications.*` keys the cards of this page edit (prefixes): "Other notification keys" leaves them out, so each
 * setting is edited in one place with one label and one look (task VM-360). A new card key belongs here too.
 */
export const NOTIFICATION_CARD_KEYS = [
  'notifications.channels',
  'notifications.routes',
  'notifications.allow_approvals',
  'notifications.allow_approvals_channels',
  'notifications.telegram',
  'notifications.ntfy',
  'notifications.discord',
  'notifications.slack',
  'notifications.matrix',
  'notifications.smtp',
  'notifications.webhook',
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

function WebPushCard() {
  const qc = useQueryClient();
  const support = pushSupport();
  const denied = pushDenied();
  const [here, setHere] = useThisEndpoint();
  const [result, setResult] = useState<string | null>(null);
  const list = useQuery({
    queryKey: PUSH_KEY,
    queryFn: async () =>
      (await api.ops.listPushSubscriptions({ query: { limit: 100 } as never })).items as PushSubscription[],
  });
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
    onSuccess: refresh,
  });
  const items = list.data ?? [];
  const enabledHere = here !== null && items.some((s) => s.endpoint === here);
  const error = enable.error ?? test.error ?? remove.error;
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
            over HTTPS (or on localhost) to enable them here; devices enabled elsewhere keep working.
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
        <p className="px-4 py-3 text-[13px] text-red">{errorMessage(list.error)}</p>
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
                <Button square onClick={() => remove.mutate(s)} label={`Remove ${s.label}`}>
                  <Trash2 size={13} aria-hidden="true" />
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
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
/** Always shown; Slack, Matrix, Email and Webhook get a column once enabled or routed (VM-840/841: phones). */
const BASE_ROUTE_CHANNELS: readonly RouteChannel[] = ['webpush', 'telegram', 'ntfy', 'discord'];

/** A routing column: a built-in channel, or a notify integration the owner added (VM-1353), by its name. */
type RouteColumn = { key: string; header: string; name: string; integration: boolean; off: boolean };

function RoutingCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const pushOn = channels.length > 0;
  const routeOf = (e: string) =>
    (configValue(rows, editing, `notifications.routes.${e}`) as string[] | undefined) ?? [];
  const routed = (name: string) => channels.includes(name) || NOTIFY_EVENTS.some((e) => routeOf(e).includes(name));
  const builtIn: RouteColumn[] = (Object.keys(ROUTE_NAMES) as RouteChannel[])
    .filter((ch) => BASE_ROUTE_CHANNELS.includes(ch) || routed(ch))
    .map((ch) => ({ key: ch, header: ROUTE_HEADERS[ch], name: ROUTE_NAMES[ch], integration: false, off: false }));
  // Enabled added notify integrations, and disabled ones still routed (so they can be taken out).
  const added: RouteColumn[] = (useIntegrations().data ?? [])
    .filter((i) => i.kinds.includes('notify') && addedNotify(i) && !(i.name in ROUTE_NAMES))
    .filter((i) => i.enabled || routed(i.name))
    .map((i) => ({ key: i.name, header: i.name, name: i.name, integration: true, off: !i.enabled }));
  const shown = [...builtIn, ...added];
  /** Toggles a route; routing an added integration also turns it on in `notifications.channels`. */
  const toggle = (path: string, value: string[], col: RouteColumn, on: boolean) => {
    stageValue(rows, editing, path, on ? value.filter((c) => c !== col.key) : [...value, col.key]);
    if (!on && col.integration && !channels.includes(col.key)) {
      stageValue(rows, editing, 'notifications.channels', [...channels, col.key]);
    }
  };
  return (
    <Card>
      <CardHeader title="Routing · what notifies" />
      {!pushOn ? (
        <p className="border-b border-bd px-4 py-2.5 text-[12px] text-yellow">
          No channel is on (<span className="font-mono">notifications.channels</span>), so nothing is sent.
        </p>
      ) : null}
      <ScrollX hint="Swipe the table for more channels">
        <table className="w-full text-left text-[13px]" aria-label="Notification routing">
          <thead className="text-[12px] text-tx3">
            <tr className="border-b border-bd">
              <th className="px-4 py-2 font-normal">Event</th>
              {shown.map((col) => (
                <th
                  key={col.key}
                  title={
                    col.integration
                      ? `Integration ${col.name}${col.off ? ' (disabled: nothing is sent)' : ''}`
                      : undefined
                  }
                  className={`px-2 py-2 text-center font-normal max-md:px-0.5 max-md:text-[11px] ${
                    shown.length > 5 ? 'w-[72px] max-md:w-[44px]' : 'w-[84px] max-md:w-[52px]'
                  }`}
                >
                  {/* An integration's own name, cut to the column (whole name in the title). */}
                  <span
                    className={`block truncate ${col.integration ? 'mx-auto max-w-[96px] font-mono text-[11px] max-md:max-w-[52px]' : ''} ${col.off ? 'line-through' : ''}`}
                  >
                    {col.header}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-bd">
            {NOTIFY_EVENTS.map((e) => {
              const path = `notifications.routes.${e}`;
              const value = (configValue(rows, editing, path) as string[] | undefined) ?? [];
              return (
                <tr key={e}>
                  <td className="px-4 py-2 max-md:pr-1">
                    <span className="block">{NOTIFY_LABELS[e].label}</span>
                    <span className="block text-[12px] text-tx3">{NOTIFY_LABELS[e].hint}</span>
                  </td>
                  {shown.map((col) => {
                    const on = value.includes(col.key);
                    const name = col.name;
                    return (
                      <td key={col.key} className="px-2 py-2 text-center max-md:px-0.5 max-md:py-0">
                        {/* A 44 px label around the checkbox on phones (VM-367): the whole cell toggles it. */}
                        <label className="inline-flex items-center justify-center max-md:size-11">
                          <input
                            type="checkbox"
                            className="size-4 accent-[var(--ac)]"
                            checked={on}
                            aria-label={`${NOTIFY_LABELS[e].label}: ${name}`}
                            onChange={() => toggle(path, value, col, on)}
                          />
                        </label>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollX>
      <p className="border-t border-bd px-4 py-2.5 text-[12px] text-tx3">
        Each notification opens what it is about. Quiet hours and the morning digest are under General. A notify
        integration added under Integrations › Notifications gets a column by its name (ntfy ones answer approvals like
        ntfy).
      </p>
    </Card>
  );
}

const AP = 'notifications.allow_approvals';
const CHANNEL_NAMES = { webpush: 'Web push', telegram: 'Telegram', ntfy: 'ntfy', slack: 'Slack' } as const;
type Follow = 'follow' | 'on' | 'off';

/** Warning shown while any channel may answer approvals (decision 66, task 488). */
export const APPROVALS_WARNING =
  'Anyone who controls an allowed channel — a hijacked Telegram account, someone reading your ntfy topic, an ' +
  'unlocked phone — can approve deploys, package installs and other gated actions.';

/** Approvals from notifications (task 488): the global switch, per-channel overrides and the warning. */
function ApprovalsCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const all = configValue(rows, editing, AP) === true;
  const override = (ch: keyof typeof CHANNEL_NAMES): Follow => {
    const v = configValue(rows, editing, `${AP}_channels.${ch}`);
    return v === true ? 'on' : v === false ? 'off' : 'follow';
  };
  const allowed = (Object.keys(CHANNEL_NAMES) as (keyof typeof CHANNEL_NAMES)[]).filter((ch) => {
    const o = override(ch);
    return o === 'on' || (o === 'follow' && all);
  });
  return (
    <Card>
      <CardHeader title="Approvals from notifications" />
      <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <span>
            <span className="block">Approve or reject from a notification</span>
            <span className="block text-[12px] text-tx3">
              approval items get their buttons in every allowed channel; each button works once
            </span>
          </span>
          <Toggle
            label="Approve or reject from a notification"
            on={all}
            onChange={(on) => stageValue(rows, editing, AP, on)}
          />
        </div>
        <div className="flex flex-col divide-y divide-bd rounded-md border border-bd">
          {(Object.keys(CHANNEL_NAMES) as (keyof typeof CHANNEL_NAMES)[]).map((ch) => (
            <div key={ch} className="flex items-center justify-between gap-3 px-3 py-2">
              <span>{CHANNEL_NAMES[ch]}</span>
              <Segmented
                label={`Approvals from ${CHANNEL_NAMES[ch]}`}
                options={['follow', 'on', 'off'] as const}
                labels={{ follow: all ? 'Default (on)' : 'Default (off)', on: 'On', off: 'Off' }}
                value={override(ch)}
                onChange={(v) => stageValue(rows, editing, `${AP}_channels.${ch}`, v === 'follow' ? null : v === 'on')}
              />
            </div>
          ))}
        </div>
        {allowed.length ? (
          <p
            role="note"
            className="max-w-[calc(72ch+1.5rem)] rounded-md border border-yellow/40 bg-yellow/10 px-3 py-2 text-[12px] text-yellow"
          >
            {`${allowed.map((ch) => CHANNEL_NAMES[ch]).join(', ')} can answer approvals. ${APPROVALS_WARNING}`}
          </p>
        ) : (
          <p className="text-[12px] text-tx3">
            Approvals are answered in VibeMachine only; notifications link to them.
          </p>
        )}
      </div>
    </Card>
  );
}

const TG = 'notifications.telegram';

/** Telegram (task 88): channel switch, bot token secret, chat id, UI address for links, test message. */
function TelegramCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes('telegram');
  const chat = configValue(rows, editing, `${TG}.controller_chat`) === true;
  const test = useMutation({
    mutationFn: () => api.ops.testTelegram({}) as Promise<{ ok: boolean; error: string | null }>,
  });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(TG) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  return (
    <Card>
      <CardHeader
        title="Telegram"
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => test.mutate()}
              disabled={test.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        {test.data ? (
          <p role="status" className={test.data.ok ? 'text-green' : 'text-red'}>
            {test.data.ok ? 'Test message sent.' : test.data.error}
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== 'telegram') : [...channels, 'telegram'],
              )
            }
          />
          Send notifications to Telegram
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${TG}.bot_token_secret`}
            label="Bot token"
            placeholder="Paste the token from @BotFather"
          />
          {/* The label row as tall as Bot token's (label + 32 px source switch), so both inputs line up (VM-732). */}
          <label className="flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2">
            <span className="flex min-h-8 items-center">Chat id</span>
            <TextKey
              rows={rows}
              editing={editing}
              path={`${TG}.chat_id`}
              label="Telegram chat id"
              placeholder="123456789"
              pattern={/^-?\d{1,20}$/}
              error="A numeric chat id."
            />
          </label>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={chat}
            onChange={() => stageValue(rows, editing, `${TG}.controller_chat`, !chat)}
          />
          Chat with the global controller
        </label>
        {chat ? (
          <p className="max-w-[72ch] text-tx3">
            Messages that answer no item go to the global controller; its replies come back here. Approvals and
            confirmations it asks for are answered in VibeMachine only. Messages from other chats are ignored and logged
            in Activity.
          </p>
        ) : null}
        <p className="max-w-[72ch] text-tx3">
          Create a bot with @BotFather, paste its token above, send your bot a message, and put your chat id here
          (@userinfobot tells it). Inbox items arrive with a button per option; replying to a message answers with text.
          Approvals take a button (see Approvals from notifications).
        </p>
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

const NT = 'notifications.ntfy';

/** A hard-to-guess topic: public ntfy.sh topics are readable by anyone who knows the name. */
export function randomTopic(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return `vibem-${[...bytes]
    .map((b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 14)}`;
}

/** ntfy (task 289): channel switch, server, topic, optional token secret, test. */
function NtfyCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes('ntfy');
  const server = configValue(rows, editing, `${NT}.server`) as string | undefined;
  const topic = configValue(rows, editing, `${NT}.topic`) as string | null | undefined;
  const uiUrl = configValue(rows, editing, 'notifications.ui_url') as string | null | undefined;
  const test = useMutation({
    mutationFn: () => api.ops.testNtfy({}) as Promise<{ ok: boolean; error: string | null }>,
  });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(NT) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  const publicServer = (server ?? '').startsWith('https://ntfy.sh');
  return (
    <Card>
      <CardHeader
        title="ntfy"
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => test.mutate()}
              disabled={test.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        {test.data ? (
          <p role="status" className={test.data.ok ? 'text-green' : 'text-red'}>
            {test.data.ok ? 'Test notification published.' : test.data.error}
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== 'ntfy') : [...channels, 'ntfy'],
              )
            }
          />
          Send notifications to ntfy
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex min-w-0 flex-col gap-1">
            Server
            <TextKey
              rows={rows}
              editing={editing}
              path={`${NT}.server`}
              label="ntfy server"
              placeholder="https://ntfy.sh"
              pattern={(v) => /^https?:\/\/[^\s]+$/.test(v)}
              error="An http(s) URL."
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            Topic
            <TextKey
              rows={rows}
              editing={editing}
              path={`${NT}.topic`}
              label="ntfy topic"
              placeholder="vibem-…"
              pattern={/^[A-Za-z0-9_-]{1,64}$/}
              error="Letters, digits, _ and -."
            />
            {!topic ? (
              <span>
                <Button onClick={() => stageValue(rows, editing, `${NT}.topic`, randomTopic())}>
                  Generate a private topic
                </Button>
              </span>
            ) : null}
          </label>
        </div>
        <div className="md:max-w-[50%]">
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${NT}.token_secret`}
            label="Access token (for a protected server)"
            placeholder="Paste the ntfy access token"
          />
        </div>
        {publicServer ? (
          <p className="max-w-[72ch] text-yellow">
            On the public ntfy.sh anyone who knows the topic can read it — keep it long and random, or run your own
            server (compose profile <span className="font-mono">ntfy</span>).
          </p>
        ) : null}
        <p className="max-w-[72ch] text-tx3">
          Subscribe to the topic in the ntfy app. Inbox items get up to three answer buttons; they call this master at
          the address under Links in messages{uiUrl ? '' : ' (set it, or the buttons and links are left out)'}, so the
          phone must reach it. Approvals get buttons only while ntfy may answer them (see Approvals from notifications).
        </p>
      </div>
    </Card>
  );
}

const DC = 'notifications.discord';

/** Discord (task VM-839): channel switch, webhook URL or bot token (+ channel id), test. No answer buttons. */
function DiscordCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes('discord');
  const uiUrl = configValue(rows, editing, 'notifications.ui_url') as string | null | undefined;
  const test = useMutation({
    mutationFn: () => api.ops.testDiscord({}) as Promise<{ ok: boolean; error: string | null }>,
  });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(DC) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  return (
    <Card>
      <CardHeader
        title="Discord"
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => test.mutate()}
              disabled={test.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        {test.data ? (
          <p role="status" className={test.data.ok ? 'text-green' : 'text-red'}>
            {test.data.ok ? 'Test notification posted.' : test.data.error}
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== 'discord') : [...channels, 'discord'],
              )
            }
          />
          Send notifications to Discord
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${DC}.secret`}
            label="Webhook URL or bot token (Discord)"
            placeholder="https://discord.com/api/webhooks/…"
          />
          <label className="flex min-w-0 flex-col gap-1">
            Channel id (bot only)
            <TextKey
              rows={rows}
              editing={editing}
              path={`${DC}.channel_id`}
              label="Discord channel id"
              placeholder="empty = webhook"
              pattern={/^\d{5,25}$/}
              error="A numeric channel id."
            />
          </label>
        </div>
        <p className="max-w-[72ch] text-tx3">
          Easiest: a channel webhook (Channel settings › Integrations › Webhooks › Copy Webhook URL). With a bot, give
          its token and the id of a channel it can post to. Discord has no answer buttons: messages list the options and
          link to the item at the address under Links in messages{uiUrl ? '' : ' (set it, or messages have no link)'}.
        </p>
      </div>
    </Card>
  );
}

const SL = 'notifications.slack';

/** Slack (task VM-840): channel switch, webhook URL or bot token (+ channel id), app token for buttons, test. */
function SlackCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes('slack');
  const uiUrl = configValue(rows, editing, 'notifications.ui_url') as string | null | undefined;
  const test = useMutation({
    mutationFn: () => api.ops.testSlack({}) as Promise<{ ok: boolean; error: string | null }>,
  });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(SL) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  return (
    <Card>
      <CardHeader
        title="Slack"
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => test.mutate()}
              disabled={test.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        {test.data ? (
          <p role="status" className={test.data.ok ? 'text-green' : 'text-red'}>
            {test.data.ok ? 'Test notification posted.' : test.data.error}
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== 'slack') : [...channels, 'slack'],
              )
            }
          />
          Send notifications to Slack
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${SL}.secret`}
            label="Webhook URL or bot token (Slack)"
            placeholder="https://hooks.slack.com/services/…"
          />
          <label className="flex min-w-0 flex-col gap-1">
            Channel id (bot only)
            <TextKey
              rows={rows}
              editing={editing}
              path={`${SL}.channel_id`}
              label="Slack channel id"
              placeholder="empty = webhook"
              pattern={/^[CDG][A-Z0-9]{6,20}$/}
              error="A Slack channel id (C…)."
            />
          </label>
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${SL}.app_token_secret`}
            label="App token for answer buttons (Slack)"
            placeholder="xapp-…"
          />
        </div>
        <p className="max-w-[72ch] text-tx3">
          Easiest: an incoming webhook of your Slack app. With a bot, give its token (scope chat:write), invite it to
          the channel and enter the channel id. Answer buttons need the app&apos;s app-level token (scope
          connections:write) with Socket Mode and Interactivity on: presses reach VibeMachine over Slack&apos;s
          connection, no public address needed. Without it messages list the options and link to the item
          {uiUrl ? '' : ' (set the address under Links in messages, or messages have no link)'}.
        </p>
      </div>
    </Card>
  );
}

const MX = 'notifications.matrix';

/** Matrix (task VM-840): channel switch, homeserver, access token, room, test. No answer buttons. */
function MatrixCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes('matrix');
  const test = useMutation({
    mutationFn: () => api.ops.testMatrix({}) as Promise<{ ok: boolean; error: string | null }>,
  });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(MX) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  return (
    <Card>
      <CardHeader
        title="Matrix"
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => test.mutate()}
              disabled={test.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        {test.data ? (
          <p role="status" className={test.data.ok ? 'text-green' : 'text-red'}>
            {test.data.ok ? 'Test notification posted.' : test.data.error}
          </p>
        ) : test.error ? (
          <p className="text-red">{errorMessage(test.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== 'matrix') : [...channels, 'matrix'],
              )
            }
          />
          Send notifications to Matrix
        </label>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex min-w-0 flex-col gap-1">
            Homeserver
            <TextKey
              rows={rows}
              editing={editing}
              path={`${MX}.homeserver`}
              label="Matrix homeserver"
              placeholder="https://matrix.example.com"
              pattern={/^https?:\/\/\S+$/}
              error="An http(s) address."
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            Room
            <TextKey
              rows={rows}
              editing={editing}
              path={`${MX}.room`}
              label="Matrix room"
              placeholder="#vibemachine:example.com"
              pattern={/^[!#][^:\s]{1,200}:\S{1,250}$/}
              error="A room id (!id:server) or alias (#name:server)."
            />
          </label>
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${MX}.token_secret`}
            label="Access token (Matrix)"
            placeholder="syt_…"
          />
        </div>
        <p className="max-w-[72ch] text-tx3">
          Use a dedicated account: invite it to the room and accept, then store its access token. Matrix has no answer
          buttons: messages list the options and link to the item.
        </p>
      </div>
    </Card>
  );
}

const EM = 'notifications.smtp';
const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/;

/** A comma-separated list of addresses staged as an array (email recipients, VM-841). */
function ListKey({
  rows,
  editing,
  path,
  label,
  placeholder,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  path: string;
  label: string;
  placeholder: string;
}) {
  const current = (configValue(rows, editing, path) as string[] | undefined) ?? [];
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? current.join(', ');
  const parts = shown
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const valid = parts.every((x) => EMAIL.test(x)) && parts.length <= 20;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <input
        aria-label={label}
        value={shown}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          const next = e.target.value
            .split(/[,;\s]+/)
            .map((x) => x.trim())
            .filter(Boolean);
          if (next.every((x) => EMAIL.test(x)) && next.length <= 20) stageValue(rows, editing, path, next);
        }}
        onBlur={() => setText(null)}
        className={`min-h-9 w-full rounded-md border bg-bg px-2.5 font-mono text-[13px] text-tx outline-none focus:border-ac max-md:min-h-11 ${
          valid ? 'border-bd' : 'border-red'
        }`}
      />
      {valid ? null : <span className="text-[12px] text-red">Email addresses, separated by commas (at most 20).</span>}
    </div>
  );
}

/** Shared header and switch of a deliver-only channel card (Email, Webhook). */
function ChannelCardHead({
  rows,
  editing,
  channel,
  title,
  prefix,
  test,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  channel: string;
  title: string;
  prefix: string;
  test: () => Promise<{ ok: boolean; error: string | null }>;
}) {
  const channels = (configValue(rows, editing, 'notifications.channels') as string[] | undefined) ?? [];
  const on = channels.includes(channel);
  const run = useMutation({ mutationFn: test });
  const pending = [...editing.pending.keys()].some(
    (k) => k.startsWith(prefix) || k === 'notifications.channels' || k === 'notifications.ui_url',
  );
  return (
    <>
      <CardHeader
        title={title}
        right={
          <span className="flex items-center gap-2">
            {on ? <Pill tone="green">on</Pill> : <Pill tone="tx3">off</Pill>}
            <Button
              onClick={() => run.mutate()}
              disabled={run.isPending || pending}
              title={pending ? 'Save first' : undefined}
            >
              <Send size={14} aria-hidden="true" /> Send test
            </Button>
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 pt-3 text-[12px] text-tx2">
        {run.data ? (
          <p role="status" className={run.data.ok ? 'text-green' : 'text-red'}>
            {run.data.ok ? 'Test notification sent.' : run.data.error}
          </p>
        ) : run.error ? (
          <p className="text-red">{errorMessage(run.error)}</p>
        ) : null}
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={on}
            onChange={() =>
              stageValue(
                rows,
                editing,
                'notifications.channels',
                on ? channels.filter((c) => c !== channel) : [...channels, channel],
              )
            }
          />
          Send notifications {channel === 'smtp' ? 'by email' : 'to the webhook'}
        </label>
      </div>
    </>
  );
}

/** Email (task VM-841): server, connection security, login, sender, recipients, test. */
function EmailCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const security = configValue(rows, editing, `${EM}.security`) as string | null | undefined;
  const selfSigned = configValue(rows, editing, `${EM}.allow_self_signed`) === true;
  return (
    <Card>
      <ChannelCardHead
        rows={rows}
        editing={editing}
        channel="smtp"
        title="Email"
        prefix={EM}
        test={() => api.ops.testSmtp({}) as Promise<{ ok: boolean; error: string | null }>}
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex min-w-0 flex-col gap-1">
            Server
            <TextKey
              rows={rows}
              editing={editing}
              path={`${EM}.server`}
              label="Email server"
              placeholder="smtp://mail.example.com:587"
              pattern={/^smtps?:\/\/[^\s/:]+(?::\d{1,5})?\/?$/}
              error="smtp://host[:port] or smtps://host[:port]."
            />
          </label>
          <div className="flex min-w-0 flex-col gap-1">
            Connection security
            <Segmented
              label="Email connection security"
              options={['auto', 'starttls', 'tls', 'none'] as const}
              labels={{ auto: 'From address', starttls: 'STARTTLS', tls: 'TLS', none: 'None' }}
              value={(security ?? 'auto') as 'auto' | 'starttls' | 'tls' | 'none'}
              onChange={(v) => stageValue(rows, editing, `${EM}.security`, v === 'auto' ? null : v)}
            />
          </div>
          <label className="flex min-w-0 flex-col gap-1">
            Login
            <TextKey
              rows={rows}
              editing={editing}
              path={`${EM}.username`}
              label="Email login"
              placeholder="empty = no login"
              pattern={/^\S{1,200}$/}
              error="A user name without spaces."
            />
          </label>
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${EM}.password_secret`}
            label="Password (Email)"
            placeholder="app password"
          />
          <label className="flex min-w-0 flex-col gap-1">
            Sender
            <TextKey
              rows={rows}
              editing={editing}
              path={`${EM}.from`}
              label="Email sender"
              placeholder="vibemachine@example.com"
              pattern={EMAIL}
              error="An email address."
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            Recipients
            <ListKey
              rows={rows}
              editing={editing}
              path={`${EM}.to`}
              label="Email recipients"
              placeholder="you@example.com, team@example.com"
            />
          </label>
        </div>
        <label className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
          <input
            type="checkbox"
            className="size-4 accent-[var(--ac)]"
            checked={selfSigned}
            onChange={() => stageValue(rows, editing, `${EM}.allow_self_signed`, !selfSigned)}
          />
          Accept a self-signed server certificate
        </label>
        {security === 'none' ? (
          <p role="note" className="rounded-md border border-yellow/40 bg-yellow/10 px-3 py-2 text-yellow">
            No encryption: the login and every message travel in clear text. Only for a relay on this machine or
            network.
          </p>
        ) : null}
        <p className="max-w-[72ch] text-tx3">
          smtp:// uses STARTTLS (port 587 by default), smtps:// TLS from the start (465). Many providers need an app
          password. Send test delivers a message to every recipient; Test on the integration only checks the login and
          addresses. Email has no answer buttons: messages list the options and link to the item.
        </p>
      </div>
    </Card>
  );
}

const WH = 'notifications.webhook';

/** Signed webhook (task VM-841): receiver URL, signing secret, test. */
function WebhookCard({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  return (
    <Card>
      <ChannelCardHead
        rows={rows}
        editing={editing}
        channel="webhook"
        title="Webhook"
        prefix={WH}
        test={() => api.ops.testWebhook({}) as Promise<{ ok: boolean; error: string | null }>}
      />
      <div className="flex flex-col gap-3 px-4 py-3 text-[12px] text-tx2">
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <label className="flex min-w-0 flex-col gap-1">
            Receiver URL
            <TextKey
              rows={rows}
              editing={editing}
              path={`${WH}.url`}
              label="Webhook receiver"
              placeholder="https://hooks.example.com/vibemachine"
              pattern={/^https?:\/\/\S+$/}
              error="An http(s) address."
            />
          </label>
          <SecretSetting
            rows={rows}
            editing={editing}
            path={`${WH}.secret`}
            label="Signing secret (Webhook)"
            placeholder="at least 16 characters"
          />
        </div>
        <p className="max-w-[72ch] text-tx3">
          Every routed notification is POSTed as JSON (event, delivery, title, body, urgency, url, options) with{' '}
          <span className="font-mono">X-VibeMachine-Signature: sha256=HMAC(secret, timestamp.body)</span> and{' '}
          <span className="font-mono">X-VibeMachine-Timestamp</span>. Verify both before trusting a delivery; failed
          deliveries are retried twice with the same delivery id.
        </p>
      </div>
    </Card>
  );
}

/**
 * Settings › Notifications (task VM-1038): global behaviour only — routing, approvals from notifications and the link
 * target. The channels themselves (web push devices, Telegram, ntfy, Discord) are under Integrations › Notifications.
 */
export function NotificationsSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card>
        <p className="max-w-[calc(72ch+2rem)] px-4 py-3 text-[13px] text-tx2">
          Channels (web push devices, Telegram, ntfy, Discord, Slack, Matrix, email, webhook) are set up under{' '}
          <Link to="/integrations/notifications" className="text-blue hover:underline">
            Integrations › Notifications
          </Link>
          . Here: which events go to which channel, approvals from notifications and the link they open.
        </p>
      </Card>
      <RoutingCard rows={rows} editing={editing} />
      <ApprovalsCard rows={rows} editing={editing} />
      <LinksCard rows={rows} editing={editing} />
    </div>
  );
}

/** Integrations › Notifications (task VM-1038): the delivery channels — web push, Telegram, ntfy, Discord, Slack, Matrix. */
export function NotificationChannels({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <WebPushCard />
      <TelegramCard rows={rows} editing={editing} />
      <NtfyCard rows={rows} editing={editing} />
      <DiscordCard rows={rows} editing={editing} />
      <SlackCard rows={rows} editing={editing} />
      <MatrixCard rows={rows} editing={editing} />
      <EmailCard rows={rows} editing={editing} />
      <WebhookCard rows={rows} editing={editing} />
    </div>
  );
}

/**
 * A secret-name setting edited with the shared SecretField (inline secrets, task VM-67): a pasted value is staged as
 * `{"value"}` and stored in the vault by the master on Save; a picked secret is staged as its name; Remove clears it.
 */
export function SecretSetting({
  rows,
  editing,
  path,
  label,
  placeholder,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  path: string;
  label: string;
  placeholder: string;
}) {
  const stored = rows.find((r) => r.path === path)?.value;
  const current = typeof stored === 'string' && stored ? stored : null;
  const staged = editing.pending.get(path);
  const value: SecretInput | null =
    staged?.kind === 'set' && staged.value !== null && typeof staged.value === 'object'
      ? (staged.value as SecretInput)
      : staged?.kind === 'set' && typeof staged.value === 'string'
        ? { secret: staged.value }
        : null;
  const cleared = staged?.kind === 'set' && staged.value === null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <SecretField
        label={label}
        current={cleared ? null : current}
        value={value}
        placeholder={placeholder}
        onChange={(v) => {
          if (v === null) editing.undo(path);
          else stageValue(rows, editing, path, typeof v === 'string' ? v : 'secret' in v ? v.secret : v);
        }}
      />
      {current && !cleared ? (
        <span>
          <Button
            onClick={() => stageValue(rows, editing, path, null)}
          >{`Remove ${label.split(' (')[0]!.toLowerCase()}`}</Button>
        </span>
      ) : cleared ? (
        <span className="text-[12px] text-tx3">Removed on save (the vault secret stays; Settings › Secrets).</span>
      ) : null}
    </div>
  );
}
