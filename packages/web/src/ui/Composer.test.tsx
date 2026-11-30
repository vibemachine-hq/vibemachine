// The shared message composer (task VM-70): one box, toolbar inside under the text, send icon button on the right.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ComposerAttachments } from './Attachments.js';
import { Composer, ComposerChip, composerHint, composerReady } from './Composer.js';

const att = (over: Partial<ComposerAttachments> = {}): ComposerAttachments =>
  ({
    drafts: [],
    limits: { max_count: 10, max_total_mb: 20, max_image_px: 2000 },
    busy: false,
    error: null,
    problem: null,
    add: async () => {},
    remove: () => {},
    clear: () => {},
    payload: () => [],
    onPaste: () => {},
    dragging: false,
    dropProps: { onDragEnter() {}, onDragOver() {}, onDragLeave() {}, onDrop() {} },
    ...over,
  }) as ComposerAttachments;

const html = (node: ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe('Composer (task VM-70)', () => {
  it('sends text or attachments only when nothing is pending, over the limits, busy or closed', () => {
    expect(composerReady({ text: '' })).toBe(false);
    expect(composerReady({ text: '   \n' })).toBe(false);
    expect(composerReady({ text: 'hi' })).toBe(true);
    const draft = { id: 'd1' } as ComposerAttachments['drafts'][number];
    expect(composerReady({ text: '', att: att({ drafts: [draft] }) })).toBe(true);
    expect(composerReady({ text: 'hi', att: att({ busy: true }) })).toBe(false);
    expect(composerReady({ text: 'hi', att: att({ problem: 'Too many files' }) })).toBe(false);
    expect(composerReady({ text: 'hi', busy: true })).toBe(false);
    expect(composerReady({ text: 'hi', closed: true })).toBe(false);
  });

  it('hint names paste/drop only where attachments are taken', () => {
    expect(composerHint('Enter sends', true)).toBe('Enter sends · paste or drop images and files');
    expect(composerHint('Enter sends', false)).toBe('Enter sends');
  });

  it('one box: text on top, pickers and chips in a toolbar inside it, the send icon button last', () => {
    const out = html(
      <Composer
        value="hello"
        onChange={() => {}}
        onSend={() => {}}
        att={att()}
        placeholder="Message the controller…"
        left={<ComposerChip>context 12k</ComposerChip>}
        right={<ComposerChip title="claude m">m · low</ComposerChip>}
      />,
    );
    const box = out.slice(out.indexOf('data-testid="composer-box"'));
    // Order inside the box: textarea, attach files, attach photo, context chip, model chip, send.
    const order = [
      'aria-label="Message"',
      'aria-label="Attach files"',
      'aria-label="Attach a photo"',
      'context 12k',
      'm · low',
      'aria-label="Send"',
    ].map((s) => box.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The hint is under the box (after it closes), centered.
    expect(out).toMatch(/text-center[^>]*>Enter sends · Shift\+Enter or Ctrl\+Enter for a new line · paste or drop/);
    // The box owns the focus ring; the textarea draws none of its own.
    expect(box).toMatch(/has-\[textarea:focus-visible\]:border-ac/);
    expect(out).toMatch(/<textarea[^>]*focus-visible:outline-none/);
    // Send is an icon-only button, enabled with text.
    expect(out).toMatch(/<button type="submit" aria-label="Send"[^>]*>/);
    expect(out).not.toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(out).toMatch(/<input type="file" accept="image\/\*" multiple=""/);
  });

  it('empty or closed: send disabled; closed has no pickers and no hint; accent border on request', () => {
    const empty = html(<Composer value="" onChange={() => {}} onSend={() => {}} att={att()} />);
    expect(empty).toMatch(/<button type="submit"[^>]*disabled=""/);
    const closed = html(<Composer value="" onChange={() => {}} onSend={() => {}} att={att()} closed />);
    expect(closed).not.toContain('Attach files');
    expect(closed).not.toContain('Enter sends');
    expect(closed).toMatch(/<textarea[^>]*disabled=""/);
    const accent = html(
      <Composer
        value=""
        onChange={() => {}}
        onSend={() => {}}
        accent
        note="Delivered at the next turn"
        label="Steer"
      />,
    );
    expect(accent).toMatch(/data-testid="composer-box"[^>]*border-ac/);
    expect(accent).toContain('aria-label="Steer"');
    expect(accent.replace(/<!-- -->/g, '')).toContain('Delivered at the next turn · Enter sends');
    expect(accent).not.toContain('paste or drop');
  });
});
