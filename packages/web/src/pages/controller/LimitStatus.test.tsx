// The controller's usage-limit status line (task VM-645): held messages show as a status above the composer.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LimitStatus, limitStatusText } from './LimitStatus.js';

const msg = (id: string) => ({
  id,
  project_id: 'P',
  text: 'merge it',
  actor: 'run:R',
  inbox_item_id: null,
  reason: 'usage limit',
  limited_until: '2026-12-03T17:00:00.000Z',
  redelivery: false,
  created_at: '2026-12-03T16:25:00.000Z',
});

describe('LimitStatus (VM-645)', () => {
  it('says until when and how many messages wait; nothing when none wait', () => {
    expect(limitStatusText({ limited_until: null, items: [] })).toBeNull();
    expect(limitStatusText({ limited_until: '2026-12-03T17:00:00.000Z', items: [msg('1'), msg('2')] })).toMatch(
      /^Limited until \d\d:\d\d · 2 messages queued$/,
    );
    expect(limitStatusText({ limited_until: null, items: [msg('1')] })).toBe('At its usage limit · 1 message queued');
  });

  it('renders a status line only while messages wait', () => {
    expect(renderToString(<LimitStatus list={{ limited_until: '2026-12-03T17:00:00.000Z', items: [] }} />)).toBe('');
    const html = renderToString(
      <LimitStatus list={{ limited_until: '2026-12-03T17:00:00.000Z', items: [msg('1')] }} />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('role="status"');
    expect(html).toMatch(/Limited until \d\d:\d\d · 1 message queued/);
    expect(html).toContain('they go to the controller together after the reset.');
  });

  it('says it waits for the controller session when no held message has a limit (VM-2046)', () => {
    const held = {
      ...msg('1'),
      actor: 'master',
      reason: 'the controller session is queued; send the message once it runs',
      limited_until: null,
    };
    const list = { limited_until: null, items: [held, { ...held, id: '2' }] };
    expect(limitStatusText(list)).toBe('Waiting for the controller session · 2 messages queued');
    const html = renderToString(<LimitStatus list={list} />).replace(/<!-- -->/g, '');
    expect(html).toContain('Waiting for the controller session · 2 messages queued');
    expect(html).toContain('they go to the controller as soon as its session runs.');
    expect(html).toContain('title="the controller session is queued; send the message once it runs"');
    expect(html).not.toContain('usage limit');
    // A starting session needs no reason in the line; a full node does (VM-3181: no hover on a phone).
    expect(html).not.toContain('Reason:');
    const full = { ...held, reason: 'node pi has no room for another chat session' };
    expect(renderToString(<LimitStatus list={{ limited_until: null, items: [full] }} />)).toContain(
      'Reason: node pi has no room for another chat session',
    );
    // One message held on a limit keeps the limit text.
    expect(limitStatusText({ limited_until: null, items: [held, msg('3')] })).toBe(
      'At its usage limit · 2 messages queued',
    );
  });
});
