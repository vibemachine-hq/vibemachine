// Inbox screen (task 67): list/detail, filters, one-tap answers on phones.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../lib/api.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  InboxPage,
  emptyViewText,
  INBOX_HISTORY_PAGE,
  fetchList,
  inboxProject,
  inScope,
  answerDestination,
  controllersMayApprove,
  inboxItemKey,
  isMissingInboxItem,
  inboxListKey,
  isPrimaryOption,
  isMasterUpdateItem,
  isUpdateDigest,
  optionClick,
  optionLetter,
  showsAnswerButton,
  parseCause,
  parseType,
  parseView,
  passes,
  reloginKind,
  similarOpen,
  checkPrefix,
  autoResolveLead,
  withoutScreenshotLinks,
} from './InboxPage.js';
import { edgeTone, healthOutcome, typeLabel, typeTone, untilText } from './inbox/ItemCard.js';
import { PROVISION_KEYS } from './provisions/provisionModel.js';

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
  if (items) client.setQueryData(inboxListKey('open', null, null), { items, more: false });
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
  it('a list that did not load shows no counts in the header or on any chip (VM-2087)', () => {
    const loading = render('/inbox', null);
    expect(loading).toContain('data-testid="count-unknown"');
    expect(loading).not.toContain('data-testid="count-needs"');
    expect(loading).not.toMatch(/font-mono text-tx3">0</);
    const failed = render('/inbox', null, (c) => {
      // An errored query stays errored on mount (the page's own Retry asks again).
      c.setQueryDefaults(inboxListKey('open', null, null, 1), { retryOnMount: false });
      c.getQueryCache()
        .build(c, { queryKey: inboxListKey('open', null, null, 1) })
        .setState({ status: 'error', error: new Error('Permission denied.'), fetchStatus: 'idle' });
    });
    expect(failed).toContain('Could not load the inbox</span>');
    expect(failed).toContain('Retry');
    expect(failed).not.toMatch(/font-mono text-tx3">0</);
  });

  it('recognizes stale and malformed deep links as missing inbox items', () => {
    expect(isMissingInboxItem(new ApiError(404, 'not_found', 'inbox item not found'))).toBe(true);
    expect(isMissingInboxItem(new ApiError(400, 'invalid_id', 'invalid id'))).toBe(true);
    expect(isMissingInboxItem(new ApiError(500, 'internal', 'internal error'))).toBe(false);
  });

  it('lists items with type, urgency and blocking pills, project names and the default-option badge', () => {
    const html = render('/inbox', [question, approval, proposal]);
    expect(html).toContain('Which database should the shop use?');
    expect(html).toContain('Deploy shop to production');
    expect(html).toContain('Добавить тёмную тему');
    for (const s of ['question', 'approval', 'proposal', 'urgent', 'blocking', 'Shop', 'Platform'])
      expect(html).toContain(s);
    // One-click answers (VM-930): the default (= recommended) option carries the star.
    expect(html).toMatch(/data-answer-key="sqlite" data-answer-index="2" data-recommended=""/);
    expect(html).toContain('Recommended');
    // Urgent item: red left edge; approval: orange.
    expect(html).toContain('border-left-color:var(--red)');
    expect(html).toContain('border-left-color:var(--ac)');
    // Approve / Reject… on the card itself; on phones two equal 44 px buttons.
    expect(html).toMatch(/data-answer-key="approve"[^>]*data-positive=""/);
    expect(html).toContain('Reject…');
    expect(html).toContain('max-md:grid-cols-2');
    expect(html).toContain('max-md:min-h-11');
    // Grouped by project (VM-929): Shop first, global items under Platform last.
    expect(html.indexOf('aria-label="Project Shop"')).toBeLessThan(html.indexOf('aria-label="Project Platform"'));
    expect(html).toContain('aria-label="Not tied to a task"');
    expect(html).toContain('aria-label="Not tied to a project"');
  });

  it('a task with one item is one card that names the task; the row comes with the second item (VM-2760)', () => {
    const task = { id: '01JTASK0000000000000000001', key: 'SHO-1', title: 'Checkout', status: 'ready' as const };
    const one = { ...question, tasks: [task] };
    const lone = render('/inbox', [one]);
    expect(lone).toContain('data-testid="card-task"');
    expect(lone).not.toContain('aria-controls="inbox-task-');
    const two = render('/inbox', [one, { ...one, id: '01JITEM000000000000000000X' }]);
    expect(two).not.toContain('data-testid="card-task"');
    expect(two.match(/aria-controls="inbox-task-/g)).toHaveLength(1);
    expect(two).not.toContain('· oldest');
  });

  it('a closed digest is its title and Open: no chips, no options (VM-2760)', () => {
    const ref = { id: 'x', title: 'Which region?', type: 'question', status: 'open', answer: null };
    const digest = item({
      id: '01JITEM000000000000000000Y',
      type: 'digest',
      title: 'Morning digest',
      options: [{ key: 'read', label: 'Read' }],
      default_option: 'read',
      refs: [{ ...ref, answered_by: null, answered_at: null }] as unknown as NonNullable<InboxItem['refs']>,
    });
    const html = render('/inbox', [digest]);
    expect(html).toMatch(/>Open<\/button>/);
    expect(html).not.toContain('data-testid="inbox-refs"');
    expect(html).not.toContain('data-testid="option-line"');
    const open = render(`/inbox?item=${digest.id}`, [digest], (c) => c.setQueryData(inboxItemKey(digest.id), digest));
    expect(open).toContain('data-testid="inbox-refs"');
  });

  it('a card naming other inbox items shows each one’s live status as a chip (VM-1074)', () => {
    const html = render('/inbox', [
      item({
        context: 'AC1 waits on 01M96CYM1QX3V5B7N9P2R4T6W8.',
        refs: [
          {
            id: '01M96CYM1QX3V5B7N9P2R4T6W8',
            title: 'Which signing secret?',
            type: 'question',
            status: 'answered',
            answer: 'b (One shared secret)',
            answered_by: 'owner',
            answered_at: '2026-12-06T20:24:00.000Z',
          },
          {
            id: '01M96K1DCQ0000000000000000',
            title: 'Which region?',
            type: 'question',
            status: 'open',
            answer: null,
            answered_by: null,
            answered_at: null,
          },
        ],
      }),
    ]);
    expect(html).toContain('data-testid="inbox-refs"');
    expect(html).toMatch(
      /data-inbox-ref="01M96CYM1QX3V5B7N9P2R4T6W8"[^>]*title="[^"]*answered b \(One shared secret\) by owner/,
    );
    // Each chip names its item by title, not by an id prefix the digest's items share (VM-1246).
    expect(html).not.toContain('01M96CYM1Q…');
    expect(html).toMatch(/data-inbox-ref="01M96K1DCQ0000000000000000"[^>]*>.*?Which region\?/);
    expect(html).toContain('answered b (One shared secret)');
    expect(html).toContain('still open');
    expect(html).toContain('border-color:var(--green)');
    expect(html).toContain('border-color:var(--yellow)');
  });

  it('header counters, the toolbar, type chips and the project filter are present (VM-929)', () => {
    const html = render('/inbox', [question, approval]);
    for (const s of [
      'Open',
      'Answered',
      'Archive',
      'To answer',
      'FYI',
      'Questions',
      'Approvals',
      'All projects',
      'Most urgent first',
    ]) {
      expect(html).toContain(s);
    }
    // Only types with items have a chip (VM-2760).
    for (const s of ['Owner checks', 'Limits', 'Health'])
      expect(html).not.toMatch(new RegExp(`<button[^>]*aria-pressed[^>]*>(?:(?!<\\/button>).)*${s}`));
    expect(html).toContain('<option value="global">Platform</option>');
    expect(html).toContain('<option value="shop">Shop</option>');
    expect(html).toMatch(/aria-checked="true"[^>]*><span[^>]*>All/);
    expect(html).toMatch(/>2<\/span> to answer/);
    expect(html).toMatch(/>1<\/span> urgent/);
    // VM-2080: the count says what it holds, not 'need you' (Needs me also counts health, nodes and agent decisions).
    expect(html).not.toContain(' need you');
    expect(html).toContain(
      'title="Questions, approvals, proposals, blocked tasks, owner checks and limits waiting for',
    );
  });

  it('Needs me / FYI and type filters come from the URL, old ?view=archive links still pick the status', () => {
    const health = item({
      id: '01JITEM0000000000000000009',
      type: 'health',
      title: 'Disk 92 % full',
      project_id: null,
    });
    const fyi = render('/inbox?view=fyi', [question, health]);
    expect(fyi).toContain('Disk 92 % full');
    expect(fyi).not.toContain('Which database should the shop use?');
    const needs = render('/inbox?view=needs', [question, health]);
    expect(needs).not.toContain('Disk 92 % full');
    expect(needs).toContain('Which database should the shop use?');
    const archive = renderToString(
      <QueryClientProvider
        client={(() => {
          const c = new QueryClient();
          c.setQueryData(inboxListKey('archive', null, null), { items: [], more: false });
          return c;
        })()}
      >
        <StaticRouter location="/inbox?view=archive">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(archive).toMatch(/<option value="archive" selected="">Archive<\/option>/);
    // The select says it; no "Showing Archive" line (VM-2760).
    expect(archive).not.toContain('aria-label="Active filters"');
  });

  it('empty open inbox says agents need nothing; loading state while nothing is cached', () => {
    const empty = render('/inbox', []);
    expect(empty).toContain('Agents need nothing from you right now');
    // Nothing to count, sort or filter (VM-2742); the status leads to the answered and archived items.
    for (const gone of ['data-testid="count-needs"', 'aria-label="Show"', 'aria-label="Project"', 'aria-label="Sort"'])
      expect(empty).not.toContain(gone);
    expect(empty).toContain('aria-label="Status"');
    expect(render('/inbox?view=needs', [])).toContain('aria-label="Show"');
    expect(render('/inbox', null)).toContain('Loading the inbox');
    const filtered = renderToString(
      <QueryClientProvider
        client={(() => {
          const c = new QueryClient();
          c.setQueryData(inboxListKey('archive', 'limit', null), { items: [], more: false });
          return c;
        })()}
      >
        <StaticRouter location="/inbox?view=archive&type=limit">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    // Says which items and offers the way back (VM-1246).
    expect(filtered).toContain('No archived items with these filters.');
    expect(filtered).toContain('Show open items');
    expect(emptyViewText('answered', false)).toBe(
      'Nothing answered yet: items you or a controller answer move here, with the answer.',
    );
    expect(emptyViewText('archive', false)).toBe('Nothing archived yet: resolved and expired items move here.');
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
    // An option click answers (VM-210): no Answer button until a note is typed (a free-text answer).
    expect(html).not.toContain('data-testid="answer-button"');
    expect(html).toContain('Click an option to answer right away.');
    expect(html).toContain('An option sends it with your note');
    expect(html).toContain('Discuss');
    expect(html).toContain('Dismiss');
    expect(html).toContain('unblocks the 1 linked task');
    expect(html).toContain('Thinking about it');
    // Expanded in place (VM-929): the ring and a Collapse button, no separate detail pane.
    expect(html).toContain('data-testid="inbox-expanded"');
    expect(html).toContain('Collapse the card');
  });

  it('an auto-resolve time on another day shows its date, today only the clock (VM-612)', () => {
    const t0 = Date.parse('2026-12-03T12:15:00Z');
    expect(autoResolveLead('question', '2026-12-04T11:57:00Z', t0)).toBe('auto-answers ');
    expect(autoResolveLead('question', '2026-12-03T15:00:00Z', t0)).toBe('auto-answers at ');
    // Nothing answers an item without options (a one-shot health report).
    expect(autoResolveLead('health', '2026-12-03T15:00:00Z', t0, 'expert', false)).toBe('resolves itself at ');
    expect(autoResolveLead('assumption', '2026-12-05T10:57:00Z', t0)).toBe('confirms itself ');
    const tomorrow = new Date(Date.now() + 86_400_000);
    const digest = { ...question, auto_resolve_after: 1440, auto_resolve_at: tomorrow.toISOString() };
    const html = render(`/inbox?item=${question.id}`, [digest], (c) =>
      c.setQueryData(inboxItemKey(question.id), digest),
    );
    const day = tomorrow.toLocaleString('en-GB', { day: 'numeric', month: 'short' });
    expect(html).toContain(`auto-answers <span class="font-mono text-tx2">${day}, `);
    expect(html).not.toContain('auto-answers at');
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

  it('the morning digest (VM-200) is calm information with a chip of its own', () => {
    expect(typeTone('digest')).toBe('blue');
    expect(edgeTone('digest', 'low')).toBe('blue');
    expect(typeLabel('digest')).toBe('morning digest');
    expect(parseType('digest')).toBe('digest');
  });

  it('updates (VM-486) are calm: blue, labelled Updates, a chip of their own; health stays red', () => {
    expect(typeTone('update')).toBe('blue');
    expect(edgeTone('update', 'low')).toBe('blue');
    expect(typeLabel('update')).toBe('updates');
    expect(typeTone('health')).toBe('red');
    expect(parseType('update')).toBe('update');
    const digest = {
      type: 'update',
      status: 'open',
      dedup_key: 'updates',
      context: 'Tools (…):\n- claude 1 → 2 on pi: `vibem tool update claude --node pi --version 2`',
    } as const;
    expect(isUpdateDigest(digest)).toBe(true);
    expect(isUpdateDigest({ ...digest, context: 'Nodes:\n- pi: 3 OS updates' })).toBe(false); // nothing to apply
    expect(isUpdateDigest({ ...digest, status: 'resolved' })).toBe(false);
    expect(isUpdateDigest({ ...digest, dedup_key: 'updates-applied:2026-12-02' })).toBe(false);
    // A newer master release in the digest (VM-2125: Skip this version).
    const master = {
      ...digest,
      context: 'VibeMachine v0.4.0 → v0.5.0 (channel stable, published 2026-12-08).\nInstall it …',
    };
    expect(isMasterUpdateItem(master)).toBe(true);
    expect(isMasterUpdateItem(digest)).toBe(false);
    expect(isMasterUpdateItem({ ...master, status: 'resolved' })).toBe(false);
  });

  it('primary option; answer note', () => {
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
    expect(answerDestination(proposal)).toBe('Your answer goes to the Controller.');
    // A design review (VM-218) runs no gate action: Approve lets the implementation start.
    expect(answerDestination({ ...approval, gate: 'design' })).toMatch(/^Approve marks the design done/);
    expect(answerDestination({ ...approval, gate: 'design' })).toContain('Request changes sends it back');
    // A blocked mirror push (VM-869): owner only even with the danger switch, and the four actions explained.
    expect(answerDestination({ ...approval, gate: 'mirror_scan' }, true)).toMatch(
      /^Only you can answer this\. Fix and retry/,
    );
  });

  it('design screenshots: only viewable screenshots, desktop before phone (VM-218)', async () => {
    const { designShots } = await import('./DesignScreens.js');
    const a = (id: string, name: string, kind = 'screenshot', mime = 'image/png') =>
      ({ id, name, kind, mime }) as never;
    expect(
      designShots([
        a('3', 'usage-390.png'),
        a('1', 'usage-1280.png'),
        a('2', 'README.md', 'file', 'text/markdown'),
      ]).map((x: { id: string }) => x.id),
    ).toEqual(['1', '3']);
  });
});

describe('type chips', () => {
  it('no chip holds another button: a press anywhere on Owner checks filters (VM-2678)', () => {
    // A chosen type keeps its chip without items (VM-2760).
    const html = render('/inbox?type=owner_task', [question]);
    const chips = html.match(/<button[^>]*aria-pressed="[^"]*"[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const owner = chips.find((c) => c.includes('Owner checks'));
    expect(owner).toContain('title="An owner check asks you to confirm');
    for (const c of chips) expect(c.match(/<button/g)).toHaveLength(1);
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
    expect(html).toMatch(/Store a fresh credential for(<!-- -->)? <a /);
    // The account is a link to its page (VM-2160).
    expect(html).toMatch(
      /<a [^>]*data-entity="account" href="\/integrations\/ai\?account=[^"]+"[^>]*>claude-main<\/a>/,
    );
  });

  it('an item with an owner-only value (VM-437) offers "Show the line" while open, never the value itself', () => {
    const tokenItem = item({
      id: '01JITEM0000000000000000077',
      project_id: null,
      type: 'node',
      title: 'Node join token "deck" for you',
      context: 'The Controller created a single-use node join token.',
      options: [{ key: 'done', label: 'Done' }],
      default_option: 'done',
      has_owner_value: true,
      created_by: 'controller:global',
    });
    const html = render(`/inbox?item=${tokenItem.id}`, [tokenItem], (c) => {
      c.setQueryData(inboxItemKey(tokenItem.id), tokenItem);
    });
    expect(html).toContain('>Only for you<');
    expect(html).toContain('Show the line');
    const closed = { ...tokenItem, status: 'resolved' as const, has_owner_value: false };
    const after = render(`/inbox?item=${closed.id}`, [], (c) => c.setQueryData(inboxItemKey(closed.id), closed));
    expect(after).not.toContain('Show the line');
  });

  it('a pipeline approval links its pipeline and the waiting run instead of raw ids (VM-2727)', () => {
    const runId = '01JRN000000000000000000PAB';
    const card = item({
      id: '01JITEM0000000000000000078',
      type: 'approval',
      gate: 'pipeline',
      title: 'Run pipeline deploy?',
      context: 'Pipeline **deploy** v2.',
      created_by: 'pipeline:01JPIPE0000000000000000001',
      dedup_key: `pipeline-run:${runId}`,
    });
    const show = (it: InboxItem) =>
      render(`/inbox?item=${it.id}`, [it], (c) => {
        c.setQueryData([...PROJECTS_KEY, 'with-internal'], [{ id: P1, slug: 'shop', name: 'Shop' }]);
        c.setQueryData(inboxItemKey(it.id), it);
      });
    const html = show(card);
    expect(html).toMatch(/href="\/projects\/[^/"]+\/automation\/pipelines\/deploy"/);
    expect(html).toMatch(new RegExp(`href="/projects/[^/"]+/automation/pipelines/deploy/runs/${runId}"`));
    expect(html).not.toContain('by pipeline:');
    expect(html).not.toContain('pipeline:01JPIPE0000000000000000001');
    // A global pipeline has its page outside the projects.
    expect(show({ ...card, project_id: null })).toContain(`href="/pipelines/deploy/runs/${runId}"`);
    expect(show({ ...card, gate: 'publish' })).not.toContain('pipeline-of-card');
  });

  it('a provisioning plan approval links its session page and offers the agent message box (VM-205)', () => {
    const plan = item({
      id: '01JITEM0000000000000000077',
      project_id: null,
      type: 'approval',
      gate: 'confirm',
      title: 'Approve the provisioning plan for "gpu box"',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      created_by: 'run:01JRUN00000000000000000001',
    });
    const session = (over: object) => ({
      id: '01JPROV0000000000000000001',
      probe_name: 'gpu box',
      status: 'awaiting_approval',
      run_id: '01JRUN00000000000000000001',
      inbox_id: plan.id,
      ...over,
    });
    const at = (sessions: object[]) =>
      render(`/inbox?item=${plan.id}`, [plan], (c) => {
        c.setQueryData(inboxItemKey(plan.id), plan);
        c.setQueryData(PROVISION_KEYS.sessions, sessions);
      });
    const html = at([session({})]);
    expect(html).toContain('>Provisioning session<');
    expect(html).toContain('href="/nodes/provisions/01JPROV0000000000000000001"');
    expect(html).toContain('Open the session page: gpu box');
    expect(html).toContain('Message the provisioning agent');
    // Ended session: the link stays, no message box; another confirmation item: no section.
    const ended = at([session({ status: 'done' })]);
    expect(ended).toContain('Open the session page');
    expect(ended).not.toContain('Message the provisioning agent');
    expect(at([session({ inbox_id: '01JITEM0000000000000000099' })])).not.toContain('Provisioning session');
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

describe('system health items (VM-145)', () => {
  const t0 = Date.parse('2026-11-30T10:00:00Z');
  const recovered = item({
    id: '01JITEM0000000000000000009',
    type: 'health',
    status: 'resolved',
    urgency: 'urgent',
    dedup_key: 'doctor:disk@N1',
    title: 'Disk almost full: failing',
    context: '93 % used\n\nRecovered after 3 h 12 min: 61 % used.',
  });

  it("the opened card hides the master's machine markers (VM-2608)", () => {
    const marked = item({
      id: '01JITEM000000000000000000M',
      type: 'health',
      dedup_key: 'doctor:selftest@N1',
      title: 'Self-test failed',
      context: '93 % used\n\n<!-- vibem-episode 1 2026-12-22T19:42:13.256Z - 2026-12-22T19:45:13.217Z -->',
    });
    const html = render(`/inbox?item=${marked.id}`, [marked], (c) => c.setQueryData(inboxItemKey(marked.id), marked));
    const card = html.slice(html.indexOf('data-testid="inbox-expanded"'));
    expect(card).toContain('93 % used');
    expect(card).not.toContain('vibem-episode');
  });

  it('healthOutcome: the last recovered line, a running mute, nothing for open episodes or other types', () => {
    expect(healthOutcome(recovered, t0)).toEqual({ kind: 'recovered', after: '3 h 12 min' });
    const twice = { ...recovered, context: 'x\n\nRecovered after 4 min.\n\nRecovered after 2 days.' };
    expect(healthOutcome(twice, t0)).toEqual({ kind: 'recovered', after: '2 days' });
    expect(healthOutcome({ ...recovered, status: 'open', context: 'x' }, t0)).toBeNull();
    expect(healthOutcome({ ...recovered, context: 'dismissed by hand' }, t0)).toBeNull();
    expect(healthOutcome({ ...recovered, type: 'node' }, t0)).toBeNull();
    const until = '2026-11-30T14:00:00Z';
    expect(healthOutcome({ ...recovered, muted_until: until }, t0)).toEqual({ kind: 'muted', until });
    // An ended mute shows the recovery again.
    expect(healthOutcome({ ...recovered, muted_until: '2026-11-30T09:00:00Z' }, t0)?.kind).toBe('recovered');
    expect(untilText('2026-12-03T14:05:00Z', t0)).toMatch(/^3 Dec/);
  });

  it('"Got it" (VM-447): acknowledged and expired outcomes win over the quiet period; check families', () => {
    const at = '2026-11-30T10:05:00Z';
    const acked = {
      ...recovered,
      context: 'x',
      muted_until: '2026-12-01T10:00:00Z',
      answer: { option: 'acknowledged', text: null, by: 'owner', at },
    };
    expect(healthOutcome(acked, t0)).toEqual({ kind: 'acknowledged', by: 'owner' });
    expect(healthOutcome({ ...acked, answer: { ...acked.answer, option: 'expired', by: 'auto' } }, t0)).toEqual({
      kind: 'expired',
    });
    const g1 = item({ id: '01JITEM000000000000000000A', type: 'health', status: 'open', dedup_key: 'guard:R1' });
    const g2 = item({ id: '01JITEM000000000000000000B', type: 'health', status: 'open', dedup_key: 'guard:R2' });
    const d1 = item({ id: '01JITEM000000000000000000C', type: 'health', status: 'open', dedup_key: 'doctor:disk@N1' });
    expect(checkPrefix(g1)).toBe('guard');
    expect(similarOpen([g1, g2, d1, recovered], g1).map((i) => i.id)).toEqual([g1.id, g2.id]);
    expect(similarOpen([g1, g2], { ...g1, status: 'resolved' })).toEqual([]);
  });

  it('cosmetics (VM-624, VM-930): option buttons replace the option line on every width; Got it is secondary', () => {
    const html = render('/inbox', [question]);
    expect(html).not.toContain('data-testid="option-line"');
    expect(html).toContain('data-testid="card-answers"');
    expect(html).toContain('Managed, more ops');
    const health = item({ id: '01JITEM000000000000000000K', type: 'health', status: 'open', dedup_key: 'guard:R9' });
    const got = /<button[^>]*>(?:<svg[\s\S]*?<\/svg>)? ?(?:<!-- -->)?Got it<\/button>/.exec(render('/inbox', [health]));
    expect(got?.[0]).toBeDefined();
    expect(got![0]).not.toContain('bg-ac');
    expect(got![0]).toContain('border-bd');
  });

  it('self-test items are one family per check, not one for every doctor: key (VM-604)', () => {
    const h = (id: string, dedup_key: string) => item({ id, type: 'health', status: 'open', dedup_key });
    const env1 = h('01JITEM000000000000000000D', 'doctor:account.01JACCT0000000000000000001');
    const env2 = h('01JITEM000000000000000000E', 'doctor:account.01JACCT0000000000000000002');
    const off1 = h('01JITEM000000000000000000F', 'doctor:node.connection@01JNODE0000000000000000001');
    const off2 = h('01JITEM000000000000000000G', 'doctor:node.connection@01JNODE0000000000000000002');
    const clock = h('01JITEM000000000000000000H', 'doctor:node.clock@01JNODE0000000000000000001');
    const disk = h('01JITEM000000000000000000J', 'doctor:disk');
    expect(checkPrefix(env1)).toBe('doctor:account');
    expect(checkPrefix(off1)).toBe('doctor:node.connection');
    expect(checkPrefix(clock)).toBe('doctor:node.clock');
    expect(checkPrefix(disk)).toBe('doctor:disk');
    expect(checkPrefix(h('x', 'doctor:tls.master'))).toBe('doctor:tls');
    const all = [env1, env2, off1, off2, clock, disk];
    expect(similarOpen(all, env1).map((i) => i.id)).toEqual([env1.id, env2.id]);
    expect(similarOpen(all, off1).map((i) => i.id)).toEqual([off1.id, off2.id]);
    expect(similarOpen(all, clock).map((i) => i.id)).toEqual([clock.id]);
    expect(similarOpen(all, disk).map((i) => i.id)).toEqual([disk.id]);
  });

  it('archive cards say "recovered after …"; the health chip and pill carry the icon', () => {
    const client = new QueryClient();
    client.setQueryData(PROJECTS_KEY, []);
    client.setQueryData(inboxListKey('archive', 'health', null), { items: [recovered], more: false });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/inbox?view=archive&type=health">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('recovered after 3 h 12 min');
    expect(html).toContain('system health');
    expect(html).toContain('lucide-heart-pulse');
  });

  it('the detail offers Mute with periods; a muted item shows until when and Unmute', () => {
    const open = { ...recovered, status: 'open' as const, context: '93 % used' };
    const html = render(`/inbox?item=${open.id}`, [open], (c) => c.setQueryData(inboxItemKey(open.id), open));
    const row = html.slice(html.indexOf('data-testid="health-actions"'));
    // One row (VM-2759): Got it is the main action, Mute for [1 day], Discuss; no answer box, Dismiss or thread.
    expect(row).toMatch(/<button[^>]*bg-ac[^>]*>(?:<svg[\s\S]*?<\/svg>)? ?(?:<!-- -->)?Got it</);
    expect(row).toContain('Mute for');
    expect(row).toContain('7 days');
    expect(row).toContain('Discuss');
    for (const gone of ['Type your answer', '> Dismiss<', 'Thread (', 'Mute this check'])
      expect(row).not.toContain(gone);
    // The check goes by its title; the raw key is a tooltip.
    expect(row).toMatch(/title="doctor:disk@N1"/);
    expect(row).not.toContain('>doctor:disk@N1<');
    const muted = { ...recovered, muted_until: new Date(Date.now() + 3_600_000).toISOString() };
    const html2 = render(`/inbox?item=${muted.id}`, [muted], (c) => c.setQueryData(inboxItemKey(muted.id), muted));
    expect(html2).toContain('Unmute');
    expect(html2).toContain('muted until');
    // Other items have no mute.
    const html3 = render(`/inbox?item=${question.id}`, [question], (c) =>
      c.setQueryData(inboxItemKey(question.id), question),
    );
    expect(html3).not.toContain('Mute for');
  });

  it('a check that offers fixes keeps them above the row (VM-948)', () => {
    const fix = { ...recovered, status: 'open' as const, options: [{ key: 'raise', label: 'Raise the limit' }] };
    const html = render(`/inbox?item=${fix.id}`, [fix], (c) => c.setQueryData(inboxItemKey(fix.id), fix));
    const row = html.slice(html.indexOf('data-testid="health-actions"'));
    expect(row).toContain('Raise the limit');
    expect(row).not.toContain('Type your answer');
  });

  it('an opened question: Recommended on the suggested option, no empty thread, a lone option without letter or heading (VM-2759)', () => {
    const open = (it: InboxItem) =>
      render(`/inbox?item=${it.id}`, [it], (c) => c.setQueryData(inboxItemKey(it.id), it)).split(
        'data-testid="inbox-expanded"',
      )[1]!;
    const two = open({ ...question, default_option: 'pg', recommended_option: null, thread: [] });
    expect(two).toContain(' Recommended</span>');
    expect(two).not.toContain('>default<');
    expect(two).not.toContain('Thread (');
    expect(two).toMatch(/<details[^>]*>.*How answering works/);
    const differs = open({ ...question, default_option: 'pg', recommended_option: 'sqlite' });
    expect(differs).toContain('>default<');
    const lone = open({ ...question, options: [{ key: 'ok', label: 'OK' }], default_option: null });
    expect(lone).not.toContain('>Options<');
    expect(lone).not.toMatch(/>A<\/span>/);
  });
});

describe('agent decisions (VM-97)', () => {
  it('filter chip, label, low urgency after the rest, Change needs a text', async () => {
    const { inboxOrder, linkedOption, needsText } = await import('./InboxPage.js');
    expect(parseType('assumption')).toBe('assumption');
    expect(typeLabel('assumption')).toBe('agent decision');
    const at = (urgency: 'low' | 'normal' | 'urgent', created_at: string) => ({ urgency, created_at });
    const sorted = [
      at('low', '2026-11-30T10:00:00Z'),
      at('normal', '2026-11-29T10:00:00Z'),
      at('low', '2026-11-30T11:00:00Z'),
      at('urgent', '2026-11-28T10:00:00Z'),
    ].sort(inboxOrder);
    expect(sorted.map((i) => `${i.urgency}@${i.created_at.slice(8, 13)}`)).toEqual([
      'normal@29T10',
      'urgent@28T10',
      'low@30T11',
      'low@30T10',
    ]);
    expect(needsText({ type: 'assumption', gate: null }, 'change')).toBe(true);
    expect(needsText({ type: 'assumption', gate: null }, 'ok')).toBe(false);
    // The digest's Change link picks the option; a link never answers by itself (VM-3122).
    const options = [
      { key: 'ok', label: 'OK' },
      { key: 'change', label: 'Change' },
    ];
    expect(linkedOption({ type: 'assumption', gate: null, options }, 'change')).toBe('change');
    expect(linkedOption({ type: 'assumption', gate: null, options }, 'ok')).toBeNull();
    expect(linkedOption({ type: 'question', gate: null, options }, 'change')).toBeNull();
    expect(linkedOption({ type: 'assumption', gate: null, options }, null)).toBeNull();
    // A design's Request changes says what to change (VM-218); Approve needs no text.
    expect(needsText({ type: 'approval', gate: 'design' }, 'changes')).toBe(true);
    expect(needsText({ type: 'approval', gate: 'design' }, 'approve')).toBe(false);
    expect(needsText({ type: 'approval', gate: 'deploy' }, 'changes')).toBe(false);
    expect(needsText({ type: 'question', gate: null }, 'change')).toBe(false);
    expect(answerDestination({ ...question, type: 'assumption', blocking: false })).toMatch(/^An agent decided this/);
  });

  it('info items (VM-488): gray, not health; the row offers their option and Resolve', () => {
    const updates = item({
      id: '01JITEM0000000000000000077',
      type: 'node',
      project_id: null,
      urgency: 'low',
      title: 'Tool updates available: 2 on master, steamdeck',
      context: '- master: playwright 1.65.1 → 1.65.2\n- steamdeck: playwright 1.65.1 → 1.65.2',
      options: [{ key: 'update_all', label: 'Update all' }],
      dedup_key: 'tool-updates-available',
      created_by: 'system',
    });
    expect(edgeTone('node', 'low')).toBe('gray');
    const html = render('/inbox', [updates]);
    expect(html).toContain('data-testid="info-actions"');
    expect(html).toMatch(/<button[^>]*>Update all<\/button>/);
    expect(html).toContain('Resolve');
    expect(html).not.toContain('data-testid="got-it"');
    // Answered or resolved items have nothing to act on.
    expect(render('/inbox', [{ ...updates, status: 'answered' }])).not.toContain('data-testid="info-actions"');
  });

  it('a free-text item keeps its Answer button (VM-210)', () => {
    const open = { ...proposal, options: [] };
    const html = render(`/inbox?item=${open.id}`, [open], (c) => c.setQueryData(inboxItemKey(open.id), open));
    expect(html).toContain('data-testid="answer-button"');
  });

  it('one click on an option answers; only a text-first option is picked (VM-210)', () => {
    expect(optionClick(approval, 'approve')).toBe('answer');
    expect(optionClick(approval, 'reject')).toBe('answer');
    expect(optionClick(question, 'pg')).toBe('answer');
    expect(optionClick({ type: 'assumption', gate: null }, 'ok')).toBe('answer');
    expect(optionClick({ type: 'assumption', gate: null }, 'change')).toBe('pick');
    expect(optionClick({ type: 'approval', gate: 'design' }, 'changes')).toBe('pick');
    // No Answer button on approvals, even with a note; other items show it for a text or a picked text-first option.
    expect(showsAnswerButton(approval, null, 'go ahead')).toBe(false);
    expect(showsAnswerButton(question, null, '')).toBe(false);
    expect(showsAnswerButton(question, null, 'neither: use Redis')).toBe(true);
    expect(showsAnswerButton({ type: 'assumption', gate: null, options: question.options }, 'change', '')).toBe(true);
    expect(showsAnswerButton({ ...question, options: [] }, null, '')).toBe(true);
    expect(showsAnswerButton({ type: 'approval', gate: 'design', options: [] }, 'changes', '')).toBe(true);
    expect(showsAnswerButton({ type: 'approval', gate: 'design', options: [] }, null, 'x')).toBe(false);
  });

  it('the approval detail has Approve / Reject and no Answer button; the note goes with the click (VM-210)', () => {
    const html = render(`/inbox?item=${approval.id}`, [approval], (c) =>
      c.setQueryData(inboxItemKey(approval.id), approval),
    );
    expect(html).toContain('Approve');
    expect(html).toContain('Reject');
    expect(html).not.toContain('Answering');
    expect(html).not.toContain('data-testid="answer-button"');
    expect(html).toContain('Approve or Reject sends it with your note.');
    expect(html).not.toContain('Enter sends');
    expect(html).toContain('Discuss');
    expect(html).toContain('Dismiss');
  });

  it('renders the Agent decisions filter', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/inbox?type=assumption">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Agent decisions');
    expect(html).toMatch(/aria-pressed="true"[^>]*><span class="whitespace-nowrap">Agent decisions/);
  });
});

describe('design review context (VM-572)', () => {
  it('drops the screenshot link list, keeps the other sections', () => {
    const ctx = [
      'A design run finished **SHO-1 Checkout** and sent it to review.',
      '## Screenshots\n- [usage-1280.png](/api/v1/artifacts/01A/content)\n- [usage-390.png](/api/v1/artifacts/01B/content)',
      "## Summary (the run's handoff)\nDone.",
    ].join('\n\n');
    expect(withoutScreenshotLinks(ctx)).toBe(
      "A design run finished **SHO-1 Checkout** and sent it to review.\n\n## Summary (the run's handoff)\nDone.",
    );
    expect(withoutScreenshotLinks('No screenshots were attached to the task.')).toBe(
      'No screenshots were attached to the task.',
    );
  });
});

describe('lists longer than one page (VM-690)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** A fake `listInbox` with `n` items per status, newest first, paged by an index cursor. */
  function fake(n: number, urgentEvery = 4) {
    return vi.spyOn(api.ops, 'listInbox').mockImplementation((async (args: {
      query: { status: InboxItem['status']; limit: number; cursor?: string };
    }) => {
      const { status, limit, cursor } = args.query;
      const start = cursor ? Number(cursor) : 0;
      const end = Math.min(n, start + limit);
      const items = Array.from({ length: end - start }, (_, i) =>
        item({
          id: `${status}-${String(start + i).padStart(4, '0')}`,
          status,
          urgency: (start + i) % urgentEvery === 0 ? 'urgent' : 'normal',
          created_at: new Date(Date.UTC(2026, 0, 1) - (start + i) * 60_000).toISOString(),
        }),
      );
      return { items, next_cursor: end < n ? String(end) : null };
    }) as never);
  }

  it('the Open view loads every open item, its header counts the real totals', async () => {
    fake(1271);
    const open = await fetchList('open', null, null);
    expect(open.items).toHaveLength(1271);
    expect(open.more).toBe(false);
    // The oldest item (past the first page) is in the list.
    expect(open.items.some((i) => i.id === 'open-1270')).toBe(true);
    const html = render('/inbox', open.items);
    expect(html).toContain('1271</span> to answer');
    expect(html).toContain(`${open.items.filter((i) => i.urgency === 'urgent').length}</span> urgent`);
    expect(html).not.toContain('Load more');
  });

  it('Answered / Archive load 200 per status and offer Load more', async () => {
    fake(271);
    const first = await fetchList('archive', null, null);
    expect(first.items).toHaveLength(2 * INBOX_HISTORY_PAGE);
    expect(first.more).toBe(true);
    const second = await fetchList('archive', null, null, 2);
    expect(second).toMatchObject({ more: false });
    expect(second.items).toHaveLength(2 * 271);

    const client = new QueryClient();
    client.setQueryData(PROJECTS_KEY, []);
    client.setQueryData(inboxListKey('archive', null, null), first);
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/inbox?view=archive">
          <InboxPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('400+</span> archived');
    expect(html).toContain('Load more');
  });
});

describe('project inbox tab (VM-1027)', () => {
  const scope = { id: P1, slug: 'shop', name: 'Shop' };
  const withRef = (i: InboxItem): InboxItem => ({ ...i, project: { id: P1, slug: 'shop', name: 'Shop' } });

  it("a scope fixes the project and keeps global and other projects' items out", () => {
    expect(inboxProject(null, scope)).toBe(P1);
    expect(inboxProject('global', scope)).toBe(P1);
    expect(inboxProject('other', null)).toBe('other');
    expect(inboxProject(null)).toBeNull();
    expect(inScope({ project_id: P1 }, scope)).toBe(true);
    expect(inScope({ project_id: null }, scope)).toBe(false);
    expect(inScope({ project_id: '01JPROJ0000000000000000002' }, scope)).toBe(false);
    expect(inScope({ project_id: null })).toBe(true);
  });

  it("renders the project's own list without a project picker or project links", () => {
    const client = new QueryClient();
    client.setQueryData(PROJECTS_KEY, [scope]);
    client.setQueryData(inboxListKey('open', null, P1), { items: [withRef(question), withRef(approval)], more: false });
    // The main inbox's list (global items too) is not what a project tab shows.
    client.setQueryData(inboxListKey('open', null, null), { items: [proposal], more: false });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/projects/shop/inbox?project=global">
          <InboxPage scope={scope} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Which database should the shop use?');
    expect(html).toContain('Deploy shop to production');
    expect(html).not.toContain('Добавить тёмную тему');
    expect(html).not.toContain('aria-label="Project Platform"');
    expect(html).not.toContain('aria-label="Project"');
    expect(html).not.toContain('Clear the project filter');
    expect(html).not.toContain('data-testid="project-inbox-link"');
    // No project group head repeating the page's project and counts (VM-1260): the card is open, without a toggle.
    expect(html).not.toMatch(/aria-controls="inbox-project-/);
    expect(html).toContain('id="inbox-project-');
    // History: the status picker stays (Answered / Archive of this project).
    expect(html).toContain('aria-label="Status"');
    // The project page's flex column does not stretch an auto-margin item: the root fills it itself, else it grows
    // to its content's width and a phone scrolls sideways (rejected attempt 1).
    expect(html).toMatch(/data-inbox-page="true" class="[^"]*\bw-full\b[^"]*\bmin-w-0\b/);
  });

  it('an empty project inbox names the project', () => {
    const client = new QueryClient();
    client.setQueryData(inboxListKey('open', null, P1), { items: [], more: false });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/projects/shop/inbox">
          <InboxPage scope={scope} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Shop needs nothing from you right now');
  });

  it('the main inbox links each project group to its project inbox', () => {
    const html = render('/inbox', [withRef(question), proposal]);
    // VM-1440: the project inbox is this list filtered to the project.
    expect(html).toContain('href="/inbox?project=shop"');
    expect(html).toContain('aria-label="Open the Shop inbox"');
    // Platform has no project inbox.
    expect(html.match(/data-testid="project-inbox-link"/g)).toHaveLength(1);
  });
});

describe('run request causes (VM-888)', () => {
  const request = item({
    id: '01JITEM0000000000000000009',
    title: 'Run request: Let runs read their run log',
    cause: 'missing_right',
    options: [
      { key: 'done', label: 'Done' },
      { key: 'declined', label: 'Declined' },
    ],
  });

  it('?cause= is parsed strictly and filters on the item cause', () => {
    expect(parseCause('platform')).toBe('platform');
    expect(parseCause('bogus')).toBeNull();
    expect(parseCause(null)).toBeNull();
    const f = { show: 'all' as const, type: null, focus: null, group: null };
    expect(passes(request, { ...f, cause: 'missing_right' })).toBe(true);
    expect(passes(request, { ...f, cause: 'platform' })).toBe(false);
    expect(passes(question, { ...f, cause: 'missing_right' })).toBe(false);
    expect(passes(question, { ...f, cause: null })).toBe(true);
  });

  it('the filtered list shows only requests of that cause with a clearable tag; the open card names its cause', () => {
    const html = render('/inbox?cause=missing_right', [request, question]);
    expect(html).toContain('Run request: Let runs read their run log');
    expect(html).not.toContain('Which database should the shop use?');
    expect(html).toContain('aria-label="Clear the cause filter missing_right"');
    expect(html).toContain('cause missing right');
    const open = render(`/inbox?item=${request.id}`, [request]);
    expect(open).toContain('href="/inbox?cause=missing_right"');
  });
});
