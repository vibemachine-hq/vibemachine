// Simple mode's controller chat (VM-2203): the status bar and composer per mode. Expert mode keeps every element.
import type { QueryClient } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderInMode } from '../../ui/renderModes.js';
import { ControllerChat } from './ControllerChat.js';
import { earlierLabel } from './EarlierSessions.js';
import { RunStatusPill } from '../../ui/kit.js';

const run = (over: Partial<Run>): Run =>
  ({
    id: 'R1',
    status: 'running',
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    context_tokens: 7000,
    ...over,
  }) as Run;

const chat = (mode: 'simple' | 'expert', r: Run | null, seed?: (c: QueryClient) => void) =>
  renderInMode(
    <ControllerChat
      queryKey={['controller', 'p']}
      load={() => Promise.reject(new Error('unused'))}
      send={() => Promise.reject(new Error('unused'))}
      refresh={() => Promise.reject(new Error('unused'))}
      compact={() => Promise.reject(new Error('unused'))}
      end={() => Promise.reject(new Error('unused'))}
      scope="controller:shop"
      intro={<p>Intro</p>}
      placeholder="Message"
    />,
    mode,
    {
      seed: (c) => {
        c.setQueryData(['controller', 'p'], r);
        if (r) c.setQueryData(['runs', r.id, 'inputs'], []);
        seed?.(c);
      },
    },
  );

describe('controller chat per mode (VM-2203)', () => {
  it('expert: meter, model chip and key hint; the actions in the ⋯ menu (VM-2766)', () => {
    const html = chat('expert', run({}));
    expect(html).toContain('context');
    for (const a of ['Sleep', 'Fresh context', 'Compact', 'End chat', 'Expand all tool calls']) {
      expect(html, a).not.toContain(`aria-label="${a}"`);
    }
    expect(html).toContain('aria-label="Session actions"');
    expect(html).toContain('Shift+Enter');
    expect(html).toMatch(/claude-sonnet-5-5<!-- -->|claude-sonnet-5-5</);
    expect(html).toContain('>running<');
  });

  it('simple: no meter, no icon actions, no model chip or key hint; the ⋯ menu holds the actions', () => {
    const html = chat('simple', run({}));
    expect(html).not.toMatch(/Current context of this session/);
    expect(html).not.toContain('aria-label="Sleep"');
    expect(html).not.toContain('aria-label="Fresh context"');
    expect(html).not.toContain('aria-label="Compact"');
    expect(html).not.toContain('Shift+Enter');
    expect(html).not.toContain('claude-sonnet-5-5');
    expect(html).toContain('aria-label="Session actions"');
    expect(chat('expert', run({}))).toMatch(/Current context of this session/);
  });

  it('the internal name controller:<project> shows in expert mode only, with and without a session (VM-2528)', () => {
    for (const r of [null, run({}), run({ status: 'stopped' })]) {
      expect(chat('simple', r)).not.toContain('controller:shop');
      expect(chat('expert', r)).toContain('>controller:shop<');
    }
    expect(chat('simple', null)).toContain('Your first message starts the session.');
  });

  it('its node is offline: every text, the screen-reader hint too, says machine in simple mode (VM-2980)', () => {
    const html = (mode: 'simple' | 'expert') =>
      chat(mode, run({ node_id: 'N1' }), (c) =>
        c.setQueryData(['nodes', 'detail', 'N1'], { id: 'N1', name: 'pi', status: 'unreachable' }),
      );
    const hint = (h: string) => /<span class="sr-only" aria-live="polite">([^<]*)</.exec(h)?.[1];
    expect(hint(html('simple'))).toBe('Machine pi is offline — your message waits until it is back.');
    expect(html('simple')).not.toMatch(/\bnode\b/i);
    expect(hint(html('expert'))).toBe('Node pi is not connected — messages reach the session once it is back.');
  });

  it('plain words in simple mode: idle, ended, earlier conversation; expert keeps sleeping and session', () => {
    expect(renderInMode(<RunStatusPill status="idle" />, 'simple')).toContain('>idle<');
    expect(renderInMode(<RunStatusPill status="idle" />, 'expert')).toContain('>sleeping<');
    expect(renderInMode(<RunStatusPill status="stopped" />, 'simple')).toContain('>ended<');
    expect(renderInMode(<RunStatusPill status="stopped" />, 'expert')).toContain('>stopped<');
    expect(earlierLabel(2, 0, true)).toBe('Show earlier conversation (2 more)');
    expect(earlierLabel(2, 0)).toBe('Show earlier session (2 more)');
  });
});
