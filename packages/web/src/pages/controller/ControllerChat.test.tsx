// Controller chat (tasks 406, 418): session states, the owner's messages merged into the transcript by time.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Block } from '../../transcript/model.js';
import { ControllerChat, mergeByTime, ownerBlocks, sessionHint } from './ControllerChat.js';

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
});
