/**
 * Web Push on the integration core (SPEC §17.44.2, task VM-838): the built-in `webpush` notification adapter (auth
 * `none`, no URL). Device subscriptions and the VAPID keys stay the push service's (task 85); the `notify` facet sends
 * one message to every subscribed device through it — the payload the service worker shows (title, body, deep link,
 * one notification per `key`, up to two answer buttons that POST the signed answer link) — and reports the devices
 * whose subscription is gone. Test: VAPID keys readable and how many devices are subscribed.
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationTestOutcome,
  NotificationChannel,
  NotificationMessage,
  NotificationResult,
} from '@vibem/shared';

/** The web push payload of the service worker (`PushPayload` of the push service). */
export interface WebpushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  urgency: 'very-low' | 'low' | 'normal' | 'high';
  actions?: { action: string; title: string; url: string }[];
}

/** What the adapter needs from the push service (set by the app once it exists). */
export interface WebpushDeps {
  /** Sends to every subscribed device; never throws. */
  sendAll(payload: WebpushPayload): Promise<{
    sent: number;
    failed: number;
    removed: number;
    results: { id: string; status: number; error: string | null }[];
  }>;
  subscriptions(): number;
  /** The VAPID keys are readable (an error text otherwise). */
  vapid(): { ok: true } | { ok: false; error: string };
}

/** Browsers show at most two action buttons. */
const MAX_ACTIONS = 2;

export function webpushChannel(deps: WebpushDeps): NotificationChannel {
  return {
    name: 'webpush',
    capabilities: { actions: true, urgentBypass: true, maxBodyChars: 1000 },
    async send(m: NotificationMessage): Promise<NotificationResult> {
      const actions = (m.actions ?? [])
        .filter((a): a is { id: string; label: string; url: string } => !!a.url)
        .slice(0, MAX_ACTIONS)
        .map((a) => ({ action: `answer-${a.id}`, title: a.label.slice(0, 40), url: a.url }));
      const r = await deps.sendAll({
        title: m.title,
        body: m.body.slice(0, 1000),
        url: m.url ?? '/',
        tag: m.key,
        urgency: m.urgency,
        ...(actions.length ? { actions } : {}),
      });
      return {
        delivered: r.sent,
        failed: r.failed,
        expired: r.results.filter((x) => x.status === 404 || x.status === 410).map((x) => x.id),
      };
    },
  };
}

export class WebpushIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'webpush';
  readonly kinds: readonly IntegrationKind[] = ['notify'];
  readonly authMethods = ['none'] as const;
  readonly capabilities = { dryRun: false };
  readonly needsUrl = false;
  readonly facets = {
    notify: (): NotificationChannel => webpushChannel(this.need()),
  };

  /** `deps`: the push service, looked up per call (undefined until the app has one). */
  constructor(private readonly deps: () => WebpushDeps | undefined) {}

  private need(): WebpushDeps {
    const d = this.deps();
    if (!d) throw new Error('web push is not available on this master');
    return d;
  }

  private caps(d: WebpushDeps): IntegrationCapability[] {
    const n = d.subscriptions();
    const devices = n === 0 ? 'no device subscribed yet (Settings › Notifications on a phone or browser)' : null;
    return [
      { name: 'send', ok: n > 0, missing_scopes: [], detail: devices },
      { name: 'actions', ok: true, missing_scopes: [], detail: 'up to two answer buttons' },
      { name: 'two_way', ok: false, missing_scopes: [], detail: 'answers come through buttons and the UI' },
      { name: 'attachments', ok: false, missing_scopes: [], detail: 'not sent by VibeMachine' },
    ];
  }

  detect(): Promise<readonly IntegrationCapability[]> {
    const d = this.deps();
    if (!d) return Promise.reject(new Error('web push is not available on this master'));
    return Promise.resolve(this.caps(d));
  }

  test(): Promise<IntegrationTestOutcome> {
    const d = this.deps();
    if (!d) {
      return Promise.resolve({
        ok: false,
        reachable: false,
        capabilities: [],
        error: 'web push is not available on this master',
      });
    }
    const v = d.vapid();
    if (!v.ok) return Promise.resolve({ ok: false, reachable: true, capabilities: [], error: v.error.slice(0, 300) });
    const n = d.subscriptions();
    return Promise.resolve({
      ok: true,
      reachable: true,
      version: null,
      identity: `${n} device${n === 1 ? '' : 's'}`,
      capabilities: this.caps(d),
      error: null,
    });
  }

  health(): Promise<IntegrationHealthOutcome> {
    const d = this.deps();
    if (!d) return Promise.resolve({ ok: false, error: 'web push is not available on this master' });
    const v = d.vapid();
    return Promise.resolve(v.ok ? { ok: true } : { ok: false, error: v.error.slice(0, 300) });
  }
}
