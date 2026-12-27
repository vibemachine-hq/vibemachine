// Manual chats (task 80): the list titles chats by the message that opened them, newest first.
import type { Project, Run, Runbook } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { renderBothModes } from '../../ui/renderModes.js';
import { runbooksKey } from '../workshop/RunbooksPage.js';
import {
  chatListQuery,
  chatOptionsBody,
  chatOptionsLabel,
  chatProbeQuery,
  chatRows,
  chatsKey,
  ChatsPage,
  NewChatDialog,
  withProvider,
} from './ChatsPage.js';
import { liveRunsQuery } from './chatHref.js';

const run = (id: string, created_at: string) => ({ id, created_at }) as Run;

describe('chat list (task 80)', () => {
  it('titles each chat by the title the master made from its first message, newest chat first', () => {
    const rows = chatRows([
      { ...run('01AAAAAAAAAAAAAAAAAAAAAAAA', '2026-11-27T10:00:00Z'), title: 'Why does checkout reload?' },
      { ...run('01BBBBBBBBBBBBBBBBBBBBBBBB', '2026-11-27T11:00:00Z'), title: null },
    ]);
    expect(rows.map((r) => r.title)).toEqual(['Chat BBBBBB', 'Why does checkout reload?']);
  });
});

describe('chat queries (task 433)', () => {
  it('filter GET /runs by `project` (the key the endpoint knows), not `project_id`', () => {
    expect(chatListQuery('P1')).toEqual({ project: 'P1', mode: 'chat', limit: 100 });
    expect(liveRunsQuery('P1')).toEqual({ project: 'P1', status: 'running', limit: 5 });
    // An unknown chat id is asked as a list (VM-616): an empty page, not a 404 console error.
    expect(chatProbeQuery('P1', '01C')).toEqual({ project: 'P1', mode: 'chat', limit: 1, filter: { id: '01C' } });
  });
});

describe('New chat dialog', () => {
  const project = { id: 'P1', slug: 'shop', name: 'Shop', kind: 'product' } as unknown as Project;
  const both = () => renderBothModes(<NewChatDialog project={project} onClose={() => undefined} href={() => '/'} />);

  it("opens on the project's defaults, not on Claude (VM-2613)", () => {
    const { expert } = both();
    expect(expert).toContain('<option value="default" selected="">Default</option>');
    // A model belongs to a provider: none is asked for with the default.
    expect(expert).not.toContain('aria-label="Model"');
  });

  it('the message comes first; what runs the chat is folded in simple mode, open in expert mode (VM-2770)', () => {
    const { simple, expert } = both();
    for (const html of [simple, expert]) {
      expect(html).toContain('New chat · Shop');
      expect(html.indexOf('<textarea')).toBeLessThan(html.indexOf('<select'));
    }
    expect(simple).toMatch(/<details data-on-demand="true" class[^>]*>.*More options/);
    expect(simple).toContain('Thinking depth');
    expect(simple).toContain('Machine');
    expect(expert).not.toContain('<details');
    expect(expert).toContain('Effort');
  });
});

describe('workshop start page (VM-2763)', () => {
  const project = { id: 'P1', slug: 'tv', name: 'TV', kind: 'workshop', dormant_since: null } as unknown as Project;
  const runbook = {
    id: 'RB1',
    project_id: 'P1',
    name: 'Firmware check',
    prompt: 'Read it',
    inputs: [],
    requires: { tools: [], devices: [] },
    policy: 'ask',
    version: 1,
  } as unknown as Runbook;

  it('Send is the only main button; the options are a chip in the shared box; no empty last run line', () => {
    const c = new QueryClient();
    c.setQueryData(chatsKey('P1'), [
      { ...run('01AAAAAAAAAAAAAAAAAAAAAAAA', '2026-11-27T10:00:00Z'), title: 'Slow TV', status: 'idle' },
    ]);
    c.setQueryData(runbooksKey('P1'), [runbook]);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/projects/tv">
          <ChatsPage project={project} chatId={undefined} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    const main = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]).filter((b) => /[ "]bg-ac[ "]/.test(b));
    expect(main).toHaveLength(1);
    expect(main[0]).toContain('aria-label="Send"');
    expect(html).toContain('data-testid="composer-box"');
    expect(html).toContain('aria-label="Model and node: Default model"');
    expect(html).toContain('aria-label="Run Firmware check now"');
    expect(html).not.toContain('last run');
    expect(html).not.toContain('Options…');
    // The chat list stands under the box, before the runbooks at the side.
    expect(html.indexOf('Slow TV')).toBeLessThan(html.indexOf('aria-label="Workshop"'));
  });

  it('another provider drops the model picked for the last one, the same one keeps it (VM-2988)', () => {
    const claude = { provider: 'claude', model: 'claude-sonnet-5-6', effort: 'high', node: 'pi' } as const;
    expect(withProvider(claude, 'codex')).toEqual({ ...claude, provider: 'codex', model: '' });
    expect(withProvider(claude, '')).toEqual({ ...claude, provider: '', model: '' });
    expect(withProvider(claude, 'claude')).toEqual(claude);
  });

  it('the options: defaults are left out, the chip names what differs', () => {
    const none = { provider: '', model: '', effort: 'default', node: '' } as const;
    expect(chatOptionsBody(none)).toEqual({});
    expect(chatOptionsLabel(none)).toBe('Default model');
    const all = { provider: 'codex', model: ' gpt-x ', effort: 'high', node: 'pi' } as const;
    expect(chatOptionsBody(all)).toEqual({ provider: 'codex', model: 'gpt-x', effort: 'high', node: 'pi' });
    expect(chatOptionsLabel(all)).toBe('gpt-x · high · pi');
    expect(chatOptionsLabel({ ...none, provider: 'claude', node: 'pi' })).toMatch(/^Claude.* · pi$/);
  });
});
