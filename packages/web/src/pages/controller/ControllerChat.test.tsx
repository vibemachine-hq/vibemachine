// Controller chat (tasks 406, 418): session states, the owner's messages merged into the transcript by time.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../../transcript/model.js';
import {
  ContextMeter,
  ControllerChat,
  controllerModel,
  mergeByTime,
  ownerBlocks,
  replacedSession,
  sessionHint,
} from './ControllerChat.js';

const run = (over: Partial<Run>): Run =>
  ({ id: 'R1', status: 'running', provider: 'claude', model: 'claude-haiku-5-5', ...over }) as Run;

const message = (at: string, text: string): Block =>
  ({ type: 'message', key: `m-${at}`, seq: 1, at, text }) as unknown as Block;

describe('controller chat (task 406)', () => {
  it('says what the next message does in every session state', () => {
    expect(sessionHint(null)).toMatch(/first message starts/);
    expect(sessionHint(null, null, true)).toBe('Your next message starts a new session.');
    expect(sessionHint(run({ status: 'starting' }))).toMatch(/starting/);
    // Whether the node is connected is not read (VM-2628): no promise about the next message.
    expect(sessionHint(run({ status: 'idle' }), null, false, 'failed')).toContain('Could not read whether');
    expect(sessionHint(run({ status: 'running' }), null, false, 'loading')).toBe('Loading the session…');
    expect(sessionHint(run({ status: 'running' }))).toMatch(/straight into the session/);
    expect(sessionHint(run({ status: 'idle', session_ref: 'S1' }))).toMatch(
      /^Sleeping — it wakes on your next message/,
    );
    // Nothing to resume (VM-2631): the master refuses a chat's next message; a controller starts over with it.
    expect(sessionHint(run({ status: 'idle', session_ref: null, mode: 'chat' }))).toMatch(
      /can't wake.*start a new chat/,
    );
    expect(sessionHint(run({ status: 'idle', session_ref: null, mode: 'controller' }))).toMatch(/starts a new one/);
    expect(sessionHint(run({ status: 'stopped' }))).toMatch(/starts a new one/);
    // Its node is unreachable (task 430): say so instead of promising delivery.
    expect(sessionHint(run({ status: 'running' }), 'pi')).toBe(
      'Node pi is not connected — messages reach the session once it is back.',
    );
    expect(sessionHint(run({ status: 'stopped' }), 'pi')).toMatch(/starts a new one/);
    // Simple mode's words (VM-2977).
    expect(sessionHint(run({ status: 'idle' }), 'pi', false, null, true)).toBe(
      'Machine pi is offline — your message waits until it is back.',
    );
    expect(sessionHint(run({ status: 'idle' }), null, false, 'failed', true)).toContain('the session’s machine is');
  });

  it('follows a session the platform started in place of the shown one (VM-453)', () => {
    // The provider lost the session and VibeMachine started a new one: the old one is revealed with its divider.
    expect(replacedSession('01OLD', '01NEW')).toBe('01OLD');
    // The session ended with no new one yet (the next message starts it): the ended one stays in view.
    expect(replacedSession('01OLD', null)).toBe('01OLD');
    // First load, a reload or a session that only changed its state: nothing to reveal.
    expect(replacedSession(null, '01NEW')).toBeNull();
    expect(replacedSession(null, null)).toBeNull();
    expect(replacedSession('01OLD', '01OLD')).toBeNull();
    // The new session's transcript is the one rendered (keyed by its id), with its state in the bar.
    const c = new QueryClient();
    c.setQueryData(['controller', 'p'], run({ id: '01NEW', status: 'queued', model: 'claude-opus-5-5' }));
    c.setQueryData(['runs', '01NEW', 'inputs'], []);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <ControllerChat
          queryKey={['controller', 'p']}
          load={() => Promise.reject(new Error('unused'))}
          send={() => Promise.reject(new Error('unused'))}
          scope="controller:shop"
          intro={<p>Intro</p>}
          placeholder="Message"
        />
      </QueryClientProvider>,
    );
    expect(html).toContain('The session is starting');
    expect(html).toContain('claude-opus-5-5');
    expect(html).not.toContain('Intro');
  });

  it("places the owner's messages before the replies that came after them", () => {
    const owner = ownerBlocks([
      { id: 'E2', ts: '2026-11-27T10:05:00Z', actor: 'owner', data: { text: 'second' } },
      { id: 'E1', ts: '2026-11-27T10:00:00Z', actor: 'owner', data: { text: 'first' } },
    ]);
    const merged = mergeByTime(
      [message('2026-11-27T10:01:00Z', 'reply 1'), message('2026-11-27T10:06:00Z', 'reply 2')],
      owner,
    );
    expect(merged.map((b) => (b.type === 'owner' ? `owner:${b.text}` : b.key))).toEqual([
      'owner:first',
      'm-2026-11-27T10:01:00Z',
      'owner:second',
      'm-2026-11-27T10:06:00Z',
    ]);
    // A message still waiting for its reply ends the chat.
    expect(mergeByTime([message('2026-11-27T09:00:00Z', 'old')], owner).at(-1)).toMatchObject({ text: 'second' });
  });

  it('a message queued during a turn shows once after delivery, at its delivery time (VM-299)', () => {
    // `GET /activity?type=run.input` is a type prefix: the list also holds the delivery/edit events of the message.
    const events = [
      { id: 'E3', type: 'run.input.delivered', ts: '2026-11-27T10:02:00Z', actor: 'system', data: { input_id: 'I1' } },
      {
        id: 'E2',
        type: 'run.input.updated',
        ts: '2026-11-27T10:01:30Z',
        actor: 'owner',
        data: { input_id: 'I1', text: 'edited' },
      },
      {
        id: 'E1',
        type: 'run.input',
        ts: '2026-11-27T10:01:00Z',
        actor: 'owner',
        data: { input_id: 'I1', text: 'queued' },
      },
      {
        id: 'E0',
        type: 'run.input',
        ts: '2026-11-27T10:00:00Z',
        actor: 'owner',
        data: { input_id: 'I0', text: 'first' },
      },
    ];
    const delivered = ownerBlocks(events, [
      { id: 'I1', state: 'delivered', text: 'edited', delivered_at: '2026-11-27T10:02:00Z' },
      { id: 'I0', state: 'delivered', text: 'first', delivered_at: '2026-11-27T10:00:00Z' },
    ] as never);
    expect(delivered.map((b) => [b.key, b.at, b.type === 'owner' ? b.text : ''])).toEqual([
      ['input-E0', '2026-11-27T10:00:00Z', 'first'],
      ['input-E1', '2026-11-27T10:02:00Z', 'edited'],
    ]);
    // While queued it is left to the Queued block; after a reload (no delivery records) it is still there once.
    expect(ownerBlocks(events, [{ id: 'I1', state: 'queued', text: 'edited' }] as never)).toHaveLength(1);
    // …with the text the agent got, its latest edit (VM-1416: the events stand in for the records).
    expect(ownerBlocks(events).map((b) => (b.type === 'owner' ? b.text : ''))).toEqual(['first', 'edited']);
  });

  it('renders the intro without a session and the state with one', () => {
    const render = (data: Run | null) => {
      const c = new QueryClient();
      c.setQueryData(['controller', 'global'], data);
      if (data) {
        c.setQueryData(['runs', data.id, 'inputs'], []);
      }
      return renderToString(
        <QueryClientProvider client={c}>
          <ControllerChat
            queryKey={['controller', 'global']}
            load={() => Promise.reject(new Error('unused'))}
            send={() => Promise.reject(new Error('unused'))}
            scope="controller:global"
            intro={<p>Describe a project</p>}
            placeholder="Describe"
          />
        </QueryClientProvider>,
      );
    };
    const empty = render(null);
    expect(empty).toContain('Describe a project');
    expect(empty).toContain('controller:global');
    const idle = render(run({ status: 'idle', session_ref: 'S1' }));
    expect(idle).toContain('wakes on your next message');
    // An idle session reads 'sleeping' (task VM-957).
    expect(idle).toContain('>sleeping<');
    // The actions and the session's facts are in one menu (tasks VM-967, VM-2766); without a session there is none.
    expect(idle).toContain('aria-label="Session actions"');
    expect(empty).not.toContain('Session actions');
    // The model sits in the composer's toolbar (task VM-70), the provider in its title.
    expect(idle).toMatch(/title="claude claude-haiku-5-5"[^>]*>.*claude-haiku-5-5/);
    expect(idle).not.toContain('Describe a project');
    // While a session starts the box waits (409 controller_starting otherwise).
    expect(render(run({ status: 'starting' }))).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it("before the first message: the next session's model chip, the hint before the scope, unbroken inline code (VM-708)", () => {
    // The provider follows the account (VM-1906): the claude cell unless the caller knows the session's provider.
    expect(
      controllerModel({
        effective: {
          models: { controller: { claude: { model: 'claude-opus-5-5', effort: 'medium' }, codex: { model: 'gpt-y' } } },
        },
      }),
    ).toEqual({
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
    });
    expect(controllerModel({ effective: { models: { controller: { codex: { model: 'gpt-x' } } } } }, 'codex')).toEqual({
      provider: 'codex',
      model: 'gpt-x',
      effort: null,
    });
    expect(controllerModel(undefined)).toBeUndefined();
    expect(controllerModel({ effective: {} })).toBeUndefined();
    expect(controllerModel({ effective: { models: { controller: {} } } }, 'codex')).toBeUndefined();
    const c = new QueryClient();
    c.setQueryData(['controller', 'p'], null);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <ControllerChat
          queryKey={['controller', 'p']}
          load={() => Promise.reject(new Error('unused'))}
          send={() => Promise.reject(new Error('unused'))}
          nextModel={{ provider: 'claude', model: 'claude-opus-5-5', effort: 'medium' }}
          scope="controller:sync-music"
          intro={<code>vibem controller say "…" -p sync-music</code>}
          placeholder="Ask"
        />
      </QueryClientProvider>,
    );
    expect(html).toMatch(/title="The first message starts a claude session on claude-opus-5-5 · effort medium[^"]*"/);
    expect(html).toMatch(/claude-opus-5-5<span class="max-md:hidden"> · medium<\/span>/);
    // Narrow cards drop the scope and let the hint wrap instead of cutting both.
    expect(html).toMatch(/class="[^"]*hidden @xl:inline"[^>]*>controller:sync-music</);
    expect(html).toMatch(/class="min-w-0 text-tx3 @xl:truncate">Your first message starts the session.</);
    expect(html).toContain('[&amp;_code:not([data-wrap])]:whitespace-nowrap');
    // A long slug may wrap (VM-2104).
    expect(html).toContain('[&amp;_code[data-wrap]]:[overflow-wrap:anywhere]');
  });

  it('keeps the session in one sticky status bar: state tooltip, context meter (VM-76)', () => {
    const c = new QueryClient();
    const r = run({
      status: 'running',
      usage: { input: 140_000, cache_write: 20_000, output: 5_000, cache_read: 0 },
    } as Partial<Run>);
    c.setQueryData(['controller', 'p'], r);
    c.setQueryData(['runs', r.id, 'inputs'], []);
    const html = renderToString(
      <QueryClientProvider client={c}>
        <ControllerChat
          queryKey={['controller', 'p']}
          load={() => Promise.reject(new Error('unused'))}
          send={() => Promise.reject(new Error('unused'))}
          refresh={() => Promise.reject(new Error('unused'))}
          refreshConfig={{ warn: 0.8, critical: null }}
          scope="controller:shop"
          intro={null}
          placeholder="Ask"
        />
      </QueryClientProvider>,
    );
    // Sticky below the project header; what the next message does is the state's tooltip (and a live region).
    expect(html).toMatch(/class="@container sticky top-\[calc\(var\(--vm-head,0px\)-20px\)\]/);
    expect(html).toContain('title="Running — your message goes straight into the session."');
    expect(html).toMatch(/aria-live="polite">Running — your message goes straight/);
    // Context lives in the bar now, no longer in the composer; without a known window the threshold (80 % of the
    // assumed 200k, VM-1679) is the limit, and past it the bar explains when the refresh happens and offers it now.
    expect(html).toMatch(/165k<span[^>]*> \/ 160k<\/span>/);
    expect(html).toContain('text-yellow');
    expect(html).toContain('Context past the refresh threshold (160k)');
    expect(html).toContain('A running session is never cut off');
    expect(html).toContain('Fresh context now');
  });

  it('meters the current context against the window with a tick at the threshold (VM-76, VM-78)', () => {
    const low = renderToString(<ContextMeter used={30_000} window={200_000} threshold={160_000} source="share" />);
    expect(low).toMatch(/30k<span[^>]*> \/ 200k<\/span>/);
    expect(low).toContain('width:15%');
    expect(low).toContain('left:80%');
    expect(low).not.toContain('text-yellow');
    expect(low).toContain('refresh at 160k — a share of the window');
    // Past the threshold: yellow; from 95 % of the window: red.
    expect(renderToString(<ContextMeter used={170_000} window={200_000} threshold={160_000} />)).toContain(
      'text-yellow',
    );
    expect(renderToString(<ContextMeter used={192_000} window={200_000} threshold={160_000} />)).toContain('text-red');
    // Narrow cards (phones) show it only from 80 % or past the threshold (VM-2766).
    const narrow = (used: number, threshold = 190_000) =>
      renderToString(<ContextMeter used={used} window={200_000} threshold={threshold} />).includes(
        'hidden @md:inline-flex',
      );
    expect(narrow(158_000)).toBe(true);
    expect(narrow(160_000)).toBe(false);
    expect(narrow(90_000, 80_000)).toBe(false);
    // No window known: the threshold is the limit, said so.
    const fallback = renderToString(<ContextMeter used={30_000} window={null} threshold={150_000} source="fallback" />);
    expect(fallback).toMatch(/30k<span[^>]*> \/ 150k<\/span>/);
    expect(fallback).toContain('(refresh)');
    expect(fallback).toContain('context window not known yet');
    // A manual chat: window only, no tick; nothing known: just the size.
    expect(renderToString(<ContextMeter used={30_000} window={1_000_000} />)).not.toContain('left:');
    const plain = renderToString(<ContextMeter used={1_200_000} window={null} />);
    expect(plain).toContain('1.2M');
    expect(plain).not.toContain('width:');
  });

  it('says how often the context was compacted, and — until the next call measures it (VM-77, VM-78)', () => {
    const c = renderToString(<ContextMeter used={0} window={200_000} compacted={2} reset />);
    expect(c).toContain('compacted ×2');
    expect(c).toMatch(/—<span[^>]*> \/ 200k<\/span>/);
    expect(c).toContain('not measured since the compaction');
    expect(renderToString(<ContextMeter used={10_000} window={200_000} />)).not.toContain('compacted');
  });
});
