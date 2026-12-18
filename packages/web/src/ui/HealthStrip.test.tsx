// Dashboard status strip (VM-1760): one line per open health cause, most urgent first, with its counter and times.
import type { InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { HealthStrip, healthStatuses, statusFacts } from './HealthStrip.js';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');

function item(over: Partial<InboxItem>): InboxItem {
  return {
    id: '01M9AAAAAAAAAAAAAAAAAAAAAA',
    type: 'health',
    status: 'open',
    urgency: 'normal',
    project_id: null,
    title: 't',
    context: 'facts',
    created_at: '2026-12-14T10:00:00.000Z',
    ...over,
  } as InboxItem;
}

const limit = item({
  id: '01M9AAAAAAAAAAAAAAAAAAAAA1',
  title: 'Runs wait for claude usage limits (3×)',
  urgency: 'low',
  created_at: '2026-12-12T08:00:00.000Z',
  context: 'wait\n\n<!-- vibem-episode 3 2026-12-14T10:00:00.000Z - 2026-12-14T11:56:00.000Z -->',
});
const stuck = item({
  id: '01M9AAAAAAAAAAAAAAAAAAAAA2',
  title: 'Runs cannot start in Shop',
  urgency: 'urgent',
  project_id: 'P1',
  created_at: '2026-12-14T11:30:00.000Z',
});

describe('healthStatuses / statusFacts (VM-1760)', () => {
  it('open health items only, most urgent first; counter and last seen from the episode', () => {
    const list = healthStatuses([limit, stuck, item({ type: 'question' }), item({ status: 'resolved' })]);
    expect(list.map((s) => [s.title, s.count])).toEqual([
      ['Runs cannot start in Shop', 1],
      ['Runs wait for claude usage limits', 3],
    ]);
    expect(statusFacts(list[0]!, NOW)).toBe('for 30 min');
    expect(statusFacts(list[1]!, NOW)).toMatch(/^for 2 h · 3× since .+ · seen 4 min ago$/);
  });

  it('renders one link per cause with the project; nothing without an open cause', () => {
    const html = renderToString(
      <StaticRouter location="/">
        <HealthStrip
          items={[limit, stuck]}
          projectRef={(id) => (id === 'P1' ? { slug: 'shop', name: 'Shop' } : undefined)}
          now={NOW}
        />
      </StaticRouter>,
    );
    expect(html).toContain('Status · 2 open causes');
    expect(html).toContain('href="/inbox?item=01M9AAAAAAAAAAAAAAAAAAAAA2"');
    // The project is a link of its own beside the cause's row link (VM-2163).
    expect(html).toMatch(
      /<a [^>]*data-entity="project" href="\/projects\/shop"[^>]*>Shop<\/a> · <!-- -->for 30 min|>Shop<\/a> · for 30 min/,
    );
    expect(html).not.toContain('(3×)');
    const none = renderToString(
      <StaticRouter location="/">
        <HealthStrip items={[item({ type: 'question' })]} projectRef={() => undefined} now={NOW} />
      </StaticRouter>,
    );
    expect(none).toBe('');
  });
});
