import type { IntegrationEvents } from '@vibem/shared';
import { ago, clock, fullTime } from '../../ui/format.js';
import { branchListsText, budgetText, budgetTone, eventsText, webhookText } from './model.js';

const TONE_TEXT: Partial<Record<string, string>> = {
  red: 'text-red',
  yellow: 'text-yellow',
  tx2: 'text-tx2',
  tx3: 'text-tx3',
};

/**
 * How a git integration gets its changes and its API budget (VM-859): two rows of a card's `<dl>` (webhooks or the
 * poll interval with the last poll, and the remaining rate limit, yellow when low), plus the last poll error.
 */
export function EventsRows({ events: e }: { events: IntegrationEvents }) {
  const budget = budgetText(e.rate_limit, clock);
  const cut = branchListsText(e);
  const hooks = webhookText(e, (iso) => ago(iso));
  const tip = [
    e.last_poll_at ? `last poll ${fullTime(e.last_poll_at)}` : null,
    e.next_poll_at ? `next ${fullTime(e.next_poll_at)}` : null,
    e.last_webhook_at ? `last webhook ${fullTime(e.last_webhook_at)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <dt className="text-tx3">Events</dt>
      <dd className="min-w-0 text-tx2 [overflow-wrap:anywhere]" title={tip || undefined}>
        {eventsText(e)}
        {e.last_error ? <span className="block text-yellow">{e.last_error}</span> : null}
        {cut ? <span className="block text-yellow">{cut}</span> : null}
      </dd>
      {hooks ? (
        <>
          <dt className="text-tx3">Webhooks</dt>
          <dd className={`min-w-0 [overflow-wrap:anywhere] ${TONE_TEXT[hooks.tone]}`} data-testid="webhook-line">
            {hooks.text}
          </dd>
        </>
      ) : null}
      {budget && e.rate_limit ? (
        <>
          <dt className="text-tx3">API budget</dt>
          <dd
            className={`min-w-0 [overflow-wrap:anywhere] ${TONE_TEXT[budgetTone(e.rate_limit)]}`}
            title={`reported ${fullTime(e.rate_limit.observed_at)}`}
          >
            {budget}
            {e.rate_limit.low ? ' · polling waits for the reset' : ''}
          </dd>
        </>
      ) : null}
    </>
  );
}
