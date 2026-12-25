// The shared message composer (task VM-70): one box, toolbar inside under the text, send icon button on the right.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ComposerAttachments } from './Attachments.js';
import { Composer, ComposerChip, composerHint, composerReady, sendOnce, slashKey, tapsButton } from './Composer.js';
import type { SlashCommand } from './slash.js';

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
    ids: () => [],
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

  it('keeps the focus in the text for a press on a button or its icon, not for other targets (VM-2712)', () => {
    const inside = (tag: string) => ({ closest: (s: string) => (s === tag ? {} : null) });
    expect(tapsButton(inside('button'))).toBe(true);
    expect(tapsButton(inside('select'))).toBe(false);
    expect(tapsButton(null)).toBe(false);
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
    expect(out).toMatch(/<textarea[^>]*vm-composer-text/);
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

describe('Composer send lock (task VM-299)', () => {
  it('Enter + click or a double click send once; a changed text or busy state, or time, unlocks', () => {
    let t = 1000;
    const lock = sendOnce(1500, () => t);
    let sent = 0;
    const send = () => sent++;
    expect(lock.fire(send)).toBe(true);
    expect(lock.fire(send)).toBe(false); // the second event before the re-render
    expect(sent).toBe(1);
    lock.reset(); // text cleared / busy flipped: the next message may go
    expect(lock.fire(send)).toBe(true);
    t += 1499;
    expect(lock.fire(send)).toBe(false);
    t += 1;
    expect(lock.fire(send)).toBe(true); // nothing changed (e.g. a no-op send): not locked forever
    expect(sent).toBe(3);
  });
});

describe('Composer slash commands (task VM-80)', () => {
  const k = (key: string, mods: Partial<Record<'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey', boolean>> = {}) => ({
    key,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...mods,
  });

  it('arrows move (wrapping), Enter/Tab pick, Esc closes, other keys stay with the composer', () => {
    expect(slashKey(k('ArrowDown'), 3, 2)).toEqual({ move: 0 });
    expect(slashKey(k('ArrowUp'), 3, 0)).toEqual({ move: 2 });
    expect(slashKey(k('Enter'), 3, 1)).toBe('pick');
    expect(slashKey(k('Tab'), 3, 1)).toBe('pick');
    expect(slashKey(k('Escape'), 3, 1)).toBe('close');
    expect(slashKey(k('Enter', { shiftKey: true }), 3, 1)).toBeNull();
    expect(slashKey(k('a'), 3, 1)).toBeNull();
    expect(slashKey({ ...k('Enter'), isComposing: true }, 3, 1)).toBeNull();
    expect(slashKey(k('Enter'), 0, 0)).toBeNull();
  });

  const commands: SlashCommand[] = [
    { name: 'help', description: 'List the commands', source: 'builtin' },
    { name: 'model', args: '[model]', description: 'Change the model', source: 'builtin' },
    { name: 'fresh', description: 'Fresh context', source: 'builtin', unavailable: 'no session yet' },
    { name: 'review', description: 'Sent to the agent', source: 'agent' },
  ];

  it("'/' opens the list above the box: name, hint, description, agent tag, unavailable dimmed", () => {
    const out = html(<Composer value="/" onChange={() => {}} onSend={() => {}} commands={commands} />);
    expect(out).toContain('role="listbox"');
    expect(out).toContain('aria-autocomplete="list"');
    expect(out.match(/role="option"/g)).toHaveLength(4);
    expect(out).toContain('/model');
    expect(out).toContain('[model]');
    // The reason is its own visible span after the description, outside the truncating one (VM-419).
    expect(out).toMatch(
      /<span class="[^"]*truncate[^"]*">Fresh context<\/span><span data-slash-reason[^>]*>unavailable: no session yet</,
    );
    expect(out).toContain('aria-disabled="true"');
    expect(out).toContain('>agent<');
  });

  it('filters as you type; closes after a space, without matches and without commands', () => {
    const typed = html(<Composer value="/mo" onChange={() => {}} onSend={() => {}} commands={commands} />);
    expect(typed.match(/role="option"/g)).toHaveLength(1);
    for (const value of ['/model ', '/zzz', 'hello']) {
      expect(html(<Composer value={value} onChange={() => {}} onSend={() => {}} commands={commands} />)).not.toContain(
        'role="listbox"',
      );
    }
    expect(html(<Composer value="/" onChange={() => {}} onSend={() => {}} />)).not.toContain('role="listbox"');
  });
});

describe('Composer marks a pending edit (VM-343)', () => {
  const render = html;
  it('typed text or attachments mark the box, an empty composer does not', () => {
    const noop = () => undefined;
    expect(render(<Composer value="" onChange={noop} onSend={noop} />)).not.toContain('data-edit-pending');
    expect(render(<Composer value="  " onChange={noop} onSend={noop} />)).not.toContain('data-edit-pending');
    expect(render(<Composer value="hello" onChange={noop} onSend={noop} />)).toContain('data-edit-pending');
    expect(render(<Composer value="" onChange={noop} onSend={noop} att={att({ busy: true })} />)).toContain(
      'data-edit-pending',
    );
  });
});

describe('one-line hint (VM-1235)', () => {
  const props = { value: '', onChange: () => {}, onSend: () => {}, note: 'Delivered at the next turn' };

  it('from lg one line holds the note, or the key hint without one; the title has both (VM-2743)', () => {
    const out = html(<Composer {...props} oneLineHint />);
    const hint = out.slice(out.indexOf('data-testid="composer-hint"'));
    expect(hint).toMatch(/^data-testid="composer-hint" title="Delivered at the next turn · Enter sends · Shift\+Enter/);
    expect(hint).toContain('<span class="lg:min-w-0 lg:truncate">Delivered at the next turn</span>');
    expect(html(<Composer {...props} note={undefined} oneLineHint />)).toContain('lg:truncate">Enter sends');
  });

  it('without it the hint wraps as before', () => {
    const out = html(<Composer {...props} />);
    expect(out).not.toContain('composer-hint');
    expect(out).not.toContain('lg:truncate');
    expect(out).toContain('Delivered at the next turn<!-- --> · <!-- -->Enter sends');
  });
});
