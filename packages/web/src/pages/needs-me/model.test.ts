import type { NeedsMeItem } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  acceptPlan,
  blockHref,
  checkSessions,
  groupCounts,
  groupOf,
  inProject,
  itemHref,
  parseGroup,
  projectsOf,
} from './model.js';

const shop = { id: '01M9QZVXZYKTH1W0RW0KRGNAZA', slug: 'shop', name: 'Shop', internal: false };
const row = (over: Partial<NeedsMeItem>): NeedsMeItem =>
  ({
    source: 'inbox',
    id: '01M9QZVXZYKTH1W0RW0KRGNAZB',
    project: shop,
    kind: 'question',
    title: 'T',
    urgency: 'normal',
    blocking: false,
    created_at: '2026-12-13T10:00:00Z',
    blocks: [],
    recommended: null,
    accept: false,
    accept_skip: null,
    ...over,
  }) as NeedsMeItem;

describe("'Needs me' screen model (VM-1752)", () => {
  it('groups items for the chips', () => {
    expect(groupOf(row({ kind: 'owner_task' }))).toBe('checks');
    expect(groupOf(row({ kind: 'approval' }))).toBe('checks');
    expect(groupOf(row({ kind: 'health' }))).toBe('health');
    expect(groupOf(row({ source: 'chat_request', kind: 'chat:plan' }))).toBe('chat');
    expect(groupOf(row({ kind: 'assumption' }))).toBe('answer');
    expect(groupCounts([row({}), row({ kind: 'health' })])).toEqual({
      all: 2,
      answer: 1,
      checks: 0,
      chat: 0,
      health: 1,
    });
    expect(parseGroup('chat')).toBe('chat');
    expect(parseGroup('nope')).toBe('all');
  });

  it('opens inbox items in the Inbox and chat requests in their chat', () => {
    expect(itemHref(row({ id: 'X' }))).toBe('/inbox?item=X');
    const session = { type: 'session' as const, id: 'R1', label: 'Chat', status: 'running', mode: 'chat' as const };
    expect(itemHref(row({ source: 'chat_request', blocks: [session] }))).toBe('/projects/shop/chats/R1');
    expect(itemHref(row({ source: 'chat_request', blocks: [{ ...session, mode: 'controller' }] }))).toBe(
      '/projects/shop/controller',
    );
    expect(itemHref(row({ source: 'chat_request', project: { ...shop, internal: true }, blocks: [session] }))).toBe(
      '/controller',
    );
    expect(blockHref({ type: 'task', id: 'T1', label: 'VM-1', status: 'ready', mode: null }, shop)).toBe(
      '/projects/shop/board?task=T1',
    );
    expect(blockHref({ type: 'run', id: 'R2', label: 'dev run', status: 'running', mode: 'dev' }, shop)).toBe(
      '/projects/shop/runs/R2',
    );
    expect(blockHref({ type: 'node', id: 'N1', label: 'node a', status: null, mode: null }, null)).toBe('/nodes/N1');
    expect(blockHref({ type: 'task', id: 'T1', label: 'VM-1', status: 'ready', mode: null }, null)).toBeNull();
  });

  it('accept-all takes only the accepted inbox items among those shown', () => {
    const plan = acceptPlan([
      row({ id: 'A', accept: true }),
      row({ id: 'B', kind: 'owner_task' }),
      row({ id: 'C', source: 'chat_request', kind: 'chat:plan' }),
    ]);
    expect(plan).toEqual({ ids: ['A'], left: 2 });
  });

  it('filters by project; global items under global', () => {
    const items = [row({}), row({ project: null }), row({ project: { ...shop, slug: 'blog', name: 'Blog' } })];
    expect(projectsOf(items)).toEqual([
      { slug: 'blog', name: 'Blog' },
      { slug: 'global', name: 'Global' },
      { slug: 'shop', name: 'Shop' },
    ]);
    expect(items.filter((i) => inProject(i, 'global'))).toHaveLength(1);
    expect(items.filter((i) => inProject(i, null))).toHaveLength(3);
  });
});

describe('checkSessions (VM-3124)', () => {
  const at = (id: string, session: string | null, minutes: number | null = 2) =>
    ({
      source: 'inbox',
      id,
      inbox: { owner_check: session ? { place: `At ${session}`, session, minutes, cannot: null } : null },
    }) as unknown as NeedsMeItem;

  it('gathers the checks of one place where the first stands; a lone one stays a card', () => {
    const rows = checkSessions([at('q', null), at('a', 'x'), at('b', 'y'), at('c', 'x', null), at('d', 'x', 5)]);
    expect(
      rows.map((r) => (r.kind === 'item' ? r.item.id : [r.place, r.minutes, ...r.items.map((i) => i.id)])),
    ).toEqual(['q', ['At x', 7, 'a', 'c', 'd'], 'b']);
  });
});
