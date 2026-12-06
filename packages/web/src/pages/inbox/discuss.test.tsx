import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DiscussPanel, SuggestionStrip } from './DiscussPanel.js';
import { awaitingReply, controllerName, isDiscussed, suggestionView, threadView } from './discuss.js';

const at = '2026-12-06T14:02:11.000Z';
const item: InboxItem = {
  id: '01JITEM0000000000000000001',
  version: 1,
  project_id: '01JPROJ0000000000000000001',
  type: 'question',
  title: 'Which webhook signing secret should checkout use in prod?',
  context: '',
  options: [
    { key: 'a', label: 'Vault secret per environment' },
    { key: 'b', label: 'One shared secret for all environments' },
  ],
  default_option: 'a',
  urgency: 'normal',
  blocking: false,
  task_ids: [],
  run_id: null,
  gate: null,
  status: 'open',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: null,
  thread: [
    { by: 'owner', text: 'Discussion requested with the project controller.', at },
    { by: 'owner', text: 'Why not one shared secret?', at },
    { by: 'controller:01JPROJ0000000000000000001', text: 'A leaked dev key would verify prod events.', at },
    { by: 'controller:01JPROJ0000000000000000001', text: 'Suggested answer: Vault secret per environment', at },
  ],
  suggestion: { option: 'a', text: 'Name them STRIPE_WH_<ENV>', by: 'controller:01JPROJ0000000000000000001', at },
  created_by: 'run:x',
  created_at: at,
};

describe('discuss panel data (VM-932)', () => {
  it('names the controller, reads the thread as a conversation, knows when a reply is due', () => {
    expect(controllerName('Shop')).toBe('Shop controller');
    expect(controllerName(null)).toBe('Global controller');
    expect(isDiscussed(item)).toBe(true);
    expect(threadView(item.thread, 'Shop controller').map((e) => e.kind)).toEqual([
      'sent',
      'you',
      'controller',
      'note',
    ]);
    expect(threadView(item.thread, 'Shop controller')[0]).toMatchObject({ text: 'Card sent to the Shop controller' });
    expect(awaitingReply(item.thread)).toBe(false);
    expect(awaitingReply(item.thread.slice(0, 2))).toBe(true);
    expect(awaitingReply([...item.thread, { by: 'owner', text: 'And rotation?', at }])).toBe(true);
  });

  it('the suggestion: letter, note, recommended, Apply text; none for closed items or unknown options', () => {
    expect(suggestionView(item)).toMatchObject({
      letter: 'A',
      label: 'Vault secret per environment',
      recommended: true,
      apply: 'Apply A with the note',
      answerLabel: 'A · Vault secret per environment',
    });
    expect(suggestionView({ ...item, suggestion: { ...item.suggestion!, option: 'b', text: null } })).toMatchObject({
      apply: 'Apply B',
      recommended: false,
    });
    expect(suggestionView({ ...item, suggestion: { ...item.suggestion!, option: null } })?.apply).toBe(
      'Apply the answer',
    );
    expect(suggestionView({ ...item, status: 'answered' })).toBeNull();
    expect(suggestionView({ ...item, suggestion: { ...item.suggestion!, option: 'zz' } })).toBeNull();
  });

  it('renders the strip and the panel', () => {
    const strip = renderToString(
      <SuggestionStrip item={item} name="Shop controller" onApply={() => {}} onOpen={() => {}} />,
    );
    expect(strip).toContain('Shop controller suggests A');
    expect(strip).toContain('Apply A');
    expect(strip).toContain('Open discussion');
    const client = new QueryClient();
    client.setQueryData(['inbox', 'item', item.id], item);
    const panel = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/inbox">
          <DiscussPanel
            itemId={item.id}
            fallback={item}
            nameOf={() => 'Shop controller'}
            hrefOf={() => '/projects/shop/controller'}
            onClose={() => {}}
            onApply={() => {}}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    for (const s of [
      'Discuss',
      'Shop controller',
      'About this card · the controller sees its context, options and thread',
      'Card sent to the Shop controller',
      'Why not one shared secret?',
      'A leaked dev key would verify prod events.',
      'Suggested answer',
      'With the note: “Name them STRIPE_WH_&lt;ENV&gt;”',
      'Apply A with the note',
      'Ignore',
      'Ask or tell the controller…',
      'The controller answers the card only when you say so (or Apply) · Enter sends',
    ])
      expect(panel).toContain(s);
  });
});
