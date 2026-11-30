// Controller chat (tasks 406, 418): session states, the owner's messages merged into the transcript by time.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../../transcript/model.js';
import { ContextMeter, ControllerChat, mergeByTime, ownerBlocks, sessionHint } from './ControllerChat.js';

const run = (over: Partial<Run>): Run =>
  ({ id: 'R1', status: 'running', provider: 'claude', model: 'claude-haiku-5-5', ...over }) as Run;

const message = (at: string, text: string): Block =>
  ({ type: 'message', key: `m-${at}`, seq: 1, at, text }) as unknown as Block;

describe('controller chat (task 406)', () => {
  it('says what the next message does in every session state', () => {
    expect(sessionHint(null)).toMatch(/first message starts/);
    expect(sessionHint(run({ status: 'starting' }))).toMatch(/starting/);
    expect(sessionHint(run({ status: 'running' }))).toMatch(/straight into the session/);
    expect(sessionHint(run({ status: 'idle' }))).toMatch(/resumes on your next message/);
    expect(sessionHint(run({ status: 'stopped' }))).toMatch(/starts a new one/);
    // Its node is unreachable (task 430): say so instead of promising delivery.
    expect(sessionHint(run({ status: 'running' }), 'pi')).toBe(
      'Node pi is not connected — messages reach the session once it is back.',
    );
    expect(sessionHint(run({ status: 'stopped' }), 'pi')).toMatch(/starts a new one/);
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

  it('renders the intro without a session and the state with one', () => {
    const render = (data: Run | null, refresh?: () => Promise<Run>) => {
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
            {...(refresh ? { refresh } : {})}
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
    const idle = render(run({ status: 'idle' }));
    expect(idle).toContain('resumes on your next message');
    // The model sits in the composer's toolbar (task VM-70), the provider in its title.
    expect(idle).toMatch(/title="claude claude-haiku-5-5"[^>]*>.*claude-haiku-5-5/);
    expect(idle).not.toContain('Describe a project');
    // While a session starts the box waits (409 controller_starting otherwise).
    expect(render(run({ status: 'starting' }))).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
    // Refresh (task 78) is offered for a running or idle session only, and only where the page can refresh.
    const refresh = () => Promise.reject(new Error('unused'));
    expect(render(run({ status: 'idle' }), refresh)).toContain('aria-label="Fresh context"');
    expect(render(run({ status: 'running' }), refresh)).toContain('aria-label="Fresh context"');
    expect(render(run({ status: 'starting' }), refresh)).not.toContain('Fresh context');
    expect(render(null, refresh)).not.toContain('Fresh context');
    expect(idle).not.toContain('Fresh context');
  });

  it('keeps the session in one sticky status bar: state tooltip, context meter, icon actions (VM-76)', () => {
    const c = new QueryClient();
    const r = run({
      status: 'running',
      usage: { input: 100_000, cache_write: 20_000, output: 5_000, cache_read: 0 },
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
          contextLimit={150_000}
          scope="controller:shop"
          intro={null}
          placeholder="Ask"
        />
      </QueryClientProvider>,
    );
    // Sticky below the project header; what the next message does is the state's tooltip (and a live region).
    expect(html).toMatch(/class="sticky top-\[calc\(var\(--vm-head,0px\)-20px\)\]/);
    expect(html).toContain('title="Running — your message goes straight into the session."');
    expect(html).toMatch(/aria-live="polite">Running — your message goes straight/);
    // Context lives in the bar now (amber from 80 %), no longer in the composer; Fresh context is an icon button.
    expect(html).toContain('125k / 150k');
    expect(html).toContain('text-yellow');
    expect(html).toMatch(/aria-label="Fresh context"[^>]*><svg/);
  });

  it('meters the context against the refresh limit (VM-76)', () => {
    const low = renderToString(<ContextMeter used={30_000} limit={150_000} />);
    expect(low).toContain('30k / 150k');
    expect(low).toContain('width:20%');
    expect(low).not.toContain('text-yellow');
    expect(renderToString(<ContextMeter used={160_000} limit={150_000} />)).toContain('width:100%');
    // Without a limit: just the size, no bar.
    const plain = renderToString(<ContextMeter used={1_200_000} />);
    expect(plain).toContain('1.2M');
    expect(plain).not.toContain('width:');
  });

  it('turns red from 90 % and says how often the context was compacted (VM-77)', () => {
    const red = renderToString(<ContextMeter used={140_000} limit={150_000} compacted={2} />);
    expect(red).toContain('text-red');
    expect(red).toContain('compacted ×2');
    expect(red).toContain('compacted 2× (counted since the last compaction)');
    expect(renderToString(<ContextMeter used={10_000} limit={150_000} />)).not.toContain('compacted');
  });
});
