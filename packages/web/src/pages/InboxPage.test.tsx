// Inbox screen (task 67): list/detail, filters, one-tap answers on phones.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  InboxPage,
  answerDestination,
  controllersMayApprove,
  edgeTone,
  inboxItemKey,
  inboxListKey,
  isPrimaryOption,
  optionLetter,
  parseType,
  parseView,
  reloginKind,
  showsQuickOptions,
  typeTone,
} from './InboxPage.js';

const P1 = '01JPROJ0000000000000000001';
const now = new Date().toISOString();

function item(over: Partial<InboxItem>): InboxItem {
  return {
    id: '01JITEM0000000000000000001',
    version: 1,
    project_id: P1,
    type: 'question',
    title: 'Which database?',
    context: 'Line one\nLine two',
    options: [],
    default_option: null,
    urgency: 'normal',
    blocking: false,
    task_ids: [],
    run_id: null,
    gate: null,
    status: 'open',
    auto_resolve_after: null,
    auto_resolve_at: null,
    answer: null,
    thread: [],
    created_by: 'controller:x',
    created_at: now,
    ...over,
  };
}

const question = item({
  id: '01JITEM0000000000000000001',
  title: 'Which database should the shop use?',
  options: [
    { key: 'pg', label: 'PostgreSQL', description: 'Managed, more ops' },
    { key: 'sqlite', label: 'SQLite' },
  ],
  default_option: 'sqlite',
  urgency: 'urgent',
  blocking: true,
  task_ids: ['01JTASK0000000000000000001'],
});
const approval = item({
  id: '01JITEM0000000000000000002',
  type: 'approval',
  title: 'Deploy shop to production',
  gate: 'deploy',
  options: [
    { key: 'approve', label: 'Approve' },
    { key: 'reject', label: 'Reject' },
  ],
});
const proposal = item({
  id: '01JITEM0000000000000000003',
  type: 'proposal',
  title: 'Добавить тёмную тему',
  project_id: null,
});

function render(path: string, items: InboxItem[] | null, extra?: (c: QueryClient) => void) {
  const client = new QueryClient();
  client.setQueryData(PROJECTS_KEY, [{ id: P1, slug: 'shop', name: 'Shop' }]);
  if (items) client.setQueryData(inboxListKey('open', null, null), items);
  extra?.(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={path}>
        <InboxPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('inbox screen (task 67)', () => {
  it('lists items with type, urgency and blocking pills, project names and the default-option badge', () => {
    const html = render('/inbox', [question, approval, proposal]);
    expect(html).toContain('Which database should the shop use?');
    expect(html).toContain('Deploy shop to production');
    expect(html).toContain('Добавить тёмную тему');
    for (const s of ['question', 'approval', 'proposal', 'urgent', 'blocking', 'Shop', 'Global'])
      expect(html).toContain(s);
    expect(html).toContain('>default<');
    // Urgent item: red left edge; approval: orange.
    expect(html).toContain('border-left-color:var(--red)');
    expect(html).toContain('border-left-color:var(--ac)');
    // Phone quick options: approvals get two equal buttons.
    expect(html).toContain('grid grid-cols-2');
    expect(html).toContain('max-md:min-h-12');
    expect(html).toContain('Select an item');
  });

  it('header counters, view chips, type chips and the project filter are present', () => {
    const html = render('/inbox', [question, approval]);
    for (const s of ['Open', 'Answered', 'Archive', 'All types', 'owner task', 'limit', 'All projects']) {
      expect(html).toContain(s);
    }
    expect(html).toContain('<option value="global">Global</option>');
    expect(html).toContain(`<option value="${P1}">Shop</option>`);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Open</);
    expect(html).toMatch(/>2<\/span> open/);
    expect(html).toMatch(/>1<\/span> urgent/);
  });

  it('empty open inbox says agents need nothing; loading state while nothing is cached', () => {
    expect(render('/inbox', [])).toContain('Agents need nothing from you right now');
    expect(render('/inbox', null)).toContain('Loading the inbox');
    const filtered = renderToString(
      <QueryClientProvider
        client={(() => {
          const c = new QueryClient();
          c.setQueryData(inboxListKey('archive', 'limit', null), []);
          return c;
        })()}
      >
        <StaticRouter location="/inbox?view=archive&type=limit">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(filtered).toContain('Nothing here with these filters');
  });

  it('?item= deep-links the detail: context preformatted, lettered options, answer note, thread', () => {
    const withThread = { ...question, thread: [{ by: 'owner', text: 'Thinking about it', at: now }] };
    const html = render(`/inbox?item=${question.id}`, [question], (c) =>
      c.setQueryData(inboxItemKey(question.id), withThread),
    );
    expect(html).toContain('whitespace-pre-wrap');
    expect(html).toContain('Line one\nLine two');
    expect(html).toContain('Managed, more ops');
    expect(html).toMatch(/>A<\/span>/);
    expect(html).toMatch(/>B<\/span>/);
    expect(html).toContain('Answer');
    expect(html).toContain('Discuss');
    expect(html).toContain('Dismiss');
    expect(html).toContain('unblocks the 1 linked task');
    expect(html).toContain('Thinking about it');
    expect(html).toContain('Back to inbox');
  });
});

describe('inbox helpers (task 67)', () => {
  it('option letters, views and type params', () => {
    expect([0, 1, 2, 25, 26].map(optionLetter)).toEqual(['A', 'B', 'C', 'Z', '27']);
    expect([parseView(null), parseView('answered'), parseView('archive'), parseView('x')]).toEqual([
      'open',
      'answered',
      'archive',
      'open',
    ]);
    expect([parseType('approval'), parseType('nope'), parseType(null)]).toEqual(['approval', null, null]);
    expect(inboxListKey('open', null, null)[0]).toBe('inbox');
    expect(inboxItemKey('x')).toEqual(['inbox', 'item', 'x']);
  });

  it('tones: urgent red, approvals and blocked orange, questions blue, proposals yellow, limits red', () => {
    expect(typeTone('approval')).toBe('ac');
    expect(typeTone('blocked')).toBe('ac');
    expect(typeTone('question')).toBe('blue');
    expect(typeTone('proposal')).toBe('yellow');
    expect(typeTone('limit')).toBe('red');
    expect(typeTone('node')).toBe('gray');
    expect(edgeTone('question', 'urgent')).toBe('red');
    expect(edgeTone('proposal', 'normal')).toBe('yellow');
  });

  it('quick options on phones for open urgent items and approvals; primary option; answer note', () => {
    expect(showsQuickOptions(question)).toBe(true);
    expect(showsQuickOptions(approval)).toBe(true);
    expect(showsQuickOptions({ ...approval, status: 'answered' })).toBe(false);
    expect(showsQuickOptions(proposal)).toBe(false);
    expect(isPrimaryOption(approval, 'approve')).toBe(true);
    expect(isPrimaryOption(approval, 'reject')).toBe(false);
    expect(isPrimaryOption(question, 'sqlite')).toBe(true);
    expect(answerDestination(approval)).toContain('"deploy" gate action');
    expect(answerDestination({ ...approval, gate: null })).toContain('Approve marks the task done');
    // While the allow_approvals danger switch is on, the note says controllers can answer too (task 327).
    expect(answerDestination(approval, true)).toMatch(/^Controllers can answer approvals too/);
    expect(controllersMayApprove({ active: [{ switch: 'allow_approvals', project_id: null }] }, 'P')).toBe(true);
    expect(controllersMayApprove({ active: [{ switch: 'allow_approvals', project_id: 'Q' }] }, 'P')).toBe(false);
    expect(controllersMayApprove({ active: [{ switch: 'allow_security_changes', project_id: null }] }, 'P')).toBe(
      false,
    );
    expect(answerDestination({ ...question, blocking: false })).toContain('Revisit assumption');
    expect(answerDestination(proposal)).toBe('Your answer goes to the global controller.');
  });
});

describe('phone quick filters (task 384)', () => {
  it('focus parses urgent/blocking and filters the loaded items', async () => {
    const { parseFocus, matchesFocus } = await import('./InboxPage.js');
    expect(parseFocus('urgent')).toBe('urgent');
    expect(parseFocus('blocking')).toBe('blocking');
    expect(parseFocus('other')).toBeNull();
    const urgent = { urgency: 'urgent', blocking: false } as const;
    const blocking = { urgency: 'normal', blocking: true } as const;
    expect(matchesFocus(urgent as never, 'urgent')).toBe(true);
    expect(matchesFocus(blocking as never, 'urgent')).toBe(false);
    expect(matchesFocus(blocking as never, 'blocking')).toBe(true);
    expect(matchesFocus(urgent as never, null)).toBe(true);
  });
});

describe('re-login items (task 555)', () => {
  const A = '01JACCT0000000000000000001';
  const relogin = item({
    id: '01JITEM0000000000000000009',
    type: 'blocked',
    project_id: null,
    title: 'Re-login account claude-main',
    account_id: A,
    node_id: null,
  });

  it('an open item with an account shows the Re-login action with what it will do', () => {
    const html = render(`/inbox?item=${relogin.id}`, [relogin], (c) => {
      c.setQueryData(inboxItemKey(relogin.id), relogin);
      c.setQueryData(['accounts', A], {
        id: A,
        name: 'claude-main',
        provider: 'claude',
        kind: 'subscription',
        secret: 'VIBEM_ACCOUNT_CLAUDE_MAIN',
      });
    });
    expect(html).toContain('>Account<');
    expect(html).toContain('Re-login');
    expect(html).toContain('Store a fresh credential for claude-main');
  });

  it('items without an account have no Account section; Codex node logins log in on their node', () => {
    const html = render(`/inbox?item=${question.id}`, [question], (c) =>
      c.setQueryData(inboxItemKey(question.id), question),
    );
    expect(html).not.toContain('>Account<');
    expect(reloginKind({ provider: 'codex', secret: null }, '01JNODE0000000000000000001')).toBe('device');
    expect(reloginKind({ provider: 'claude', secret: 'X' }, null)).toBe('credential');
    expect(reloginKind({ provider: 'claude', secret: null }, '01JNODE0000000000000000001')).toBe('credential');
  });
});
